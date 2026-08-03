import { Controller, Get, Inject, VERSION_NEUTRAL } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import {
  HealthCheck,
  HealthCheckError,
  HealthCheckService,
  type HealthCheckResult,
  type HealthIndicatorResult,
} from '@nestjs/terminus';
import { Public } from '../../../../shared/auth';
import { HealthProbe } from '../../application/ports/health-probe.port';

/**
 * Liveness and readiness are deliberately different endpoints.
 *
 *   /health       — "is the process up?" Never touches dependencies. An
 *                   orchestrator restarts the container when this fails, so it
 *                   must not fail just because Postgres is briefly unreachable.
 *   /health/ready — "can it serve traffic?" Checks dependencies. A load
 *                   balancer pulls the instance out of rotation when this fails,
 *                   which is the correct response to a database blip.
 *
 * Conflating them causes restart loops during a transient dependency outage.
 *
 * This controller depends on the `HealthProbe` PORT, not on the Prisma-backed
 * implementation. Terminus stays here because it is an HTTP concern; the
 * adaptation from our `ProbeResult` to Terminus's shape happens at this
 * boundary and nowhere else.
 */
@ApiTags('health')
/**
 * Unauthenticated. A liveness probe that needs a token is a probe that reports
 * the process as dead whenever the auth dependency is down, which is the
 * opposite of what liveness is for — and the orchestrator would restart a
 * perfectly healthy container.
 */
@Public()
/**
 * VERSION_NEUTRAL: probes live at `/health`, never `/v1/health`.
 * Kubernetes/load-balancer probe URLs must not move when the API version bumps —
 * that would silently break liveness checks on every version rollout.
 */
@Controller({ path: 'health', version: VERSION_NEUTRAL })
export class HealthController {
  constructor(
    private readonly health: HealthCheckService,
    // Explicit token required: `design:paramtypes` records `HealthProbe[]` as
    // plain `Array`, which Nest cannot resolve to a provider on its own.
    @Inject(HealthProbe) private readonly probes: HealthProbe[],
  ) {}

  @Get()
  @ApiOperation({
    summary: 'Liveness probe',
    description: 'Returns 200 whenever the process is running. Checks no dependencies.',
  })
  @ApiResponse({ status: 200, description: 'Process is alive.' })
  liveness(): { status: 'ok'; uptimeSeconds: number } {
    return { status: 'ok', uptimeSeconds: Math.floor(process.uptime()) };
  }

  @Get('ready')
  @HealthCheck()
  @ApiOperation({
    summary: 'Readiness probe',
    description: 'Verifies downstream dependencies. Returns 503 when any is unavailable.',
  })
  @ApiResponse({ status: 200, description: 'All dependencies reachable.' })
  @ApiResponse({ status: 503, description: 'At least one dependency is unavailable.' })
  readiness(): Promise<HealthCheckResult> {
    return this.health.check(
      this.probes.map((probe) => async (): Promise<HealthIndicatorResult> => {
        const result = await probe.probe();
        const payload: HealthIndicatorResult = {
          [probe.name]: { status: result.healthy ? 'up' : 'down', ...result.details },
        };

        // Terminus signals 503 by throwing, not by returning a down status.
        if (!result.healthy) {
          throw new HealthCheckError(`${probe.name} check failed`, payload);
        }
        return payload;
      }),
    );
  }
}
