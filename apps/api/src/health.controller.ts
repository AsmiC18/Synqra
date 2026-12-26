import { Controller, Get } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { RedisService } from './redis/redis.service';

@Controller({ path: 'health', version: '1' })
export class HealthController {
  constructor(private readonly dataSource: DataSource, private readonly redisService: RedisService) {}

  @Get()
  async check() {
    const checks: Record<string, 'healthy' | 'unavailable'> = { database: 'unavailable', redis: 'unavailable' };
    try { await this.dataSource.query('SELECT 1'); checks.database = 'healthy'; } catch { /* report below */ }
    try { await this.redisService.getClient().ping(); checks.redis = 'healthy'; } catch { /* report below */ }
    const healthy = Object.values(checks).every(value => value === 'healthy');
    return { status: healthy ? 'healthy' : 'degraded', checks, timestamp: new Date().toISOString() };
  }
}
