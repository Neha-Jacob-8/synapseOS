// LEGAL: the orchestrator may use the shared kernel.
import { identity } from '../../../../shared/kernel';

export const orchestrate = (): string => identity('ok');
