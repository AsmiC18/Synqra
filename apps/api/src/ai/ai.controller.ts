import { Body, Controller, Get, Param, Post, Req, UseGuards } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiBearerAuth, ApiParam, ApiProperty } from '@nestjs/swagger';
import { IsString, MaxLength, MinLength } from 'class-validator';
import { AiService } from './ai.service';
import { AuthGuard } from '../auth/auth.guard';
import { RolesGuard } from '../org/rbac.guard';
import { Roles } from '../org/roles.decorator';

class AssistantQuestionDto {
  @ApiProperty({ example: 'How should I configure retries for transient HTTP failures?' })
  @IsString() @MinLength(1) @MaxLength(4000)
  question!: string;
}

@ApiTags('AI Assistant')
@ApiBearerAuth()
@UseGuards(AuthGuard, RolesGuard)
@Controller({ path: 'ai', version: '1' })
export class AiController {
  constructor(private readonly aiService: AiService) {}

  @Get('status')
  @Roles('OWNER', 'ADMIN', 'MEMBER', 'VIEWER')
  @ApiOperation({ summary: 'Check whether the LLM provider is configured' })
  status() { return { enabled: this.aiService.isConfigured(), provider: 'openai-compatible', model: process.env.OPENAI_MODEL || 'gpt-4o-mini' }; }

  @Post('assistant')
  @Roles('OWNER', 'ADMIN', 'MEMBER', 'VIEWER')
  @ApiOperation({ summary: 'Ask the AI operations assistant a question' })
  assistant(@Body() dto: AssistantQuestionDto, @Req() request: any) {
    return this.aiService.assistant(dto.question, request.organizationId);
  }

  @Get('jobs/:jobId/summary')
  @Roles('OWNER', 'ADMIN', 'MEMBER', 'VIEWER')
  @ApiOperation({ summary: 'Generate an LLM-based diagnosis from a job execution history' })
  @ApiParam({ name: 'jobId', type: 'string' })
  @ApiResponse({ status: 200, description: 'AI diagnosis generated' })
  getSummary(@Param('jobId') jobId: string, @Req() request: any) {
    return this.aiService.generateFailureSummary(jobId, request.organizationId);
  }
}
