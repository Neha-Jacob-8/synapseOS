// VIOLATION: the same deep cross-module import, laundered through a path alias.
// `boundaries` relies on the resolver; `no-restricted-imports` is purely
// syntactic, so it catches this even if resolution ever breaks. That redundancy
// is the point — the two rules fail independently.
import { BetaEntity } from '@modules/beta/domain/beta.entity';

export class AliasedSmugglingUseCase {
  constructor(private readonly beta: BetaEntity) {}
}
