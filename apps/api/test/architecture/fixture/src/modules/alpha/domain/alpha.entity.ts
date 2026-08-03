// LEGAL: domain/ importing the pure shared kernel.
import { identity } from '../../../shared/kernel';

export class AlphaEntity {
  constructor(readonly id: string) {
    identity(id);
  }
}
