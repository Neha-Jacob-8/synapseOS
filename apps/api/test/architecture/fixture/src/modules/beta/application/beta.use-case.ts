import { BetaEntity } from '../domain/beta.entity';

export class BetaUseCase {
  execute(id: string): BetaEntity {
    return new BetaEntity(id);
  }
}
