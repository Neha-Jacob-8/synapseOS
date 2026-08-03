// VIOLATION: dependencies must point inward. domain/ may not import
// application/, even inside the same module.
import { AlphaUseCase } from '../application/alpha.use-case';

export class InvertedEntity {
  constructor(private readonly useCase: AlphaUseCase) {}
}
