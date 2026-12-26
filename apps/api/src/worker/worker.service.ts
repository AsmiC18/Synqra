import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource, LessThan, IsNull } from 'typeorm';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Worker, WorkerHeartbeat, Job, JobExecution, JobLog, Queue, DeadLetterQueueEntry } from 'shared';
import { RedisService } from '../redis/redis.service';
import { Queue as BullQueue } from 'bullmq';

@Injectable()
export class WorkerService implements OnModuleDestroy {
  private readonly logger = new Logger(WorkerService.name);
  private bullQueues: Map<string, BullQueue> = new Map();

  constructor(
    @InjectRepository(Worker)
    private readonly workerRepository: Repository<Worker>,
    @InjectRepository(WorkerHeartbeat)
    private readonly heartbeatRepository: Repository<WorkerHeartbeat>,
    @InjectRepository(Job)
    private readonly jobRepository: Repository<Job>,
    @InjectRepository(JobExecution)
    private readonly executionRepository: Repository<JobExecution>,
    @InjectRepository(Queue)
    private readonly queueRepository: Repository<Queue>,
    private readonly redisService: RedisService,
    private readonly dataSource: DataSource
  ) {}

  async onModuleDestroy() {
    await Promise.all([...this.bullQueues.values()].map(queue => queue.close().catch(() => undefined)));
    this.bullQueues.clear();
  }

  private getBullQueue(queueId: string): BullQueue {
    const queueName = `synqra-${queueId}`;
    let bq = this.bullQueues.get(queueName);
    if (!bq) {
      bq = new BullQueue(queueName, { connection: this.redisService.getClient() as any });
      this.bullQueues.set(queueName, bq);
    }
    return bq;
  }

  async listWorkers() {
    const workers = await this.workerRepository.find({ order: { lastHeartbeatAt: 'DESC' } });
    return Promise.all(workers.map(async worker => {
      const [aggregate, heartbeats] = await Promise.all([
        this.executionRepository.createQueryBuilder('execution')
          .select('COUNT(execution.id)', 'jobsProcessed')
          .addSelect("SUM(CASE WHEN execution.status = 'COMPLETED' THEN 1 ELSE 0 END)", 'successes')
          .addSelect("SUM(CASE WHEN execution.status = 'FAILED' THEN 1 ELSE 0 END)", 'failures')
          .addSelect("AVG(CASE WHEN execution.status = 'COMPLETED' THEN execution.durationMs ELSE NULL END)", 'averageDurationMs')
          .where('execution.workerId = :workerId', { workerId: worker.id }).getRawOne(),
        this.heartbeatRepository.find({ where: { workerId: worker.id }, order: { lastSeenAt: 'DESC' }, take: 20 }),
      ]);
      return {
        ...worker,
        currentLoad: heartbeats[0]?.currentLoad ?? 0,
        stats: {
          jobsProcessed: Number(aggregate?.jobsProcessed || 0),
          successes: Number(aggregate?.successes || 0),
          failures: Number(aggregate?.failures || 0),
          averageDurationMs: Math.round(Number(aggregate?.averageDurationMs || 0)),
        },
        heartbeats,
      };
    }));
  }

  // Cron running every 10 seconds to detect dead workers and recover abandoned jobs
  @Cron(CronExpression.EVERY_10_SECONDS)
  async recoverDeadWorkers() {
    this.logger.debug('Running dead worker recovery cron check...');
    const timeout = new Date(Date.now() - 30 * 1000); // 30 seconds threshold

    // Find active workers that haven't sent heartbeats in 30 seconds
    const deadWorkers = await this.workerRepository.find({
      where: {
        status: 'ACTIVE',
        lastHeartbeatAt: LessThan(timeout),
      },
    });

    for (const w of deadWorkers) {

      this.logger.warn(`Worker ${w.id} is dead (last heartbeat: ${w.lastHeartbeatAt}). Starting recovery...`);

      // Find jobs currently claimed or running by this worker
      const claimedJobs = await this.jobRepository.find({
        where: {
          claimedBy: w.id,
          status: 'RUNNING', // or CLAIMED
        },
      });

      for (const job of claimedJobs) {
        this.logger.warn(`Recovering job ${job.id} previously claimed by dead worker ${w.id}`);
        let queueId: string | undefined;
        let shouldResubmit = false;

        await this.dataSource.transaction(async (manager) => {
          const exec = await manager.findOne(JobExecution, {
            where: { jobId: job.id, workerId: w.id, finishedAt: IsNull(), status: 'RUNNING' as any },
            order: { attemptNumber: 'DESC' },
          });
          if (exec) {
            exec.status = 'FAILED';
            exec.finishedAt = new Date();
            exec.error = 'Worker connection lost (dead worker recovery)';
            exec.durationMs = Date.now() - exec.startedAt.getTime();
            await manager.save(JobExecution, exec);
            await manager.save(JobLog, manager.create(JobLog, {
              jobExecutionId: exec.id,
              level: 'ERROR',
              message: 'Worker connection lost. Job execution was aborted and is being rescheduled.',
            }));
          }

          const queue = await manager.findOne(Queue, { where: { id: job.queueId } });
          if (job.attempt < job.maxRetries) {
            job.status = 'RETRYING';
            job.claimedBy = '';
            job.claimedAt = null as any;
            job.runAt = new Date();
            await manager.save(Job, job);
            queueId = queue?.id;
            shouldResubmit = Boolean(queueId);
          } else {
            job.status = 'DLQ';
            job.failedAt = new Date();
            await manager.save(Job, job);
            await manager.save(DeadLetterQueueEntry, manager.create(DeadLetterQueueEntry, {
              jobId: job.id,
              finalError: 'Worker connection lost and maximum retries reached.',
              failureHistory: JSON.stringify([{ error: 'Worker connection lost' }]),
            }));
          }
        });

        // Publish only after the database transaction commits, so the next
        // worker cannot consume a job while its status is still RUNNING.
        if (shouldResubmit && queueId) await this.pushToBullMQ(queueId, job, `recovery-${job.id}-${Date.now()}`);
      }

      // Mark inactive only after all abandoned jobs have been handled.
      await this.workerRepository.update(
        { id: w.id, status: 'ACTIVE', lastHeartbeatAt: LessThan(timeout) },
        { status: 'INACTIVE' }
      );
    }
  }

  private async pushToBullMQ(queueId: string, dbJob: Job, queueJobId = dbJob.id) {
    const bq = this.getBullQueue(queueId);
    await bq.add(dbJob.type, { jobId: dbJob.id }, {
      priority: dbJob.priority,
      jobId: queueJobId,
    });
  }
}


