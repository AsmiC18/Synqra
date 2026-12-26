import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Queue, RetryPolicy, Project, Job, JobExecution } from 'shared';

@Injectable()
export class QueueService {
  constructor(
    @InjectRepository(Queue)
    private readonly queueRepository: Repository<Queue>,
    @InjectRepository(RetryPolicy)
    private readonly retryPolicyRepository: Repository<RetryPolicy>,
    @InjectRepository(Project)
    private readonly projectRepository: Repository<Project>,
    @InjectRepository(Job)
    private readonly jobRepository: Repository<Job>,
    @InjectRepository(JobExecution)
    private readonly executionRepository: Repository<JobExecution>
  ) {}

  async onModuleInit() {
    // Seed only reusable retry policies. User, organization and project records
    // are created through the authenticated signup and organization APIs.
    const defaults = [
      { name: 'Default Fixed', strategy: 'FIXED' as const, baseDelayMs: 1000, maxDelayMs: 5000, maxRetries: 3 },
      { name: 'Default Linear', strategy: 'LINEAR' as const, baseDelayMs: 2000, maxDelayMs: 10000, maxRetries: 3 },
      { name: 'Default Exponential', strategy: 'EXPONENTIAL' as const, baseDelayMs: 1000, maxDelayMs: 60000, maxRetries: 5 },
    ];
    for (const policy of defaults) {
      const existing = await this.retryPolicyRepository.findOne({ where: { name: policy.name } });
      if (!existing) await this.retryPolicyRepository.save(this.retryPolicyRepository.create(policy));
    }
  }

  async createQueue(
    projectId: string,
    name: string,
    priority: number,
    concurrencyLimit: number,
    retryPolicyId: string,
    rateLimitWindowMs?: number,
    rateLimitMaxJobs?: number
  ) {
    const project = await this.projectRepository.findOne({ where: { id: projectId } });
    if (!project) {
      throw new NotFoundException('Project not found');
    }

    const policy = await this.retryPolicyRepository.findOne({ where: { id: retryPolicyId } });
    if (!policy) {
      throw new NotFoundException('Retry policy not found');
    }

    const existing = await this.queueRepository.findOne({ where: { projectId, name } });
    if (existing) {
      throw new BadRequestException('A queue with this name already exists in this project');
    }

    const queue = this.queueRepository.create({
      projectId,
      name,
      priority,
      concurrencyLimit,
      retryPolicyId,
      rateLimitWindowMs,
      rateLimitMaxJobs,
      status: 'ACTIVE',
    });

    return this.queueRepository.save(queue);
  }

  async listProjectQueues(projectId: string) {
    return this.queueRepository.find({
      where: { projectId },
      relations: ['retryPolicy'],
    });
  }

  async getQueueDetails(queueId: string) {
    const queue = await this.queueRepository.findOne({
      where: { id: queueId },
      relations: ['retryPolicy'],
    });

    if (!queue) {
      throw new NotFoundException('Queue not found');
    }

    return queue;
  }

  async getQueueHealth(queueId: string) {
    const queue = await this.getQueueDetails(queueId);

    // Query job counts by status
    const statusCounts = await this.jobRepository
      .createQueryBuilder('job')
      .select('job.status', 'status')
      .addSelect('COUNT(job.id)', 'count')
      .where('job.queueId = :queueId', { queueId })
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

    for (const row of statusCounts) {
      counts[row.status] = parseInt(row.count, 10);
    }

    // Calculate latency metrics from executions
    // Let's get average duration of completed jobs
    const durationRes = await this.executionRepository
      .createQueryBuilder('execution')
      .innerJoin('execution.job', 'job')
      .select('AVG(execution.durationMs)', 'avgDuration')
      .where('job.queueId = :queueId', { queueId })
      .andWhere("execution.status = 'COMPLETED'")
      .getRawOne();
    const averageDurationMs = Math.round(Number(durationRes?.avgDuration || 0));

    return {
      queueId: queue.id,
      name: queue.name,
      status: queue.status,
      concurrencyLimit: queue.concurrencyLimit,
      priority: queue.priority,
      jobCounts: counts,
      metrics: {
        averageDurationMs,
      },
    };
  }

  async updateQueue(
    queueId: string,
    attrs: {
      priority?: number;
      concurrencyLimit?: number;
      retryPolicyId?: string;
      status?: 'ACTIVE' | 'PAUSED';
      rateLimitWindowMs?: number;
      rateLimitMaxJobs?: number;
    }
  ) {
    const queue = await this.getQueueDetails(queueId);

    if (attrs.retryPolicyId) {
      const policy = await this.retryPolicyRepository.findOne({ where: { id: attrs.retryPolicyId } });
      if (!policy) {
        throw new NotFoundException('Retry policy not found');
      }
    }

    Object.assign(queue, attrs);
    return this.queueRepository.save(queue);
  }

  async getRetryPolicies() {
    return this.retryPolicyRepository.find();
  }

  async createRetryPolicy(name: string, strategy: 'FIXED' | 'LINEAR' | 'EXPONENTIAL', baseDelayMs: number, maxDelayMs: number, maxRetries: number) {
    const policy = this.retryPolicyRepository.create({
      name,
      strategy,
      baseDelayMs,
      maxDelayMs,
      maxRetries,
    });
    return this.retryPolicyRepository.save(policy);
  }
}
