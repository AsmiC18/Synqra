import { Injectable, Logger, OnModuleDestroy, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import Redis from 'ioredis';

@Injectable()
export class RedisService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  private client!: Redis;

  async onModuleInit() {
    const url = process.env.REDIS_URL;
    this.client = url
      ? new Redis(url, { maxRetriesPerRequest: null, connectTimeout: 5000, lazyConnect: true, retryStrategy: () => null })
      : new Redis({ host: process.env.REDIS_HOST || '127.0.0.1', port: Number(process.env.REDIS_PORT || 6379), maxRetriesPerRequest: null, connectTimeout: 5000, lazyConnect: true, retryStrategy: () => null });
    try { await this.client.connect(); this.logger.log('Connected to Redis'); }
    catch (error) { this.client.disconnect(); throw new ServiceUnavailableException(`Redis is required but unavailable: ${(error as Error).message}`); }
  }
  getClient(): Redis { return this.client; }
  async onModuleDestroy() { if (this.client) await this.client.quit().catch(() => undefined); }
}
