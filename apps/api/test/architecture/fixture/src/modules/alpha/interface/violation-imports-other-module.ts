// VIOLATION: a controller calling another module directly, even via its root
// barrel. Cross-module orchestration belongs in application/, not in the HTTP
// layer — otherwise the boundary is only respected by whoever remembers to.
import { BetaUseCase } from '../../beta/beta.module';

export class OverreachingController {
  constructor(private readonly beta: BetaUseCase) {}
}
