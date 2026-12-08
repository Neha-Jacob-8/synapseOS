"""Tasks: the workspace's to-do list (Phase 3).

The root package is the module's public surface: other modules import from
here, never from its layers (enforced by tests/architecture).
"""

from synapseos.modules.tasks.application.ports import TaskFilter, TaskQuery, TaskSortField
from synapseos.modules.tasks.application.use_cases import TaskUseCases
from synapseos.modules.tasks.domain import TASK_PRIORITIES, TASK_STATUSES, Task, TaskPriority, TaskStatus

__all__ = [
    "TASK_PRIORITIES",
    "TASK_STATUSES",
    "Task",
    "TaskFilter",
    "TaskPriority",
    "TaskQuery",
    "TaskSortField",
    "TaskStatus",
    "TaskUseCases",
]
