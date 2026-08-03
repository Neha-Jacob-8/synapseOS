// LEGAL: interface/ drives its own module's use cases.
import { AlphaUseCase } from '../../application/alpha.use-case';

export class AlphaController {
  constructor(private readonly useCase: AlphaUseCase) {}

  get(id: string): string {
    return this.useCase.execute(id).id;
  }
}
