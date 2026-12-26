import { Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource, In, IsNull } from 'typeorm';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Queue, Job, JobExecution, JobLog, DeadLetterQueueEntry, RetryPolicy, Worker, WorkerHeartbeat } from 'shared';
import { RedisService } from './redis.service';
import { Worker as BullWorker, Job as BullJob, Queue as BullQueue } from 'bullmq';
import * as os from 'os';
import { randomUUID } from 'crypto';
import { TaskHandlerRegistry } from './task-handler.registry';

@Injectable()
export class WorkerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WorkerService.name);
  private workerId!: string;
  private hostname!: string;
  private activeWorkers: Map<string, BullWorker> = new Map();
  private bullQueues: Map<string, BullQueue> = new Map();
  private processingJobsCount = 0;
  private isShuttingDown = false;

  constructor(
    @InjectRepository(Queue)
    private readonly queueRepository: Repository<Queue>,
    @InjectRepository(Job)
    private readonly jobRepository: Repository<Job>,
    @InjectRepository(JobExecution)
    private readonly executionRepository: Repository<JobExecution>,
    @InjectRepository(JobLog)
    private readonly logRepository: Repository<JobLog>,
    @InjectRepository(DeadLetterQueueEntry)
    private readonly dlqRepository: Repository<DeadLetterQueueEntry>,
    @InjectRepository(Worker)
    private readonly workerRepository: Repository<Worker>,
    private readonly redisService: RedisService,
    private readonly dataSource: DataSource,
    private readonly taskHandlers: TaskHandlerRegistry
  ) {}

  async onModuleInit() {
    this.hostname = os.hostname();
    this.workerId = `worker-${this.hostname}-${randomUUID()}`;
    this.logger.log(`Initializing worker process: ${this.workerId} on host ${this.hostname}`);

    // Register worker node in the database
    await this.registerInDatabase();

    // Discover active queues and start processors
    await this.syncQueues();
  }

  private async registerInDatabase() {
    try {
      const worker = this.workerRepository.create({
        id: this.workerId,
        hostname: this.hostname,
        status: 'ACTIVE',
      });
      await this.workerRepository.save(worker);
    } catch (err) {
      this.logger.error(`Failed to register worker in database: ${(err as Error).message}`);
      throw err;
    }
  }

  // Periodic heartbeat reporter (every 5 seconds)
  @Cron(CronExpression.EVERY_5_SECONDS)
  async reportHeartbeat() {
    if (this.isShuttingDown) return;
    try {
      // Direct database update to prevent API dependency during startup
      const worker = await this.workerRepository.findOne({ where: { id: this.workerId } });
      if (worker) {
        worker.status = 'ACTIVE';
        worker.lastHeartbeatAt = new Date();
        await this.workerRepository.save(worker);
      }

      // Add a heartbeat entry. Use the repository (not raw SQL) so the primary
      // key and timestamp are generated portably across MySQL and Postgres â€”
      // raw uuid()/now() are MySQL-only and crash on Postgres.
      await this.dataSource.getRepository(WorkerHeartbeat).save({
        workerId: this.workerId,
        currentLoad: this.processingJobsCount,
      });
    } catch (err) {
      this.logger.error(`Failed to report heartbeat: ${(err as Error).message}`);
    }
  }

  // Discover active queues and keep worker concurrency aligned (every 10 seconds)
  @Cron(CronExpression.EVERY_10_SECONDS)
  async syncQueues() {
    if (this.isShuttingDown) return;
    try {
      // Find all active queues from database
      const queues = await this.queueRepository.find({
        where: { status: 'ACTIVE' },
        relations: ['retryPolicy'],
      });

      const activeQueueNames = new Set(queues.map((q) => `synqra-${q.id}`));

      // Close workers for queues that are no longer active or have been paused/deleted
      for (const [queueName, worker] of this.activeWorkers.entries()) {
        if (!activeQueueNames.has(queueName)) {
          this.logger.log(`Pausing/stopping worker for queue: ${queueName}`);
          await worker.close();
          this.activeWorkers.delete(queueName);
        }
      }

      // Spin up workers for new queues
      for (const q of queues) {
        const bullQueueName = `synqra-${q.id}`;
        if (!this.activeWorkers.has(bullQueueName)) {
          this.logger.log(`Starting worker for queue: ${q.name} (concurrency: ${q.concurrencyLimit})`);
          
          const worker = new BullWorker(
            bullQueueName,
            async (bullJob) => this.processJob(bullJob, q),
            { connection: this.redisService.getClient() as any, concurrency: q.concurrencyLimit }
          );
          worker.on('error', (err) => this.logger.error(`Worker error on queue ${q.name}: ${err.message}`));
          this.activeWorkers.set(bullQueueName, worker);
        } else {
          // Concurrency limit adjustment
          const worker = this.activeWorkers.get(bullQueueName)!;
          if (worker.opts.concurrency !== q.concurrencyLimit) {
            this.logger.log(`Adjusting concurrency limit for ${q.name} to ${q.concurrencyLimit}`);
            // Re-create worker to apply concurrency changes
            await worker.close();
            
            const newWorker = new BullWorker(
              bullQueueName,
              async (bullJob) => this.processJob(bullJob, q),
              { connection: this.redisService.getClient() as any, concurrency: q.concurrencyLimit }
            );
            newWorker.on('error', (err) => this.logger.error(`Worker error on queue ${q.name}: ${err.message}`));
            this.activeWorkers.set(bullQueueName, newWorker);
          }
        }
      }
    } catch (err) {
      this.logger.error(`Failed to sync queues: ${(err as Error).message}`);
    }
  }

  // Atomically claim and process jobs
  private async processJob(bullJob: BullJob, queue: Queue) {
    const jobId = bullJob.data.jobId;
    this.processingJobsCount++;

    const dbJob = await this.jobRepository.findOne({ where: { id: jobId } });
    if (!dbJob || dbJob.status === 'COMPLETED' || dbJob.status === 'DLQ') {
      this.processingJobsCount = Math.max(0, this.processingJobsCount - 1);
      return;
    }

    // Atomic claim check in DB: Set claimedBy and status to RUNNING
    // Using transaction to prevent concurrent duplicate execution (Double-Execution Avoidance Pattern)
    const claimedJob = await this.dataSource.transaction(async (manager) => {
      const job = await manager.findOne(Job, {
        where: { id: jobId, status: In(['QUEUED', 'RETRYING']) },
        lock: { mode: 'pessimistic_write' }, // Row lock
      });

      if (!job) return null;

      job.status = 'RUNNING';
      job.claimedBy = this.workerId;
      job.claimedAt = new Date();
      job.startedAt = new Date();
      job.attempt += 1;

      return manager.save(Job, job);
    });

    if (!claimedJob) {
      this.logger.warn(`Job ${jobId} already running or claimed by another worker.`);
      this.processingJobsCount = Math.max(0, this.processingJobsCount - 1);
      return;
    }

    // Create execution history
    const execution = this.executionRepository.create({
      jobId,
      workerId: this.workerId,
      attemptNumber: claimedJob.attempt,
      status: 'RUNNING',
    });
    const savedExec = await this.executionRepository.save(execution);

    // Save initial running log
    await this.logMessage(savedExec.id, 'INFO', `Worker ${this.workerId} started processing this job.`);

    const startTime = Date.now();
    try {
      const payload = JSON.parse(claimedJob.payload);
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new Error('Job payload must be a JSON object');
      }
      const taskType = typeof payload.taskType === 'string' ? payload.taskType : '';
      if (!taskType) throw new Error('Job payload must include a registered taskType (for example ECHO)');
      await this.logMessage(savedExec.id, 'INFO', `Executing registered task handler: ${taskType}`);
      const timeoutMs = Math.max(1000, Math.min(Number(payload.timeoutMs) || 60000, 15 * 60 * 1000));
      let timeoutHandle: NodeJS.Timeout | undefined;
      const controller = new AbortController();
      const timeout = new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(() => {
          controller.abort();
          reject(new Error(`Task exceeded timeout of ${timeoutMs}ms`));
        }, timeoutMs);
      });
      let result: unknown;
      try {
        result = await Promise.race([this.taskHandlers.execute(taskType, payload, { jobId, attempt: claimedJob.attempt, signal: controller.signal }), timeout]);
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle);
      }
      const durationMs = Date.now() - startTime;
      savedExec.resultJson = JSON.stringify(result ?? null) ?? 'null';
      await this.logMessage(savedExec.id, 'INFO', `Task handler ${taskType} completed successfully in ${durationMs}ms.`);

      await this.dataSource.transaction(async (manager) => {
        claimedJob.status = 'COMPLETED';
        claimedJob.completedAt = new Date();
        await manager.save(Job, claimedJob);

        savedExec.status = 'COMPLETED';
        savedExec.finishedAt = new Date();
        savedExec.durationMs = durationMs;
        await manager.save(JobExecution, savedExec);
      });

      // Event emitter hooks for gateway socket triggers
      await this.emitRealtimeEvent('job.status', {
        jobId,
        queueId: queue.id,
        status: 'COMPLETED',
        attempt: claimedJob.attempt,
      });

      // Trigger dependent workflows
      await this.resolveDependentWorkflows(jobId);

    } catch (err) {
      // Failure branch
      const durationMs = Date.now() - startTime;
      const errorMsg = (err as Error).message || (err as Error).stack || 'Unknown error';
      this.logger.error(`Job ${jobId} failed: ${errorMsg}`);
      
      await this.logMessage(savedExec.id, 'ERROR', `Task execution failed: ${errorMsg}`);

      await this.dataSource.transaction(async (manager) => {
        savedExec.status = 'FAILED';
        savedExec.finishedAt = new Date();
        savedExec.error = errorMsg;
        savedExec.durationMs = durationMs;
        await manager.save(JobExecution, savedExec);

        const retryPolicy = queue.retryPolicy;
        const maxRetries = claimedJob.maxRetries;

        if (claimedJob.attempt < maxRetries) {
          // Reschedule for Retry
          claimedJob.status = 'RETRYING';
          const backoffDelay = Math.max(1000, this.calculateBackoff(retryPolicy, claimedJob.attempt));
          const nextRun = new Date(Date.now() + backoffDelay);
          claimedJob.runAt = nextRun;
          
          await manager.save(Job, claimedJob);
          
          const bq = this.getBullQueue(queue.id);
          await bq.add(claimedJob.type, { jobId: claimedJob.id }, {
            delay: backoffDelay,
            priority: claimedJob.priority,
            jobId: `${claimedJob.id}-attempt-${claimedJob.attempt + 1}`,
          });

          await this.logMessage(
            savedExec.id,
            'WARN',
            `Rescheduled for retry attempt ${claimedJob.attempt + 1}/${maxRetries} in ${backoffDelay}ms.`
          );

          await this.emitRealtimeEvent('job.status', {
            jobId,
            queueId: queue.id,
            status: 'RETRYING',
            attempt: claimedJob.attempt,
          });
        } else {
          // Move to Dead Letter Queue (DLQ)
          claimedJob.status = 'DLQ';
          claimedJob.failedAt = new Date();
          await manager.save(Job, claimedJob);

          // Add a job execution failure log
          const exec = await manager.findOne(JobExecution, {
            where: { jobId: jobId, workerId: this.workerId, finishedAt: IsNull(), status: 'RUNNING' as any },
            order: { attemptNumber: 'DESC' },
          });

          // Get full failure history
          const execs = await manager.find(JobExecution, { where: { jobId } });
          const failureHistory = execs.map((e) => ({
            attempt: e.attemptNumber,
            error: e.error,
            durationMs: e.durationMs,
            finishedAt: e.finishedAt,
          }));

          const dlq = manager.create(DeadLetterQueueEntry, {
            jobId,
            finalError: errorMsg,
            failureHistory: JSON.stringify(failureHistory),
          });
          await manager.save(DeadLetterQueueEntry, dlq);

          await this.logMessage(
            savedExec.id,
            'ERROR',
            `Maximum retry limits reached. Job moved to Dead Letter Queue.`
          );

          await this.emitRealtimeEvent('job.status', {
            jobId,
            queueId: queue.id,
            status: 'DLQ',
            attempt: claimedJob.attempt,
          });
        }
      });
    } finally {
      this.processingJobsCount = Math.max(0, this.processingJobsCount - 1);
    }
  }

  // Log write utility
  private async logMessage(executionId: string, level: 'INFO' | 'WARN' | 'ERROR', message: string) {
    try {
      const log = this.logRepository.create({
        jobExecutionId: executionId,
        level,
        message,
      });
      await this.logRepository.save(log);
    } catch (err) {
      // ignore log save error
    }
  }

  private calculateBackoff(policy: RetryPolicy, attempt: number): number {
    if (!policy) {
      return 1000 * Math.pow(2, attempt - 1);
    }
    const base = policy.baseDelayMs;
    const max = policy.maxDelayMs;

    let delay = base;
    if (policy.strategy === 'LINEAR') {
      delay = base * attempt;
    } else if (policy.strategy === 'EXPONENTIAL') {
      delay = base * Math.pow(2, attempt - 1);
    }

    return Math.min(delay, max);
  }

  // Reuse a single BullMQ producer per queue instead of opening a new Redis
  // connection on every retry/dependency push (which leaks connections).
  private getBullQueue(queueId: string): BullQueue {
    const name = `synqra-${queueId}`;
    let bq = this.bullQueues.get(name);
    if (!bq) {
      bq = new BullQueue(name, { connection: this.redisService.getClient() as any });
      this.bullQueues.set(name, bq);
    }
    return bq;
  }

  // Publish event back to database/sockets
  private async emitRealtimeEvent(channel: string, payload: any) {
    try {
      // Workers directly communicate state transitions back by publishing to Redis pub/sub
      // which the API Gateway listens to and broadcasts!
      await this.redisService.getClient().publish(channel, JSON.stringify(payload));
    } catch (err) {
      this.logger.error(`WebSocket Pub failed: ${(err as Error).message}`);
    }
  }

  // Trigger dependent workflows in database
  private async resolveDependentWorkflows(completedJobId: string) {
    try {
      const scheduledJobs = await this.jobRepository.find({
        where: { status: 'SCHEDULED' },
      });

      for (const candidate of scheduledJobs) {
        let parentIds: string[];

        try {
          const payload = JSON.parse(candidate.payload);
          if (!Array.isArray(payload._parentJobIds)) continue;
          parentIds = [...new Set<string>(
            (payload._parentJobIds as unknown[]).filter(
              (id: unknown): id is string => typeof id === 'string',
            ),
          )];
        } catch {
          continue;
        }

        if (!parentIds.includes(completedJobId) || parentIds.length === 0) continue;

        // Lock the dependent row so concurrent workers cannot activate it twice.
        const activated = await this.dataSource.transaction(async (manager) => {
          const dependent = await manager.findOne(Job, {
            where: { id: candidate.id, status: 'SCHEDULED' },
            lock: { mode: 'pessimistic_write' },
          });

          if (!dependent) return false;

          const parents = await manager.find(Job, {
            where: { id: In(parentIds) },
          });

          if (
            parents.length !== parentIds.length ||
            parents.some((parent) => parent.status !== 'COMPLETED')
          ) {
            return false;
          }

          dependent.status = 'QUEUED';
          dependent.runAt = new Date();
          await manager.save(Job, dependent);
          return true;
        });

        if (!activated) continue;

        const queue = await this.queueRepository.findOne({
          where: { id: candidate.queueId },
        });

        if (!queue) {
          this.logger.error(
            `Cannot enqueue dependent job ${candidate.id}: queue ${candidate.queueId} was not found.`
          );
          continue;
        }

        const bullQueue = this.getBullQueue(queue.id);
        await bullQueue.add(
          candidate.type,
          { jobId: candidate.id },
          { priority: candidate.priority, jobId: candidate.id }
        );

        this.logger.log(`Activated dependent job ${candidate.id}`);
      }
    } catch (err) {
      this.logger.error(
        `Dependency resolution failed: ${(err as Error).message}`
      );
    }
  }
  // Graceful shutdown
  async onModuleDestroy() {
    this.isShuttingDown = true;
    this.logger.log('Graceful shutdown initiated. Pausing claiming pipelines...');

    // Close all workers
    for (const [queueName, worker] of this.activeWorkers.entries()) {
      this.logger.log(`Closing worker connection for queue: ${queueName}`);
      await worker.close();
    }

    // Close pooled BullMQ producer connections
    for (const [queueName, bq] of this.bullQueues.entries()) {
      try {
        await bq.close();
      } catch {
        this.logger.warn(`Failed to close queue producer for ${queueName}`);
      }
    }
    this.bullQueues.clear();

    // Mark worker node INACTIVE
    try {
      const worker = await this.workerRepository.findOne({ where: { id: this.workerId } });
      if (worker) {
        worker.status = 'INACTIVE';
        await this.workerRepository.save(worker);
      }
    } catch (err) {
      // ignore
    }

    this.logger.log('Worker closed gracefully.');
  }
}


