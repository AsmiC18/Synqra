import { Injectable, NotFoundException, BadRequestException, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource, In } from 'typeorm';
import { Job, Queue, JobExecution, JobLog, DeadLetterQueueEntry } from 'shared';
import { RedisService } from '../redis/redis.service';
import { Queue as BullQueue } from 'bullmq';

@Injectable()
export class JobService {
  private readonly logger = new Logger(JobService.name);
  private bullQueues: Map<string, BullQueue> = new Map();

  constructor(
    @InjectRepository(Job)
    private readonly jobRepository: Repository<Job>,
    @InjectRepository(Queue)
    private readonly queueRepository: Repository<Queue>,
    @InjectRepository(JobExecution)
    private readonly executionRepository: Repository<JobExecution>,
    @InjectRepository(JobLog)
    private readonly logRepository: Repository<JobLog>,
    @InjectRepository(DeadLetterQueueEntry)
    private readonly dlqRepository: Repository<DeadLetterQueueEntry>,
    private readonly redisService: RedisService,
    private readonly dataSource: DataSource
  ) {}

  private getBullQueue(queueId: string): BullQueue {
    const queueName = `synqra-${queueId}`;
    let bq = this.bullQueues.get(queueName);
    if (!bq) {
      bq = new BullQueue(queueName, {
        connection: this.redisService.getClient() as any,
        defaultJobOptions: {
          removeOnComplete: true,
          removeOnFail: true,
        },
      });
      this.bullQueues.set(queueName, bq);
    }
    return bq;
  }

  async submitJob(
    queueId: string,
    dto: {
      type: 'IMMEDIATE' | 'DELAYED' | 'SCHEDULED' | 'BATCH';
      payload: any;
      priority?: number;
      runAt?: string;
      delayMs?: number;
      batchId?: string;
      idempotencyKey?: string;
      maxRetries?: number;
      parentJobIds?: string[]; // workflow dependencies
    }
  ) {
    const queue = await this.queueRepository.findOne({ where: { id: queueId }, relations: ['project'] });
    if (!queue) {
      throw new NotFoundException('Queue not found');
    }

    if (queue.status === 'PAUSED') {
      throw new BadRequestException('Queue is currently paused');
    }

    // Rate Limiting Check
    if (queue.rateLimitWindowMs && queue.rateLimitMaxJobs) {
      const windowStart = new Date(Date.now() - queue.rateLimitWindowMs);
      const jobsCount = await this.jobRepository
        .createQueryBuilder('job')
        .where('job.queueId = :queueId', { queueId })
        .andWhere('job.createdAt >= :windowStart', { windowStart })
        .getCount();

      if (jobsCount >= queue.rateLimitMaxJobs) {
        throw new BadRequestException('Queue rate limit exceeded, please try again later');
      }
    }

    // Idempotency check
    if (dto.idempotencyKey) {
      const existing = await this.jobRepository.findOne({ where: { idempotencyKey: dto.idempotencyKey } });
      if (existing && existing.queueId === queueId) return existing;
      if (existing) throw new BadRequestException('Idempotency key has already been used by another queue');
    }

    let runAt = new Date();
    if (dto.type === 'DELAYED') {
      if (!Number.isFinite(dto.delayMs) || Number(dto.delayMs) <= 0) throw new BadRequestException('DELAYED jobs require a positive delayMs value');
      runAt = new Date(Date.now() + Number(dto.delayMs));
    } else if (dto.type === 'SCHEDULED') {
      if (!dto.runAt || Number.isNaN(Date.parse(dto.runAt))) throw new BadRequestException('SCHEDULED jobs require a valid runAt timestamp');
      runAt = new Date(dto.runAt);
      if (runAt.getTime() <= Date.now()) throw new BadRequestException('Scheduled runAt must be in the future');
    }

    // Determine if we have unresolved dependencies
    let hasUnresolvedDependencies = false;
    let parentIdsStr = '';
    if (dto.parentJobIds && dto.parentJobIds.length > 0) {
      parentIdsStr = JSON.stringify(dto.parentJobIds);
      const parents = await this.jobRepository.find({
        where: { id: In(dto.parentJobIds) },
        relations: ['queue', 'queue.project'],
      });
      if (parents.length !== new Set(dto.parentJobIds).size || parents.some(parent => parent.queue?.project?.organizationId !== queue.project?.organizationId)) {
        throw new BadRequestException('All parent jobs must exist in the same organization as the target queue');
      }
      const uncompletedParents = parents.filter((p) => p.status !== 'COMPLETED');
      if (uncompletedParents.length > 0) {
        hasUnresolvedDependencies = true;
      }
    }

    const job = this.jobRepository.create({
      queueId,
      type: dto.type,
      payload: JSON.stringify(dto.payload),
      priority: dto.priority ?? queue.priority,
      status: hasUnresolvedDependencies ? 'SCHEDULED' : 'QUEUED',
      runAt,
      batchId: dto.batchId,
      idempotencyKey: dto.idempotencyKey,
      attempt: 0,
      maxRetries: dto.maxRetries ?? 3,
    });

    // Save job dependency metadata in payload/options if needed, or store it in a standard attribute
    // We can store the parent IDs as a metadata field inside the DB row
    // Let's attach them to a text column, we can use `batchId` or save inside the payload JSON
    if (dto.parentJobIds && dto.parentJobIds.length > 0) {
      const payloadObj = { ...dto.payload, _parentJobIds: dto.parentJobIds };
      job.payload = JSON.stringify(payloadObj);
    }

    const savedJob = await this.jobRepository.save(job);

    // If no parent dependencies are blocking, schedule in BullMQ
    if (!hasUnresolvedDependencies) {
      await this.pushToBullMQ(queue.id, savedJob, runAt);
    }

    return savedJob;
  }

  async pushToBullMQ(queueId: string, dbJob: Job, runAt: Date) {
    const queueName = `synqra-${queueId}`;
    const bq = this.getBullQueue(queueId);
    const delay = Math.max(0, runAt.getTime() - Date.now());

    await bq.add(
      dbJob.type,
      { jobId: dbJob.id },
      {
        delay,
        priority: dbJob.priority,
        jobId: dbJob.id, // BullMQ jobId matches DB jobId!
      }
    );

    this.logger.log(`Scheduled job ${dbJob.id} on BullMQ queue ${queueName} with delay ${delay}ms`);
  }

  // Submit jobs in batch
  async submitBatch(queueId: string, batchId: string, jobsDto: any[]) {
    const results = [];
    for (const j of jobsDto) {
      results.push(
        await this.submitJob(queueId, {
          type: 'BATCH',
          payload: j.payload,
          priority: j.priority,
          idempotencyKey: j.idempotencyKey,
          maxRetries: j.maxRetries,
          batchId,
        })
      );
    }
    return results;
  }

  // Handle workflow dependency resolution when a job completes
  async resolveDependentJobs(completedJobId: string) {
    // Find jobs that have completedJobId in their parent dependencies
    // Since we store dependencies in the payload JSON as `_parentJobIds`, we can run a simple database query
    const allJobs = await this.jobRepository.find({
      where: { status: 'SCHEDULED' },
    });

    for (const job of allJobs) {
      try {
        const payload = JSON.parse(job.payload);
        if (payload._parentJobIds && Array.isArray(payload._parentJobIds)) {
          if (payload._parentJobIds.includes(completedJobId)) {
            // Check if all parent jobs are completed now
            const parents = await this.jobRepository.find({
              where: { id: In(payload._parentJobIds) },
            });

            const uncompleted = parents.filter((p) => p.status !== 'COMPLETED');
            if (uncompleted.length === 0) {
              // Trigger job submission!
              job.status = 'QUEUED';
              await this.jobRepository.save(job);

              const queue = await this.queueRepository.findOne({ where: { id: job.queueId } });
              if (queue) {
                await this.pushToBullMQ(queue.id, job, new Date());
              }
            }
          }
        }
      } catch (err) {
        // ignore JSON parse error
      }
    }
  }

  async getJobDetails(jobId: string) {
    const job = await this.jobRepository.findOne({
      where: { id: jobId },
      relations: ['queue', 'executions', 'executions.logs', 'dlqEntries'],
    });

    if (!job) {
      throw new NotFoundException('Job not found');
    }

    return job;
  }

  async listQueueJobs(queueId: string, status?: string) {
    const where: any = { queueId };
    if (status) {
      where.status = status;
    }

    return this.jobRepository.find({
      where,
      order: { createdAt: 'DESC' },
      take: 100,
    });
  }

  async getJobLogs(jobId: string) {
    const execs = await this.executionRepository.find({
      where: { jobId },
      relations: ['logs'],
      order: { attemptNumber: 'ASC' },
    });

    return execs.flatMap((e) =>
      e.logs.map((l) => ({
        attempt: e.attemptNumber,
        level: l.level,
        message: l.message,
        timestamp: l.timestamp,
      }))
    );
  }

  // Dead Letter Queue operations
  async listDlq(queueId: string) {
    return this.dlqRepository.find({
      where: { job: { queueId } },
      relations: ['job'],
      order: { movedAt: 'DESC' },
    });
  }

  async cancelJob(jobId: string) {
    const cancelled = await this.dataSource.transaction(async manager => {
      const job = await manager.findOne(Job, { where: { id: jobId }, lock: { mode: 'pessimistic_write' } });
      if (!job) throw new NotFoundException('Job not found');
      if (!['QUEUED', 'SCHEDULED', 'RETRYING'].includes(job.status)) {
        throw new BadRequestException(`Only queued, scheduled or retrying jobs can be cancelled (current status: ${job.status})`);
      }
      job.status = 'CANCELLED';
      return manager.save(Job, job);
    });
    const queue = await this.queueRepository.findOne({ where: { id: cancelled.queueId } });
    if (queue) {
      const bullQueue = this.getBullQueue(queue.id);
      const pending = await bullQueue.getJobs(['waiting', 'delayed', 'prioritized']);
      for (const item of pending) {
        if (item.data?.jobId === jobId) await item.remove().catch(() => undefined);
      }
    }
    return cancelled;
  }

  async requeueJob(jobId: string) {
    const job = await this.jobRepository.findOne({ where: { id: jobId } });
    if (!job) {
      throw new NotFoundException('Job not found');
    }

    if (job.status !== 'DLQ') {
      throw new BadRequestException('Job is not in the Dead Letter Queue');
    }

    // Reset attempt count and set status back to QUEUED
    job.attempt = 0;
    job.status = 'QUEUED';
    job.runAt = new Date();
    await this.jobRepository.save(job);

    // Remove from DLQ entries
    await this.dlqRepository.delete({ jobId });

    // Submit back to BullMQ
    const queue = await this.queueRepository.findOne({ where: { id: job.queueId } });
    if (queue) {
      await this.pushToBullMQ(queue.id, job, new Date());
    }

    return { success: true, message: 'Job successfully requeued' };
  }
}
