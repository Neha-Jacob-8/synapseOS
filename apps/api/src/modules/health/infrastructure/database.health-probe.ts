import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../shared/persistence/prisma.service';
import { HealthProbe, type ProbeResult } from '../application/ports/health-probe.port';

/** Postgres implementation of the HealthProbe port. */
@Injectable()
export class DatabaseHealthProbe extends HealthProbe {
  readonly name = 'database';

  constructor(private readonly prisma: PrismaService) {
    super();
  }

  async probe(): Promise<ProbeResult> {
    const startedAt = Date.now();

    try {
      await this.prisma.ping();
      return { healthy: true, details: { responseTimeMs: Date.now() - startedAt } };
    } catch (error) {
      return {
        healthy: false,
        details: {
          responseTimeMs: Date.now() - startedAt,
          message: error instanceof Error ? error.message : 'Unknown database error',
        },
      };
    }
  }
}
