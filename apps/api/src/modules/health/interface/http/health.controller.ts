import { Controller, Get } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { HealthCheck, HealthCheckService, type HealthCheckResult } from '@nestjs/terminus';
import { DatabaseHealthIndicator } from '../../infrastructure/database.health-indicator';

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
 */
@ApiTags('health')
@Controller('health')
export class HealthController {
  constructor(
    private readonly health: HealthCheckService,
    private readonly database: DatabaseHealthIndicator,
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
    return this.health.check([() => this.database.check('database')]);
  }
}
