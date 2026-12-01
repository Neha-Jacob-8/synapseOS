export const SEARCH_ENTITY_TYPES = ['TASK', 'DOCUMENT', 'MEETING'] as const;
export type SearchEntityType = (typeof SEARCH_ENTITY_TYPES)[number];

export interface RankedHit {
  readonly entityType: SearchEntityType;
  readonly entityId: string;
  readonly title: string;
  /** Contextual excerpt, already highlighted by the keyword branch where available. */
  readonly snippet: string;
  /** The branch's own score. Kept for debugging; NOT used by the fusion. */
  readonly score: number;
}

export interface FusedHit extends RankedHit {
  readonly fusedScore: number;
  /** Which retrievers found it. A hit both branches agree on is the strongest signal. */
  readonly matchedBy: readonly ('keyword' | 'semantic')[];
}

/**
 * Reciprocal Rank Fusion (§3.3).
 *
 *     score(d) = Σ  1 / (k + rank_i(d))
 *
 * over each ranked list the document appears in, with rank starting at 1.
 *
 * WHY RANKS AND NOT SCORES. The two branches produce numbers that mean
 * completely different things: `ts_rank_cd` is an unbounded relevance figure
 * shaped by term frequency, while cosine similarity is bounded to [-1, 1] and
 * clusters tightly near the top. Normalising them onto a common scale requires
 * knowing each distribution, which changes with the corpus. RRF sidesteps that
 * entirely by discarding magnitudes and using only ORDER, which is the one
 * thing both branches genuinely agree on the meaning of.
 *
 * The practical consequence: a document ranked #1 by keyword and #40 by vector
 * beats one ranked #3 by both — and a document both branches place near the top
 * beats either. That is the intended behaviour.
 */
const K = 60;

/**
 * k=60 is the value from the original RRF paper and the de facto default.
 *
 * It controls how sharply rank position matters. Smaller k makes the top few
 * positions dominate; larger k flattens the curve so deeper results still
 * contribute. At 60, the gap between rank 1 and rank 2 is small (1/61 vs 1/62),
 * which is deliberate — it means a single branch cannot force its favourite to
 * the top on its own, and agreement between branches is what wins.
 */
export const rankFusion = (
  lists: { readonly source: 'keyword' | 'semantic'; readonly hits: readonly RankedHit[] }[],
  limit: number,
): FusedHit[] => {
  const accumulator = new Map<
    string,
    { hit: RankedHit; fusedScore: number; matchedBy: Set<'keyword' | 'semantic'> }
  >();

  for (const list of lists) {
    list.hits.forEach((hit, index) => {
      // Composite key: the same entity id could exist as both a task and a
      // document, and merging those would be a silent correctness bug.
      const key = `${hit.entityType}:${hit.entityId}`;
      const rank = index + 1;
      const contribution = 1 / (K + rank);

      const existing = accumulator.get(key);
      if (existing === undefined) {
        accumulator.set(key, {
          hit,
          fusedScore: contribution,
          matchedBy: new Set([list.source]),
        });
        return;
      }

      existing.fusedScore += contribution;
      existing.matchedBy.add(list.source);

      /**
       * Prefer the keyword branch's snippet: it contains the actual matched
       * terms, highlighted. The semantic branch has no notion of which words
       * matched, so its excerpt is just the opening of the document.
       */
      if (list.source === 'keyword') {
        existing.hit = hit;
      }
    });
  }

  return [...accumulator.values()]
    .map(({ hit, fusedScore, matchedBy }) => ({
      ...hit,
      fusedScore,
      // Stable order, so a hit found by both always reads "keyword, semantic".
      matchedBy: [...matchedBy].sort(),
    }))
    .sort((a, b) =>
      b.fusedScore === a.fusedScore
        ? // Deterministic tie-break. Without it, equal scores order by Map
          // insertion, which makes results shuffle between identical queries.
          a.entityId.localeCompare(b.entityId)
        : b.fusedScore - a.fusedScore,
    )
    .slice(0, limit);
};
