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
import { TaskId, ValidationError, isUuid, type WorkspaceScope } from '../../../../shared/kernel';
import { RequiresWorkspaceScope, Scope } from '../../../../shared/auth';
import type { Task } from '../../domain/task.entity';
import {
  ChangeTaskStatusUseCase,
  CreateTaskUseCase,
  DeleteTaskUseCase,
  GetTaskUseCase,
  ListTasksUseCase,
  SummariseTasksUseCase,
  UpdateTaskUseCase,
} from '../../application/use-cases/task.use-cases';
import {
  ChangeTaskStatusDto,
  CreateTaskDto,
  ListTasksQueryDto,
  TaskPageResponse,
  TaskResponse,
  TaskSummaryResponse,
  UpdateTaskDto,
} from './dto/task.dto';

/**
 * Tasks — the first endpoints that read personal workspace content, and
 * therefore the first real use of `WorkspaceScope` (§3.1).
 *
 * `@RequiresWorkspaceScope()` on the controller makes the scope guard run for
 * every handler here. The guard resolves and authorizes exactly one scope per
 * request; `@Scope()` hands the finished object to the handler. No use case or
 * repository in this module can construct one, so "whose data is this request
 * touching?" has a single answer, decided in a single place.
 *
 * The `subjectUserId` query parameter (handled by the guard, not here) is what
 * lets HR read an employee's tasks — and every such read writes an audit entry
 * before any row is returned.
 */
@ApiTags('tasks')
@ApiBearerAuth('access-token')
@RequiresWorkspaceScope()
@Controller({ path: 'tasks', version: '1' })
export class TasksController {
  constructor(
    private readonly createTask: CreateTaskUseCase,
    private readonly listTasks: ListTasksUseCase,
    private readonly getTask: GetTaskUseCase,
    private readonly updateTask: UpdateTaskUseCase,
    private readonly changeStatus: ChangeTaskStatusUseCase,
    private readonly deleteTask: DeleteTaskUseCase,
    private readonly summarise: SummariseTasksUseCase,
  ) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Create a task',
    description:
      'The task is owned by the workspace subject — the caller, or the employee named by ' +
      '`subjectUserId` when HR is acting with elevated access. There is deliberately no ' +
      '`ownerId` field: a task cannot be created into someone else\'s workspace.',
  })
  @ApiResponse({ status: 201, type: TaskResponse })
  async create(@Scope() scope: WorkspaceScope, @Body() body: CreateTaskDto): Promise<TaskResponse> {
    const result = await this.createTask.execute(scope, {
      title: body.title,
      description: body.description ?? null,
      ...(body.priority === undefined ? {} : { priority: body.priority }),
      dueAt: parseDueAt(body.dueAt),
    });

    if (result.isErr()) throw result.unwrapErr();
    return toResponse(result.unwrap());
  }

  @Get()
  @ApiOperation({
    summary: 'List tasks',
    description: 'Filter, sort and paginate. Scoped to one workspace; never returns another user\'s tasks.',
  })
  @ApiResponse({ status: 200, type: TaskPageResponse })
  async list(
    @Scope() scope: WorkspaceScope,
    @Query() query: ListTasksQueryDto,
  ): Promise<TaskPageResponse> {
    const limit = query.limit ?? 25;
    const offset = query.offset ?? 0;

    const page = await this.listTasks.execute(scope, {
      filter: {
        ...(query.status === undefined ? {} : { status: query.status }),
        ...(query.priority === undefined ? {} : { priority: query.priority }),
        ...(query.overdueOnly === undefined ? {} : { overdueOnly: query.overdueOnly }),
        ...(query.search === undefined ? {} : { search: query.search }),
      },
      ...(query.sortBy === undefined ? {} : { sortBy: query.sortBy }),
      ...(query.direction === undefined ? {} : { direction: query.direction }),
      limit,
      offset,
    });

    return { items: page.items.map(toResponse), total: page.total, limit, offset };
  }

  @Get('summary')
  @ApiOperation({
    summary: 'Task counts by status',
    description: 'One grouped query. Feeds the dashboard without fetching every task.',
  })
  @ApiResponse({ status: 200, type: TaskSummaryResponse })
  async summary(@Scope() scope: WorkspaceScope): Promise<TaskSummaryResponse> {
    return this.summarise.execute(scope);
  }

  @Get(':taskId')
  @ApiParam({ name: 'taskId', format: 'uuid' })
  @ApiOperation({
    summary: 'Fetch one task',
    description:
      'Returns 404 both when the task does not exist and when it belongs to another ' +
      'workspace — the responses are identical so ids cannot be probed.',
  })
  @ApiResponse({ status: 200, type: TaskResponse })
  @ApiResponse({ status: 404, description: 'No such task in this workspace.' })
  async get(@Scope() scope: WorkspaceScope, @Param('taskId') taskId: string): Promise<TaskResponse> {
    const result = await this.getTask.execute(scope, parseTaskId(taskId));
    if (result.isErr()) throw result.unwrapErr();
    return toResponse(result.unwrap());
  }

  @Patch(':taskId')
  @ApiParam({ name: 'taskId', format: 'uuid' })
  @ApiOperation({
    summary: 'Update a task',
    description:
      'Partial update of title, description, priority and due date. Status changes go ' +
      'through the dedicated endpoint, which enforces the transition rules.',
  })
  @ApiResponse({ status: 200, type: TaskResponse })
  async update(
    @Scope() scope: WorkspaceScope,
    @Param('taskId') taskId: string,
    @Body() body: UpdateTaskDto,
  ): Promise<TaskResponse> {
    const result = await this.updateTask.execute(scope, parseTaskId(taskId), {
      ...(body.title === undefined ? {} : { title: body.title }),
      ...(body.description === undefined ? {} : { description: body.description }),
      ...(body.priority === undefined ? {} : { priority: body.priority }),
      ...(body.dueAt === undefined ? {} : { dueAt: parseDueAt(body.dueAt) }),
    });

    if (result.isErr()) throw result.unwrapErr();
    return toResponse(result.unwrap());
  }

  @Post(':taskId/status')
  @HttpCode(HttpStatus.OK)
  @ApiParam({ name: 'taskId', format: 'uuid' })
  @ApiOperation({
    summary: 'Move a task through its state machine',
    description: 'Marking DONE stamps `completedAt`; reopening clears it. Illegal moves return 409.',
  })
  @ApiResponse({ status: 200, type: TaskResponse })
  @ApiResponse({ status: 409, description: 'Illegal transition, or the task is already in that status.' })
  async setStatus(
    @Scope() scope: WorkspaceScope,
    @Param('taskId') taskId: string,
    @Body() body: ChangeTaskStatusDto,
  ): Promise<TaskResponse> {
    const result = await this.changeStatus.execute(scope, parseTaskId(taskId), body.status);
    if (result.isErr()) throw result.unwrapErr();
    return toResponse(result.unwrap());
  }

  @Delete(':taskId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiParam({ name: 'taskId', format: 'uuid' })
  @ApiOperation({
    summary: 'Delete a task',
    description:
      'Permanent. A task created from a meeting action item can be deleted freely — the ' +
      'action item survives, because meeting history is an audit record (§1.3).',
  })
  @ApiResponse({ status: 204, description: 'Deleted.' })
  async remove(@Scope() scope: WorkspaceScope, @Param('taskId') taskId: string): Promise<void> {
    const result = await this.deleteTask.execute(scope, parseTaskId(taskId));
    if (result.isErr()) throw result.unwrapErr();
  }
}

const parseTaskId = (value: string): TaskId => {
  if (!isUuid(value)) {
    throw new ValidationError('taskId must be a UUID', 'request.invalid_task_id');
  }
  return TaskId(value);
};

const parseDueAt = (value: string | null | undefined): Date | null => {
  if (value === null || value === undefined) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new ValidationError('dueAt must be an ISO 8601 timestamp', 'request.invalid_due_at');
  }
  return parsed;
};

const toResponse = (task: Task): TaskResponse => ({
  id: task.id,
  ownerId: task.ownerId,
  title: task.title,
  description: task.description,
  status: task.status,
  priority: task.priority,
  dueAt: task.dueAt?.toISOString() ?? null,
  completedAt: task.completedAt?.toISOString() ?? null,
  // Computed here rather than stored: it is a function of the clock, and a
  // persisted flag would be wrong the moment the deadline passes.
  isOverdue: task.isOverdue(new Date()),
  createdFromActionItemId: task.createdFromActionItemId,
  createdAt: task.createdAt.toISOString(),
  updatedAt: task.updatedAt.toISOString(),
});
