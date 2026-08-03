import { Global, Module } from '@nestjs/common';
import { AuditTrail } from '../../shared/kernel';
import { AuditQuery } from './application/ports/audit-query.port';
import { PrismaAuditQuery } from './infrastructure/prisma-audit-query';
import { PrismaAuditTrail } from './infrastructure/prisma-audit-trail';
import { AuditController } from './interface/http/audit.controller';

/**
 * The audit module.
 *
 * `@Global` for one specific reason: `AuditTrail` is a dependency of
 * `WorkspaceScope.authorize`, which every module that reads workspace content
 * will use from Phase 3 onward. The alternative is every future module
 * importing AuditModule — and the one that forgets does not fail to compile,
 * it just fails to leave a record.
 *
 * The port lives in `shared/kernel`; this module supplies the implementation.
 * So a module depending on auditing depends on the kernel, not on this.
 */
@Global()
@Module({
  controllers: [AuditController],
  providers: [
    { provide: AuditTrail, useClass: PrismaAuditTrail },
    { provide: AuditQuery, useClass: PrismaAuditQuery },
  ],
  exports: [AuditTrail],
})
export class AuditModule {}
