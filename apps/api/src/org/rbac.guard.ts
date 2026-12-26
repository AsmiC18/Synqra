import { CanActivate, ExecutionContext, Injectable, ForbiddenException, BadRequestException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { OrganizationMember, Project, Queue, Job } from 'shared';

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    @InjectRepository(OrganizationMember) private readonly members: Repository<OrganizationMember>,
    private readonly dataSource: DataSource,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const user = request.user;
    if (!user?.id) throw new ForbiddenException('Authenticated user required');
    const required = this.reflector.getAllAndOverride<string[]>('roles', [context.getHandler(), context.getClass()]) || [];
    const routeOrgId = request.params?.orgId;
    const headerOrgId = request.headers['x-organization-id'];
    if (Array.isArray(headerOrgId)) throw new BadRequestException('Provide one organization ID');
    const projectId = request.params?.projectId;
    const queueId = request.params?.queueId;
    const jobId = request.params?.jobId;
    let organizationId = routeOrgId || headerOrgId;

    // Infer the tenant from the requested resource when the client does not
    // explicitly send an organization header. This supports multi-org users.
    if (!organizationId && projectId) {
      const project = await this.dataSource.getRepository(Project).findOne({ where: { id: projectId } });
      organizationId = project?.organizationId;
    }
    if (!organizationId && queueId) {
      const queue = await this.dataSource.getRepository(Queue).createQueryBuilder('queue')
        .innerJoin('queue.project', 'project').select('project.organizationId', 'organizationId')
        .where('queue.id = :queueId', { queueId }).getRawOne();
      organizationId = queue?.organizationId;
    }
    if (!organizationId && jobId) {
      const job = await this.dataSource.getRepository(Job).createQueryBuilder('job')
        .innerJoin('job.queue', 'queue').innerJoin('queue.project', 'project')
        .select('project.organizationId', 'organizationId').where('job.id = :jobId', { jobId }).getRawOne();
      organizationId = job?.organizationId;
    }

    const membership = organizationId
      ? await this.members.findOne({ where: { userId: user.id, organizationId } })
      : await this.members.findOne({ where: { userId: user.id } });
    if (!membership) throw new ForbiddenException('You are not a member of this organization');
    if (required.length && !required.includes(membership.role)) throw new ForbiddenException('Insufficient organization permissions');
    const orgId = membership.organizationId;
    if (projectId) {
      const project = await this.dataSource.getRepository(Project).findOne({ where: { id: projectId, organizationId: orgId } });
      if (!project) throw new ForbiddenException('Project is outside the active organization');
    }
    if (queueId) {
      const queue = await this.dataSource.getRepository(Queue).createQueryBuilder('queue')
        .innerJoin('queue.project', 'project').where('queue.id = :queueId AND project.organizationId = :orgId', { queueId, orgId }).getOne();
      if (!queue) throw new ForbiddenException('Queue is outside the active organization');
    }
    if (jobId) {
      const job = await this.dataSource.getRepository(Job).createQueryBuilder('job')
        .innerJoin('job.queue', 'queue').innerJoin('queue.project', 'project')
        .where('job.id = :jobId AND project.organizationId = :orgId', { jobId, orgId }).getOne();
      if (!job) throw new ForbiddenException('Job is outside the active organization');
    }
    request.organizationId = orgId;
    request.userRole = membership.role;
    return true;
  }
}
