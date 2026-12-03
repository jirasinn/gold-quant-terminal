import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { timingSafeEqual } from 'crypto';

/**
 * Protects mutating API routes when API_KEY is configured in the environment.
 * - When API_KEY is unset (local developer workstation), requests pass through.
 * - When API_KEY is set (VPS / production / CI), caller must send a matching
 *   `X-API-Key` header or `Authorization: Bearer <key>` using constant-time equality.
 */
@Injectable()
export class ApiKeyGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const expected = process.env.API_KEY?.trim();
    if (!expected) {
      return true;
    }

    const req = context.switchToHttp().getRequest<{
      headers?: Record<string, string | string[] | undefined>;
    }>();
    const headers = req?.headers ?? {};

    let provided = '';
    const rawHeader = headers['x-api-key'];
    if (typeof rawHeader === 'string') {
      provided = rawHeader.trim();
    } else if (Array.isArray(rawHeader) && rawHeader[0]) {
      provided = rawHeader[0].trim();
    } else {
      const auth = headers['authorization'];
      if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
        provided = auth.slice(7).trim();
      }
    }

    if (!provided || !this.constantTimeEquals(provided, expected)) {
      throw new UnauthorizedException('Invalid or missing X-API-Key');
    }

    return true;
  }

  private constantTimeEquals(a: string, b: string): boolean {
    const bufA = Buffer.from(a, 'utf8');
    const bufB = Buffer.from(b, 'utf8');
    if (bufA.length !== bufB.length) {
      return false;
    }
    return timingSafeEqual(bufA, bufB);
  }
}
