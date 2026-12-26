import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiBearerAuth } from '@nestjs/swagger';
import { WorkerService } from './worker.service';
import { AuthGuard } from '../auth/auth.guard';
import { RolesGuard } from '../org/rbac.guard';
import { Roles } from '../org/roles.decorator';

@ApiTags('Workers')
@ApiBearerAuth()
@UseGuards(AuthGuard, RolesGuard)
@Controller({ path: 'workers', version: '1' })
export class WorkerController {
  constructor(private readonly workerService: WorkerService) {}

  @Get()
  @Roles('OWNER', 'ADMIN')
  @ApiOperation({ summary: 'List worker health and execution statistics' })
  @ApiResponse({ status: 200, description: 'Success' })
  async list() {
    return this.workerService.listWorkers();
  }
}
