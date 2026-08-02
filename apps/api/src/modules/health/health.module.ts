import { Module } from '@nestjs/common';
import { TerminusModule } from '@nestjs/terminus';
import { HealthController } from './interface/http/health.controller';
import { DatabaseHealthIndicator } from './infrastructure/database.health-indicator';

/**
 * Health module.
 *
 * It follows the standard four-layer folder convention even though it has no
 * domain logic — uniformity over per-module optimisation (§2.2). It is also the
 * first module in the repo, so it doubles as the smallest possible worked
 * example of the layout that Phase 3's reference module will formalise.
 */
@Module({
  imports: [TerminusModule],
  controllers: [HealthController],
  providers: [DatabaseHealthIndicator],
})
export class HealthModule {}
