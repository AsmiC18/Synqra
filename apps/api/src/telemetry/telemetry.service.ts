import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import { Metric, JobExecution, Queue, Job } from 'shared';

@Injectable()
export class TelemetryService {
  constructor(
    @InjectRepository(Metric)
    private readonly metricRepository: Repository<Metric>,
    @InjectRepository(JobExecution)
    private readonly executionRepository: Repository<JobExecution>,
    @InjectRepository(Job)
    private readonly jobRepository: Repository<Job>,
    @InjectRepository(Queue)
    private readonly queueRepository: Repository<Queue>,
    private readonly dataSource: DataSource
  ) {}

  // Get historical chart metrics for a specific queue
  async getQueueChartMetrics(queueId: string) {
    const queue = await this.queueRepository.findOne({ where: { id: queueId } });
    if (!queue) return [];
    const now = Date.now();
    const since = new Date(now - 60 * 60 * 1000);
    const executions = await this.executionRepository.createQueryBuilder('execution')
      .innerJoin('execution.job', 'job')
      .where('job.queueId = :queueId', { queueId })
      .andWhere('execution.startedAt >= :since', { since })
      .orderBy('execution.startedAt', 'ASC')
      .getMany();
    const points = Array.from({ length: 6 }, (_, index) => {
      const start = new Date(now - (6 - index) * 10 * 60 * 1000);
      const end = new Date(now - (5 - index) * 10 * 60 * 1000);
      const bucket = executions.filter(e => e.startedAt >= start && e.startedAt < end);
      const completed = bucket.filter(e => e.status === 'COMPLETED');
      const failed = bucket.filter(e => e.status === 'FAILED');
      const durations = completed.map(e => Number(e.durationMs || 0)).filter(v => v > 0);
      return {
        time: start.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        completed: completed.length,
        failed: failed.length,
        avgDurationMs: durations.length ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : 0,
      };
    });
    return points;
  }

  // Get dashboard aggregate metrics for a project
  async getProjectMetrics(projectId: string) {
    const queues = await this.queueRepository.find({ where: { projectId } });
    if (queues.length === 0) {
      return {
        totalQueues: 0,
        totalJobs: 0,
        activeWorkers: 0,
        successRate: 100,
        jobStatusCounts: {
          QUEUED: 0,
          SCHEDULED: 0,
          CLAIMED: 0,
          RUNNING: 0,
          COMPLETED: 0,
          FAILED: 0,
          RETRYING: 0,
          DLQ: 0,
        },
      };
    }

    const queueIds = queues.map((q) => q.id);

    const jobsCount = await this.jobRepository
      .createQueryBuilder('job')
      .select('job.status', 'status')
      .addSelect('COUNT(job.id)', 'count')
      .where('job.queueId IN (:...queueIds)', { queueIds })
      .groupBy('job.status')
      .getRawMany();

    const counts: Record<string, number> = {
      QUEUED: 0,
      SCHEDULED: 0,
      CLAIMED: 0,
      RUNNING: 0,
      COMPLETED: 0,
      FAILED: 0,
      RETRYING: 0,
      DLQ: 0,
      CANCELLED: 0,
    };

    let totalJobs = 0;
    for (const row of jobsCount) {
      counts[row.status] = parseInt(row.count, 10);
      totalJobs += counts[row.status];
    }

    const completed = counts.COMPLETED || 0;
    const failed = (counts.FAILED || 0) + (counts.DLQ || 0);
    const successRate = completed + failed > 0 ? Math.round((completed / (completed + failed)) * 100) : 100;

    return {
      totalQueues: queues.length,
      totalJobs,
      jobStatusCounts: counts,
      successRate,
    };
  }
}
