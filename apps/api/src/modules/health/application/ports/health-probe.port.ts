/**
 * Health probe port.
 *
 * Defined in `application/`, implemented in `infrastructure/` — the dependency
 * inversion that lets the controller stay ignorant of Prisma (§2.2).
 *
 * Note the return type is our own shape, not Terminus's `HealthIndicatorResult`.
 * A port that speaks the HTTP framework's vocabulary would drag that framework
 * into the application layer and defeat the point.
 */

export interface ProbeResult {
  healthy: boolean;
  details: Record<string, unknown>;
}

export abstract class HealthProbe {
  /** Key this probe reports under, e.g. `database`. */
  abstract readonly name: string;

  abstract probe(): Promise<ProbeResult>;
}
