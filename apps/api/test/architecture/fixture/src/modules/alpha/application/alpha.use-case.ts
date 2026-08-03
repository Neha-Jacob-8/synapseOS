// LEGAL: application/ using its own domain, the kernel, and another module's
// ROOT barrel (never that module's internals).
import { identity } from '../../../shared/kernel';
import { AlphaEntity } from '../domain/alpha.entity';
import { BetaUseCase } from '../../beta/beta.module';

export class AlphaUseCase {
  constructor(private readonly beta: BetaUseCase) {}

  execute(id: string): AlphaEntity {
    this.beta.execute(identity(id));
    return new AlphaEntity(id);
  }
}
