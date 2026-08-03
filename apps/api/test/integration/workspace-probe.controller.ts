import { Controller, Get } from '@nestjs/common';
import { RequiresWorkspaceScope, Scope } from '../../src/shared/auth';
import type { WorkspaceScope } from '../../src/shared/kernel';

/**
 * Stands in for the workspace-content endpoints that arrive in Phase 3.
 *
 * It does exactly what a real one will: declare `@RequiresWorkspaceScope()`,
 * receive an already-authorized `@Scope()`, and read nothing else. That makes
 * it a faithful probe of the guard chain — the scope it echoes back is the same
 * object a task repository would filter on.
 *
 * Test-only. Mounted by the harness, never by AppModule.
 */
@Controller({ path: 'workspace-probe', version: '1' })
export class WorkspaceProbeController {
  @Get()
  @RequiresWorkspaceScope()
  read(@Scope() scope: WorkspaceScope): {
    subjectUserId: string;
    actorUserId: string;
    grantReason: string;
  } {
    return {
      subjectUserId: scope.subjectUserId,
      actorUserId: scope.actorUserId,
      grantReason: scope.grantReason,
    };
  }
}
