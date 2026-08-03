// VIOLATION: cross-module coupling at the domain layer. Alpha's entities must
// not know Beta exists.
import { BetaEntity } from '../../beta/domain/beta.entity';

export class CoupledEntity {
  constructor(private readonly beta: BetaEntity) {}
}
