// VIOLATION: application/ may reach another module ONLY through its root
// barrel. This bypasses `beta.module.ts` and binds to Beta's internals, which
// is what turns a modular monolith back into a big ball of mud.
import { BetaUseCase } from '../../beta/application/beta.use-case';

export class SmugglingUseCase {
  constructor(private readonly beta: BetaUseCase) {}
}
