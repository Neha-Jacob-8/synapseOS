import { identity } from '../../../shared/kernel';

export class BetaEntity {
  constructor(readonly id: string) {
    identity(id);
  }
}
