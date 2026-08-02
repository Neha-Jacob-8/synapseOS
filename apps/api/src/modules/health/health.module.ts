import { Module } from '@nestjs/common';
import { TerminusModule } from '@nestjs/terminus';
import { HealthController } from './interface/http/health.controller';
import { HealthProbe } from './application/ports/health-probe.port';
import { DatabaseHealthProbe } from './infrastructure/database.health-probe';

/**
 * Health module.
 *
 * It follows the standard four-layer convention despite having almost no domain
 * logic — uniformity over per-module optimisation (§2.2). As the first module in
 * the repo it doubles as the smallest worked example of the layout that Phase 3
 * formalises as the reference module.
 *
 * Note the DI wiring: the controller asks for `HealthProbe[]` (the port), and
 * this module decides that means `[DatabaseHealthProbe]`. Adding a Redis or
 * storage probe later is a one-line change here — the controller never changes.
 */
@Module({
  imports: [TerminusModule],
  controllers: [HealthController],
  providers: [
    DatabaseHealthProbe,
    {
      provide: HealthProbe,
      useFactory: (database: DatabaseHealthProbe): HealthProbe[] => [database],
      inject: [DatabaseHealthProbe],
    },
  ],
})
export class HealthModule {}
