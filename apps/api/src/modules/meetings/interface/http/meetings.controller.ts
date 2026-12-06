import { RateLimit } from '../../../../shared/rate-limit/rate-limit';
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import {
  ActionItemId,
  MeetingId,
  ValidationError,
  isUuid,
  type WorkspaceScope,
} from '../../../../shared/kernel';
import { RequiresWorkspaceScope, Scope } from '../../../../shared/auth';
import type { ActionItem } from '../../domain/action-item.entity';
import type { Meeting } from '../../domain/meeting.entity';
import type { TranscriptLine } from '../../domain/transcript';
import {
  AcceptActionItemUseCase,
  ConfirmMeetingUploadUseCase,
  CorrectTranscriptLineUseCase,
  DeleteMeetingUseCase,
  DiscardActionItemUseCase,
  GetMeetingAudioUrlUseCase,
  GetMeetingUseCase,
  GetTranscriptUseCase,
  ListActionItemsUseCase,
  ListMeetingsUseCase,
  RegenerateSummaryUseCase,
  RequestMeetingUploadUseCase,
  RetryMeetingUseCase,
  UpdateMeetingUseCase,
} from '../../application/use-cases/meeting.use-cases';
import {
  AcceptActionItemDto,
  ActionItemListResponse,
  ActionItemResponse,
  AudioUrlResponse,
  CorrectTranscriptLineDto,
  TranscriptSegmentResponse,
  ListMeetingsQueryDto,
  MeetingPageResponse,
  MeetingResponse,
  MeetingUploadTicketResponse,
  RequestMeetingUploadDto,
  TranscriptResponse,
  UpdateMeetingDto,
} from './dto/meeting.dto';

/**
 * Meetings (Phase 6): upload a recording, get a timestamped transcript, a
 * summary, and action items to accept into tasks.
 *
 * Upload is the same two-step flow as documents — reserve, PUT straight to
 * storage, confirm — and every route is workspace-scoped, so HR elevated
 * access works and is audited exactly as it is for tasks and documents.
 */
@ApiTags('meetings')
@ApiBearerAuth('access-token')
@RequiresWorkspaceScope()
@Controller({ path: 'meetings', version: '1' })
export class MeetingsController {
  constructor(
    private readonly requestUpload: RequestMeetingUploadUseCase,
    private readonly confirmUpload: ConfirmMeetingUploadUseCase,
    private readonly listMeetings: ListMeetingsUseCase,
    private readonly getMeeting: GetMeetingUseCase,
    private readonly getTranscript: GetTranscriptUseCase,
    private readonly getAudioUrl: GetMeetingAudioUrlUseCase,
    private readonly updateMeeting: UpdateMeetingUseCase,
    private readonly deleteMeeting: DeleteMeetingUseCase,
    private readonly retryMeeting: RetryMeetingUseCase,
    private readonly listActionItems: ListActionItemsUseCase,
    private readonly acceptActionItem: AcceptActionItemUseCase,
    private readonly discardActionItem: DiscardActionItemUseCase,
    private readonly correctTranscriptLine: CorrectTranscriptLineUseCase,
    private readonly regenerate: RegenerateSummaryUseCase,
  ) {}

  @Post('upload-url')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Step 1 — reserve a meeting and get an upload URL for the recording',
    description:
      'Creates the meeting in AWAITING_UPLOAD and returns a presigned PUT URL valid for one ' +
      'hour. Content-Type and Content-Length are signed in.',
  })
  @ApiResponse({ status: 201, type: MeetingUploadTicketResponse })
  @ApiResponse({ status: 400, description: 'Unsupported type, or the file exceeds the size limit.' })
  async upload(
    @Scope() scope: WorkspaceScope,
    @Body() body: RequestMeetingUploadDto,
  ): Promise<MeetingUploadTicketResponse> {
    const result = await this.requestUpload.execute(scope, {
      filename: body.filename,
      mimeType: body.mimeType,
      sizeBytes: body.sizeBytes,
      title: body.title,
      recordedAt: body.recordedAt === undefined ? undefined : new Date(body.recordedAt),
      languageHint: body.language,
    });
    if (result.isErr()) throw result.unwrapErr();

    const ticket = result.unwrap();
    return {
      meetingId: ticket.meetingId,
      uploadUrl: ticket.uploadUrl,
      expiresAt: ticket.expiresAt.toISOString(),
    };
  }

  @Post(':meetingId/confirm')
  @HttpCode(HttpStatus.OK)
  @ApiParam({ name: 'meetingId', format: 'uuid' })
  @ApiOperation({
    summary: 'Step 2 — confirm the upload and start transcription',
    description: 'Verifies the recording landed, then queues it. Poll until `isProcessing` is false.',
  })
  @ApiResponse({ status: 200, type: MeetingResponse })
  @ApiResponse({ status: 409, description: 'No recording was uploaded, or it was already confirmed.' })
  async confirm(
    @Scope() scope: WorkspaceScope,
    @Param('meetingId') meetingId: string,
  ): Promise<MeetingResponse> {
    const result = await this.confirmUpload.execute(scope, parseMeetingId(meetingId));
    if (result.isErr()) throw result.unwrapErr();
    return toResponse(result.unwrap());
  }

  @Get()
  @ApiOperation({ summary: 'List meetings, most recent first' })
  @ApiResponse({ status: 200, type: MeetingPageResponse })
  async list(
    @Scope() scope: WorkspaceScope,
    @Query() query: ListMeetingsQueryDto,
  ): Promise<MeetingPageResponse> {
    const limit = query.limit ?? 25;
    const offset = query.offset ?? 0;

    const page = await this.listMeetings.execute(scope, {
      ...(query.status === undefined ? {} : { status: query.status }),
      ...(query.search === undefined ? {} : { search: query.search }),
      limit,
      offset,
    });

    return { items: page.items.map(toResponse), total: page.total, limit, offset };
  }

  @Get(':meetingId')
  @ApiParam({ name: 'meetingId', format: 'uuid' })
  @ApiOperation({ summary: 'Fetch one meeting' })
  @ApiResponse({ status: 200, type: MeetingResponse })
  @ApiResponse({ status: 404, description: 'No such meeting in this workspace.' })
  async get(
    @Scope() scope: WorkspaceScope,
    @Param('meetingId') meetingId: string,
  ): Promise<MeetingResponse> {
    const result = await this.getMeeting.execute(scope, parseMeetingId(meetingId));
    if (result.isErr()) throw result.unwrapErr();
    return toResponse(result.unwrap());
  }

  @Get(':meetingId/transcript')
  @ApiParam({ name: 'meetingId', format: 'uuid' })
  @ApiOperation({
    summary: 'The timestamped transcript',
    description: 'Segments in order. Use `startMs` to seek the audio from /audio-url.',
  })
  @ApiResponse({ status: 200, type: TranscriptResponse })
  @ApiResponse({ status: 409, description: 'Transcription has not finished.' })
  async transcript(
    @Scope() scope: WorkspaceScope,
    @Param('meetingId') meetingId: string,
  ): Promise<TranscriptResponse> {
    const result = await this.getTranscript.execute(scope, parseMeetingId(meetingId));
    if (result.isErr()) throw result.unwrapErr();

    const { meeting, segments } = result.unwrap();
    return {
      meetingId: meeting.id,
      detectedLanguage: meeting.detectedLanguage,
      durationMs: meeting.durationMs,
      segments: segments.map(toLineResponse),
    };
  }

  @Get(':meetingId/audio-url')
  @ApiParam({ name: 'meetingId', format: 'uuid' })
  @ApiOperation({ summary: 'Get a short-lived URL for playing the recording' })
  @ApiResponse({ status: 200, type: AudioUrlResponse })
  async audioUrl(
    @Scope() scope: WorkspaceScope,
    @Param('meetingId') meetingId: string,
  ): Promise<AudioUrlResponse> {
    const result = await this.getAudioUrl.execute(scope, parseMeetingId(meetingId));
    if (result.isErr()) throw result.unwrapErr();

    const link = result.unwrap();
    return { url: link.url, expiresAt: link.expiresAt.toISOString() };
  }

  @Patch(':meetingId')
  @ApiParam({ name: 'meetingId', format: 'uuid' })
  @ApiOperation({ summary: 'Rename a meeting or set when it took place' })
  @ApiResponse({ status: 200, type: MeetingResponse })
  async update(
    @Scope() scope: WorkspaceScope,
    @Param('meetingId') meetingId: string,
    @Body() body: UpdateMeetingDto,
  ): Promise<MeetingResponse> {
    const result = await this.updateMeeting.execute(scope, parseMeetingId(meetingId), {
      title: body.title,
      recordedAt:
        body.recordedAt === undefined
          ? undefined
          : body.recordedAt === null
            ? null
            : new Date(body.recordedAt),
    });
    if (result.isErr()) throw result.unwrapErr();
    return toResponse(result.unwrap());
  }

  @Patch(':meetingId/transcript/segments/:position')
  @ApiParam({ name: 'meetingId', format: 'uuid' })
  @ApiParam({ name: 'position', type: Number, description: 'The line number, from 0.' })
  @ApiOperation({
    summary: 'Correct one line of the transcript',
    description:
      'Fix a misheard word or name. The original is kept for revert, and search is updated ' +
      'with the corrected text. The summary is not rewritten automatically — the meeting then ' +
      'reports `summaryOutdated: true`. Refused (409) while the meeting is being processed.',
  })
  @ApiResponse({ status: 200, type: TranscriptSegmentResponse })
  @ApiResponse({ status: 409, description: 'The meeting is being processed, or has no transcript yet.' })
  async correctLine(
    @Scope() scope: WorkspaceScope,
    @Param('meetingId') meetingId: string,
    @Param('position') position: string,
    @Body() body: CorrectTranscriptLineDto,
  ): Promise<TranscriptSegmentResponse> {
    const result = await this.correctTranscriptLine.execute(scope, parseMeetingId(meetingId), parsePosition(position), body.text);
    if (result.isErr()) throw result.unwrapErr();
    return toLineResponse(result.unwrap());
  }

  @Post(':meetingId/transcript/segments/:position/revert')
  @HttpCode(HttpStatus.OK)
  @ApiParam({ name: 'meetingId', format: 'uuid' })
  @ApiParam({ name: 'position', type: Number })
  @ApiOperation({ summary: 'Restore a corrected line to what transcription produced' })
  @ApiResponse({ status: 200, type: TranscriptSegmentResponse })
  async revertLine(
    @Scope() scope: WorkspaceScope,
    @Param('meetingId') meetingId: string,
    @Param('position') position: string,
  ): Promise<TranscriptSegmentResponse> {
    const result = await this.correctTranscriptLine.execute(scope, parseMeetingId(meetingId), parsePosition(position), null);
    if (result.isErr()) throw result.unwrapErr();
    return toLineResponse(result.unwrap());
  }

  @Post(':meetingId/regenerate-summary')
  @HttpCode(HttpStatus.OK)
  @RateLimit('model')
  @ApiParam({ name: 'meetingId', format: 'uuid' })
  @ApiOperation({
    summary: 'Write the summary again from the current transcript',
    description:
      'Re-runs only the summary stage (the recording is not re-transcribed). Action items ' +
      'already accepted or discarded are kept with their tasks; only undecided ones are replaced.',
  })
  @ApiResponse({ status: 200, type: MeetingResponse })
  @ApiResponse({ status: 409, description: 'The meeting is still being processed.' })
  async regenerateSummary(
    @Scope() scope: WorkspaceScope,
    @Param('meetingId') meetingId: string,
  ): Promise<MeetingResponse> {
    const result = await this.regenerate.execute(scope, parseMeetingId(meetingId));
    if (result.isErr()) throw result.unwrapErr();
    return toResponse(result.unwrap());
  }

  @Post(':meetingId/retry')
  @HttpCode(HttpStatus.OK)
  @ApiParam({ name: 'meetingId', format: 'uuid' })
  @ApiOperation({
    summary: 'Re-run the failed stage',
    description:
      'From FAILED_TRANSCRIPTION re-runs transcription; from FAILED_SUMMARY re-runs only the ' +
      'summary, keeping the transcript.',
  })
  @ApiResponse({ status: 200, type: MeetingResponse })
  @ApiResponse({ status: 409, description: 'The meeting has not failed.' })
  async retry(
    @Scope() scope: WorkspaceScope,
    @Param('meetingId') meetingId: string,
  ): Promise<MeetingResponse> {
    const result = await this.retryMeeting.execute(scope, parseMeetingId(meetingId));
    if (result.isErr()) throw result.unwrapErr();
    return toResponse(result.unwrap());
  }

  @Get(':meetingId/action-items')
  @ApiParam({ name: 'meetingId', format: 'uuid' })
  @ApiOperation({
    summary: 'List the action items found in a meeting',
    description: 'Empty until the summary stage completes.',
  })
  @ApiResponse({ status: 200, type: ActionItemListResponse })
  async actionItems(
    @Scope() scope: WorkspaceScope,
    @Param('meetingId') meetingId: string,
  ): Promise<ActionItemListResponse> {
    const result = await this.listActionItems.execute(scope, parseMeetingId(meetingId));
    if (result.isErr()) throw result.unwrapErr();
    return { items: result.unwrap().map(toActionItemResponse) };
  }

  @Post(':meetingId/action-items/:itemId/accept')
  @HttpCode(HttpStatus.OK)
  @ApiParam({ name: 'meetingId', format: 'uuid' })
  @ApiParam({ name: 'itemId', format: 'uuid' })
  @ApiOperation({
    summary: 'Accept an action item, creating a task from it',
    description:
      'Optionally edit the task first: every body field is optional, and an empty body accepts ' +
      'the item as proposed. The task is always created in the meeting owner\'s workspace, ' +
      'whatever name the item mentions. Safe to repeat after a network error: a second accept ' +
      'never creates a second task.',
  })
  @ApiResponse({ status: 200, type: ActionItemResponse })
  @ApiResponse({ status: 409, description: 'The item was already accepted.' })
  async accept(
    @Scope() scope: WorkspaceScope,
    @Param('meetingId') meetingId: string,
    @Param('itemId') itemId: string,
    @Body() body: AcceptActionItemDto,
  ): Promise<ActionItemResponse> {
    const result = await this.acceptActionItem.execute(
      scope,
      parseMeetingId(meetingId),
      parseActionItemId(itemId),
      {
        title: body.title,
        description: body.description,
        priority: body.priority,
        dueAt:
          body.dueAt === undefined ? undefined : body.dueAt === null ? null : new Date(body.dueAt),
      },
    );
    if (result.isErr()) throw result.unwrapErr();
    return toActionItemResponse(result.unwrap());
  }

  @Post(':meetingId/action-items/:itemId/discard')
  @HttpCode(HttpStatus.OK)
  @ApiParam({ name: 'meetingId', format: 'uuid' })
  @ApiParam({ name: 'itemId', format: 'uuid' })
  @ApiOperation({ summary: 'Discard an action item. It can still be accepted later.' })
  @ApiResponse({ status: 200, type: ActionItemResponse })
  @ApiResponse({ status: 409, description: 'The item was already accepted.' })
  async discard(
    @Scope() scope: WorkspaceScope,
    @Param('meetingId') meetingId: string,
    @Param('itemId') itemId: string,
  ): Promise<ActionItemResponse> {
    const result = await this.discardActionItem.execute(
      scope,
      parseMeetingId(meetingId),
      parseActionItemId(itemId),
    );
    if (result.isErr()) throw result.unwrapErr();
    return toActionItemResponse(result.unwrap());
  }

  @Delete(':meetingId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiParam({ name: 'meetingId', format: 'uuid' })
  @ApiOperation({ summary: 'Delete a meeting, its transcript, and the recording' })
  @ApiResponse({ status: 204, description: 'Deleted.' })
  async remove(
    @Scope() scope: WorkspaceScope,
    @Param('meetingId') meetingId: string,
  ): Promise<void> {
    const result = await this.deleteMeeting.execute(scope, parseMeetingId(meetingId));
    if (result.isErr()) throw result.unwrapErr();
  }
}

const parseMeetingId = (value: string): MeetingId => {
  if (!isUuid(value)) {
    throw new ValidationError('meetingId must be a UUID', 'request.invalid_meeting_id');
  }
  return MeetingId(value);
};

const toResponse = (meeting: Meeting): MeetingResponse => ({
  id: meeting.id,
  ownerId: meeting.ownerId,
  title: meeting.title,
  recordedAt: meeting.recordedAt?.toISOString() ?? null,
  filename: meeting.filename,
  mimeType: meeting.mimeType,
  sizeBytes: meeting.sizeBytes,
  status: meeting.status,
  isProcessing: meeting.isProcessing,
  failureReason: meeting.failureReason,
  languageHint: meeting.languageHint,
  detectedLanguage: meeting.detectedLanguage,
  durationMs: meeting.durationMs,
  segmentCount: meeting.segmentCount,
  hasTranscript: meeting.hasTranscript,
  summary: meeting.summary,
  keyPoints: meeting.keyPoints,
  uploadedAt: meeting.uploadedAt.toISOString(),
  transcribedAt: meeting.transcribedAt?.toISOString() ?? null,
  summarisedAt: meeting.summarisedAt?.toISOString() ?? null,
  transcriptEditedAt: meeting.transcriptEditedAt?.toISOString() ?? null,
  summaryOutdated: meeting.summaryOutdated,
});

const parsePosition = (value: string): number => {
  const position = Number(value);
  if (!Number.isInteger(position) || position < 0 || position > 1_000_000) {
    throw new ValidationError('position must be a line number from 0', 'request.invalid_position');
  }
  return position;
};

const toLineResponse = (line: TranscriptLine): TranscriptSegmentResponse => ({
  position: line.position,
  startMs: line.startMs,
  endMs: line.endMs,
  speaker: line.speaker,
  text: line.text,
  edited: line.editedAt !== null,
  originalText: line.originalText,
  editedAt: line.editedAt?.toISOString() ?? null,
});

const parseActionItemId = (value: string): ActionItemId => {
  if (!isUuid(value)) {
    throw new ValidationError('itemId must be a UUID', 'request.invalid_action_item_id');
  }
  return ActionItemId(value);
};

const toActionItemResponse = (item: ActionItem): ActionItemResponse => ({
  id: item.id,
  meetingId: item.meetingId,
  position: item.position,
  description: item.description,
  assigneeName: item.assigneeName,
  dueHint: item.dueHint,
  sourceStartMs: item.sourceStartMs,
  status: item.status,
  taskId: item.taskId,
  resolvedAt: item.resolvedAt?.toISOString() ?? null,
});
