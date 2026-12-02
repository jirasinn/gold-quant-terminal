import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';

const CLOSE_LOCK_PREFIX = 'gt:pos:close:';

@Injectable()
export class RedisService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  private client: Redis | null = null;
  private readonly memoryLocks = new Map<string, number>();
  private readonly memoryStore = new Map<string, { value: string; expiresAt: number }>();

  constructor(private readonly config: ConfigService) {}

  async onModuleInit(): Promise<void> {
    const url = this.config.get<string>('REDIS_URL');
    if (!url) {
      this.logger.warn('REDIS_URL not set — using in-memory position locks');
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
      this.logger.warn(`Redis unavailable (${(err as Error).message}) — using in-memory locks`);
      redis.disconnect();
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (this.client) {
      await this.client.quit();
    }
  }

  /**
   * Prevents double-close race conditions when a live tick SL/TP trigger
   * and a manual close request arrive at the exact same millisecond.
   */
  async acquireCloseLock(positionId: string, ttlSeconds = 15): Promise<boolean> {
    const key = `${CLOSE_LOCK_PREFIX}${positionId}`;
    if (this.client) {
      try {
        const res = await this.client.set(key, '1', 'EX', ttlSeconds, 'NX');
        return res === 'OK';
      } catch {
        // Fallback to memory lock on transient Redis error
      }
    }

    const now = Date.now();
    const exp = this.memoryLocks.get(key) ?? 0;
    if (exp > now) return false;
    this.memoryLocks.set(key, now + ttlSeconds * 1000);
    return true;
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
