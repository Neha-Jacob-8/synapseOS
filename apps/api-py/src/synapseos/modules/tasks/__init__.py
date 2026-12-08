"""Tasks: the workspace's to-do list (Phase 3).

The root package is the module's public surface: other modules import from
here, never from its layers (enforced by tests/architecture).
"""

from synapseos.modules.tasks.application.use_cases import TaskUseCases
from synapseos.modules.tasks.domain import TASK_PRIORITIES, Task, TaskPriority

__all__ = ["TASK_PRIORITIES", "Task", "TaskPriority", "TaskUseCases"]
