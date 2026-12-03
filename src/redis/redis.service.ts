import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import Redis from 'ioredis';

const CLOSE_LOCK_PREFIX = 'gt:pos:close:';
const RELEASE_LOCK_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`;

@Injectable()
export class RedisService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  private client: Redis | null = null;
  private readonly strictLocks: boolean;
  private readonly memoryLocks = new Map<string, { token: string; expiresAt: number }>();
  private readonly memoryStore = new Map<string, { value: string; expiresAt: number }>();

  constructor(private readonly config: ConfigService) {
    this.strictLocks = this.config.get<string>('STRICT_REDIS_LOCKS', 'false') === 'true';
  }

  async onModuleInit(): Promise<void> {
    const url = this.config.get<string>('REDIS_URL');
    if (!url) {
      this.logger.warn('REDIS_URL not set — using single-node in-memory locks');
      return;
    }

    const redis = new Redis(url, {
      maxRetriesPerRequest: 2,
      connectTimeout: 3000,
      lazyConnect: true,
    });

    try {
      await redis.connect();
      await redis.ping();
      this.client = redis;
      this.logger.log('Connected to Redis');
    } catch (err) {
      this.logger.warn(
        `Redis unavailable (${(err as Error).message}) — ${this.strictLocks ? 'FAIL-CLOSED mode active' : 'single-node in-memory fallback'}`,
      );
      redis.disconnect();
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (this.client) {
      await this.client.quit();
    }
  }

  /**
   * Acquires a tokenized position close lock (SET key token EX ttl NX).
   * Returns an ownership token that MUST be passed to releaseCloseLock() in finally.
   * When STRICT_REDIS_LOCKS=true and Redis is unreachable, fails closed (returns null).
   */
  async acquireCloseLock(positionId: string, ttlSeconds = 15): Promise<string | null> {
    const key = `${CLOSE_LOCK_PREFIX}${positionId}`;
    const token = randomUUID();

    if (this.client) {
      try {
        const res = await this.client.set(key, token, 'EX', ttlSeconds, 'NX');
        return res === 'OK' ? token : null;
      } catch (err) {
        if (this.strictLocks) {
          this.logger.error(`Redis lock failed in strict mode: ${(err as Error).message}`);
          return null;
        }
      }
    } else if (this.strictLocks) {
      return null;
    }

    const now = Date.now();
    const existing = this.memoryLocks.get(key);
    if (existing && existing.expiresAt > now) return null;
    this.memoryLocks.set(key, { token, expiresAt: now + ttlSeconds * 1000 });
    return token;
  }

  /**
   * Releases a position close lock ONLY if the stored token matches (atomic Lua compare-and-del).
   * Returns true if this caller owned and deleted the lock, false otherwise.
   */
  async releaseCloseLock(positionId: string, token: string): Promise<boolean> {
    const key = `${CLOSE_LOCK_PREFIX}${positionId}`;
    if (this.client) {
      try {
        const res = await this.client.eval(RELEASE_LOCK_LUA, 1, key, token);
        return Number(res) === 1;
      } catch {
        // Fallback cleanup below if transient error
      }
    }
    const existing = this.memoryLocks.get(key);
    if (existing && existing.token === token) {
      this.memoryLocks.delete(key);
      return true;
    }
    return false;
  }

  /**
   * Atomic one-time idempotency claim (SET key 1 EX ttl NX) — e.g. daily summary dedupe.
   */
  async acquireOnceKey(key: string, ttlSeconds = 129_600): Promise<boolean> {
    if (this.client) {
      try {
        const res = await this.client.set(key, '1', 'EX', ttlSeconds, 'NX');
        return res === 'OK';
      } catch {
        if (this.strictLocks) return false;
      }
    } else if (this.strictLocks) {
      return false;
    }

    const now = Date.now();
    const item = this.memoryStore.get(key);
    if (item && item.expiresAt > now) return false;
    this.memoryStore.set(key, { value: '1', expiresAt: now + ttlSeconds * 1000 });
    return true;
  }

  async releaseKey(key: string): Promise<void> {
    if (this.client) {
      try {
        await this.client.del(key);
        return;
      } catch {
        // Ignore
      }
    }
    this.memoryStore.delete(key);
  }

  getMode(): 'redis' | 'memory' {
    return this.client ? 'redis' : 'memory';
  }

  async getJson<T>(key: string): Promise<T | null> {
    if (this.client) {
      try {
        const raw = await this.client.get(key);
        return raw ? (JSON.parse(raw) as T) : null;
      } catch {
        // Fallback to memory store
      }
    }
    const item = this.memoryStore.get(key);
    if (!item || item.expiresAt <= Date.now()) {
      this.memoryStore.delete(key);
      return null;
    }
    try {
      return JSON.parse(item.value) as T;
    } catch {
      return null;
    }
  }

  async setJson(key: string, value: unknown, ttlSeconds = 129_600): Promise<void> {
    const serialized = JSON.stringify(value);
    if (this.client) {
      try {
        await this.client.set(key, serialized, 'EX', ttlSeconds);
        return;
      } catch {
        // Fallback to memory store
      }
    }
    this.memoryStore.set(key, {
      value: serialized,
      expiresAt: Date.now() + ttlSeconds * 1000,
    });
  }
}
