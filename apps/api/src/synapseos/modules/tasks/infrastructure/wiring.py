from __future__ import annotations

from dataclasses import dataclass

from sqlalchemy.ext.asyncio import AsyncEngine

from synapseos.kernel import Clock, SubjectDirectory
from synapseos.modules.tasks.application.ports import TaskRepository
from synapseos.modules.tasks.application.use_cases import TaskUseCases
from synapseos.modules.tasks.infrastructure.repository import SqlTaskRepository


@dataclass(frozen=True, slots=True)
class TaskServices:
    use_cases: TaskUseCases
    repository: TaskRepository


def build_tasks(db: AsyncEngine, clock: Clock, directory: SubjectDirectory) -> TaskServices:
    repository = SqlTaskRepository(db)
    return TaskServices(use_cases=TaskUseCases(repository, clock, directory), repository=repository)
