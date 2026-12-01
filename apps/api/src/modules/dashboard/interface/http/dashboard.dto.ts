import { ApiProperty } from '@nestjs/swagger';

export class TaskCountsResponse {
  @ApiProperty({ type: Number }) open!: number;
  @ApiProperty({ type: Number }) inProgress!: number;
  @ApiProperty({ type: Number }) overdue!: number;
  @ApiProperty({ type: Number, description: 'Due between now and the end of today (UTC).' }) dueToday!: number;
  @ApiProperty({ type: Number, description: 'Due in the next 7 days.' }) dueThisWeek!: number;
  @ApiProperty({ type: Number, description: 'Completed in the last 7 days.' }) completedThisWeek!: number;
}

export class UpcomingTaskResponse {
  @ApiProperty({ type: String, format: 'uuid' }) id!: string;
  @ApiProperty({ type: String }) title!: string;
  @ApiProperty({ type: String, enum: ['TODO', 'IN_PROGRESS'] }) status!: string;
  @ApiProperty({ type: String, enum: ['LOW', 'MEDIUM', 'HIGH', 'URGENT'] }) priority!: string;
  @ApiProperty({ type: String, format: 'date-time', nullable: true }) dueAt!: string | null;
  @ApiProperty({ type: Boolean }) overdue!: boolean;
}

export class RecentMeetingResponse {
  @ApiProperty({ type: String, format: 'uuid' }) id!: string;
  @ApiProperty({ type: String }) title!: string;
  @ApiProperty({ type: String }) status!: string;
  @ApiProperty({ type: String, format: 'date-time', description: 'When it was recorded, else uploaded.' }) heldAt!: string;
  @ApiProperty({ type: Number, description: 'Action items still awaiting accept or discard.' }) undecidedActionItems!: number;
}

export class RecentDocumentResponse {
  @ApiProperty({ type: String, format: 'uuid' }) id!: string;
  @ApiProperty({ type: String }) filename!: string;
  @ApiProperty({ type: String }) status!: string;
  @ApiProperty({ type: String, format: 'date-time' }) uploadedAt!: string;
}

export class PipelineCountsResponse {
  @ApiProperty({ type: Number }) documents!: number;
  @ApiProperty({ type: Number }) meetings!: number;
}

export class DashboardResponse {
  @ApiProperty({ type: () => TaskCountsResponse }) tasks!: TaskCountsResponse;

  @ApiProperty({
    type: () => UpcomingTaskResponse,
    isArray: true,
    description: 'Up to five open tasks, soonest due first; undated tasks last.',
  })
  upcomingTasks!: UpcomingTaskResponse[];

  @ApiProperty({ type: () => RecentMeetingResponse, isArray: true }) recentMeetings!: RecentMeetingResponse[];
  @ApiProperty({ type: () => RecentDocumentResponse, isArray: true }) recentDocuments!: RecentDocumentResponse[];

  @ApiProperty({ type: Number, description: 'Meeting action items awaiting a decision, across all meetings.' })
  undecidedActionItems!: number;

  @ApiProperty({ type: () => PipelineCountsResponse, description: 'Uploads still being processed.' })
  processing!: PipelineCountsResponse;

  @ApiProperty({ type: () => PipelineCountsResponse, description: 'Uploads whose processing failed.' })
  failed!: PipelineCountsResponse;

  @ApiProperty({
    type: String,
    format: 'date-time',
    description: 'When the read model was last rebuilt. Updates arrive within seconds of a change.',
  })
  refreshedAt!: string;
}

export class RecommendationResponse {
  @ApiProperty({ type: String, format: 'uuid' }) taskId!: string;
  @ApiProperty({ type: String }) title!: string;
  @ApiProperty({ type: String }) reason!: string;
}

export class RecommendationsResponse {
  @ApiProperty({
    type: String,
    enum: ['ready', 'empty', 'unavailable'],
    description: '`empty`: no open tasks. `unavailable`: no model configured, or it failed — show nothing.',
  })
  status!: string;

  @ApiProperty({ type: () => RecommendationResponse, isArray: true }) items!: RecommendationResponse[];

  @ApiProperty({ type: String, format: 'date-time', nullable: true }) generatedAt!: string | null;

  @ApiProperty({
    type: Boolean,
    description: 'True when served from cache: suggestions are recomputed only when the open tasks change.',
  })
  cached!: boolean;
}
