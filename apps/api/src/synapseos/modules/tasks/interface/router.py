"""`/tasks` — every route is workspace-scoped."""

from __future__ import annotations

from typing import Annotated, Any, Literal

from fastapi import APIRouter, Query, Request, Response, status
from pydantic import Field, StringConstraints

from synapseos.infra.http.auth import CurrentScope, container_of, route_policy
from synapseos.infra.http.validation import IsoTimestamp, RequestBody, ResponseBody, parse_timestamp
from synapseos.kernel import TaskId, UserId, ValidationError, is_uuid, iso, utc_now
from synapseos.modules.tasks.application.ports import TaskFilter, TaskQuery, TaskSortField
from synapseos.modules.tasks.application.use_cases import TaskUseCases
from synapseos.modules.tasks.domain import Task, TaskPriority, TaskStatus

router = APIRouter(prefix="/tasks", tags=["tasks"])

Title = Annotated[str, StringConstraints(min_length=1, max_length=200)]
Description = Annotated[str, StringConstraints(max_length=10_000)]


class CreateTaskDto(RequestBody):
    title: Title = Field(examples=["Draft the Q3 handover note"])
    description: Description | None = None
    priority: TaskPriority | None = Field(default=None, json_schema_extra={"default": "MEDIUM"})
    dueAt: IsoTimestamp | None = Field(default=None, json_schema_extra={"format": "date-time"})


class UpdateTaskDto(RequestBody):
    title: Title | None = None
    description: Description | None = None
    priority: TaskPriority | None = None
    dueAt: IsoTimestamp | None = Field(
        default=None,
        description="Send null to clear the due date. Omit the field to leave it unchanged.",
        json_schema_extra={"format": "date-time"},
    )


class ChangeTaskStatusDto(RequestBody):
    status: TaskStatus = Field(
        description=(
            "Legal transitions: TODO ↔ IN_PROGRESS, either to DONE or CANCELLED, DONE back to "
            "TODO/IN_PROGRESS, CANCELLED back to TODO. Anything else returns 409."
        )
    )


class ReassignTaskDto(RequestBody):
    assigneeId: str = Field(
        description="The active employee who will own the task.", json_schema_extra={"format": "uuid"}
    )


class TaskResponse(ResponseBody):
    id: str = Field(json_schema_extra={"format": "uuid"})
    ownerId: str = Field(json_schema_extra={"format": "uuid"})
    title: str
    description: str | None
    status: TaskStatus
    priority: TaskPriority
    dueAt: str | None = Field(json_schema_extra={"format": "date-time"})
    completedAt: str | None = Field(json_schema_extra={"format": "date-time"})
    isOverdue: bool = Field(description="Open and past its due date.")
    createdFromActionItemId: str | None = Field(
        description="Set when the task was accepted from a meeting action item (Phase 6).",
        json_schema_extra={"format": "uuid"},
    )
    createdAt: str = Field(json_schema_extra={"format": "date-time"})
    updatedAt: str = Field(json_schema_extra={"format": "date-time"})


class TaskPageResponse(ResponseBody):
    items: list[TaskResponse]
    total: int = Field(description="Total matching the filter, ignoring pagination.")
    limit: int
    offset: int


class TaskSummaryResponse(ResponseBody):
    TODO: int
    IN_PROGRESS: int
    DONE: int
    CANCELLED: int


def task_response(task: Task) -> TaskResponse:
    return TaskResponse(
        id=task.id,
        ownerId=task.owner_id,
        title=task.title,
        description=task.description,
        status=task.status,
        priority=task.priority,
        dueAt=iso(task.due_at) if task.due_at else None,
        completedAt=iso(task.completed_at) if task.completed_at else None,
        isOverdue=task.is_overdue(utc_now()),
        createdFromActionItemId=task.created_from_action_item_id,
        createdAt=iso(task.created_at),
        updatedAt=iso(task.updated_at),
    )


def _task_id(value: str) -> TaskId:
    if not is_uuid(value):
        raise ValidationError("taskId must be a UUID", "request.invalid_task_id")
    return TaskId(value)


def _tasks(request: Request) -> TaskUseCases:
    return container_of(request).tasks.use_cases


@router.post(
    "",
    operation_id="Tasks_create",
    summary="Create a task",
    description=(
        "The task is owned by the workspace subject — the caller, or the employee named by `subjectUserId` "
        "when HR is acting with elevated access. There is deliberately no `ownerId` field: a task cannot be "
        "created into someone else's workspace."
    ),
    status_code=status.HTTP_201_CREATED,
)
@route_policy(workspace_scope=True)
async def create(request: Request, scope: CurrentScope, body: CreateTaskDto) -> TaskResponse:
    task = await _tasks(request).create(
        scope,
        title=body.title,
        description=body.description,
        priority=body.priority or "MEDIUM",
        due_at=parse_timestamp(body.dueAt) if body.dueAt else None,
    )
    return task_response(task)


@router.get(
    "",
    operation_id="Tasks_list",
    summary="List tasks",
    description="Filter, sort and paginate. Scoped to one workspace; never returns another user's tasks.",
)
@route_policy(workspace_scope=True)
async def list_tasks(
    request: Request,
    scope: CurrentScope,
    status_: Annotated[
        list[TaskStatus] | None,
        Query(
            alias="status",
            description="Repeat the parameter for several values: ?status=TODO&status=IN_PROGRESS",
        ),
    ] = None,
    priority: Annotated[list[TaskPriority] | None, Query()] = None,
    overdueOnly: Annotated[bool | None, Query(description="Open tasks whose due date has passed.")] = None,
    search: Annotated[
        str | None, Query(max_length=200, description="Keyword match on title and description.")
    ] = None,
    sortBy: Annotated[TaskSortField | None, Query(json_schema_extra={"default": "createdAt"})] = None,
    direction: Annotated[Literal["asc", "desc"] | None, Query(json_schema_extra={"default": "desc"})] = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 25,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> TaskPageResponse:
    page = await _tasks(request).list(
        scope,
        TaskQuery(
            limit=limit,
            offset=offset,
            filter=TaskFilter(
                status=status_, priority=priority, overdue_only=bool(overdueOnly), search=search
            ),
            sort_by=sortBy or "createdAt",
            direction=direction or "asc",
        ),
    )
    return TaskPageResponse(
        items=[task_response(t) for t in page.items], total=page.total, limit=limit, offset=offset
    )


@router.get(
    "/summary",
    operation_id="Tasks_summary",
    summary="Task counts by status",
    description="One grouped query. Feeds the dashboard without fetching every task.",
)
@route_policy(workspace_scope=True)
async def summary(request: Request, scope: CurrentScope) -> TaskSummaryResponse:
    return TaskSummaryResponse(**await _tasks(request).summarise(scope))


@router.get(
    "/{taskId}",
    operation_id="Tasks_get",
    summary="Fetch one task",
    description=(
        "Returns 404 both when the task does not exist and when it belongs to another workspace — the "
        "responses are identical so ids cannot be probed."
    ),
    responses={404: {"description": "No such task in this workspace."}},
)
@route_policy(workspace_scope=True)
async def get(request: Request, scope: CurrentScope, taskId: str) -> TaskResponse:
    return task_response(await _tasks(request).get(scope, _task_id(taskId)))


@router.patch(
    "/{taskId}",
    operation_id="Tasks_update",
    summary="Update a task",
    description=(
        "Partial update of title, description, priority and due date. Status changes go through the "
        "dedicated endpoint, which enforces the transition rules."
    ),
)
@route_policy(workspace_scope=True)
async def update(request: Request, scope: CurrentScope, taskId: str, body: UpdateTaskDto) -> TaskResponse:
    id = _task_id(taskId)
    sent = body.model_fields_set
    changes: dict[str, Any] = {}
    if body.title is not None:
        changes["title"] = body.title
    if "description" in sent:
        changes["description"] = body.description
    if body.priority is not None:
        changes["priority"] = body.priority
    if "dueAt" in sent:
        changes["due_at"] = parse_timestamp(body.dueAt) if body.dueAt else None
    return task_response(await _tasks(request).update(scope, id, **changes))


@router.post(
    "/{taskId}/status",
    operation_id="Tasks_setStatus",
    summary="Move a task through its state machine",
    description="Marking DONE stamps `completedAt`; reopening clears it. Illegal moves return 409.",
    responses={409: {"description": "Illegal transition, or the task is already in that status."}},
)
@route_policy(workspace_scope=True)
async def set_status(
    request: Request, scope: CurrentScope, taskId: str, body: ChangeTaskStatusDto
) -> TaskResponse:
    return task_response(await _tasks(request).change_status(scope, _task_id(taskId), body.status))


@router.post(
    "/{taskId}/reassign",
    operation_id="Tasks_reassign",
    summary="Move a task to another employee",
    description=(
        "HR only, from the workspace of the employee named by `subjectUserId` (elevated access, audited) "
        "to another active employee. The move and a `TASK_REASSIGNED` audit entry commit together. The "
        "returned task is no longer in the source workspace. A task accepted from a meeting action item "
        "keeps its link to the item."
    ),
    responses={
        403: {"description": "Not HR, or not acting through elevated access."},
        404: {"description": "No such task in the source workspace."},
        409: {"description": "The task already belongs to the assignee."},
        400: {"description": "The assignee is not an active employee."},
    },
)
@route_policy(workspace_scope=True, capability="employee_task:reassign")
async def reassign(request: Request, scope: CurrentScope, taskId: str, body: ReassignTaskDto) -> TaskResponse:
    if not is_uuid(body.assigneeId):
        raise ValidationError("assigneeId must be a UUID", "request.invalid_assignee_id")
    task = await _tasks(request).reassign(scope, _task_id(taskId), UserId(body.assigneeId))
    return task_response(task)


@router.delete(
    "/{taskId}",
    operation_id="Tasks_remove",
    summary="Delete a task",
    description=(
        "Permanent. A task created from a meeting action item can be deleted freely — the action item "
        "survives, because meeting history is an audit record (§1.3)."
    ),
    status_code=status.HTTP_204_NO_CONTENT,
    response_class=Response,
)
@route_policy(workspace_scope=True)
async def remove(request: Request, scope: CurrentScope, taskId: str) -> Response:
    await _tasks(request).delete(scope, _task_id(taskId))
    return Response(status_code=status.HTTP_204_NO_CONTENT)
