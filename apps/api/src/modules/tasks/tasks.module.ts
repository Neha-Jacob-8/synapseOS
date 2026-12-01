import { Module } from '@nestjs/common';
import { TaskRepository } from './application/ports/task.repository';
import {
  ChangeTaskStatusUseCase,
  CreateTaskUseCase,
  DeleteTaskUseCase,
  GetTaskUseCase,
  ListTasksUseCase,
  SummariseTasksUseCase,
  UpdateTaskUseCase,
} from './application/use-cases/task.use-cases';
import { PrismaTaskRepository } from './infrastructure/prisma-task.repository';
import { TasksController } from './interface/http/tasks.controller';

/**
 * The reference module (Phase 3).
 *
 * Wiring is the whole job of this file: the port `TaskRepository` is bound to
 * its Prisma implementation HERE and nowhere else, so swapping persistence is
 * a one-line change and no use case ever learns which database it is talking
 * to.
 *
 * `Clock` and `IdGenerator` are not listed: they are provided globally by the
 * identity module. `AccessPolicy`, `SubjectDirectory` and `AuditTrail` — the
 * collaborators `WorkspaceScopeGuard` needs — likewise. This module therefore
 * declares only what it owns, which is the test that the boundaries are real.
 */
/**
 * The module's published contract, importable by other modules (§2.3). Meetings
 * accepts action items through `CreateTaskUseCase`; the assistant's TaskAgent
 * reads and (after confirmation) writes through the rest.
 */
export {
  ChangeTaskStatusUseCase,
  CreateTaskUseCase,
  GetTaskUseCase,
  ListTasksUseCase,
  UpdateTaskUseCase,
  type CreateTaskInput,
} from './application/use-cases/task.use-cases';
export type { TaskQuery, TaskSortField } from './application/ports/task.repository';
export {
  TASK_PRIORITIES,
  TASK_STATUSES,
  type Task,
  type TaskPriority,
  type TaskStatus,
} from './domain/task.entity';

@Module({
  controllers: [TasksController],
  providers: [
    { provide: TaskRepository, useClass: PrismaTaskRepository },
    CreateTaskUseCase,
    ListTasksUseCase,
    GetTaskUseCase,
    UpdateTaskUseCase,
    ChangeTaskStatusUseCase,
    DeleteTaskUseCase,
    SummariseTasksUseCase,
  ],
  /**
   * The module's published contract. Phase 6 accepts meeting action items into
   * tasks and Phase 7's TaskAgent calls these use cases — both will import
   * this module's root, never its internals (§2.3, enforced by lint).
   */
  exports: [
    CreateTaskUseCase,
    ListTasksUseCase,
    GetTaskUseCase,
    UpdateTaskUseCase,
    ChangeTaskStatusUseCase,
    SummariseTasksUseCase,
  ],
})
export class TasksModule {}
