import { type WorkspaceScope } from '../../../../shared/kernel';
import type { RankedHit, SearchEntityType } from '../../domain/rank-fusion';

export interface RetrievalQuery {
  readonly text: string;
  readonly types?: readonly SearchEntityType[];
  /**
   * How many candidates each BRANCH returns before fusion — not the final page
   * size. It must be larger: a result ranked #30 by keyword and #4 by vector
   * should still surface, and it cannot if each branch only offered its top 10.
   */
  readonly candidateLimit: number;
}

export interface IndexableEntity {
  readonly entityType: SearchEntityType;
  readonly entityId: string;
  readonly ownerId: string;
  readonly title: string;
  readonly content: string;
  readonly sourceUpdatedAt: Date;
}

/**
 * The search index (§3.3).
 *
 * Scope-first, like every other repository (§3.1) — and here it matters more
 * than anywhere else, because a ranking computed over rows the caller cannot
 * see has already leaked information even if those rows are filtered out
 * afterwards. Both branches apply the predicate INSIDE their own query.
 */
export abstract class SearchIndex {
  /** Full-text over the generated tsvector. Needs no embedding provider. */
  abstract keywordSearch(scope: WorkspaceScope, query: RetrievalQuery): Promise<RankedHit[]>;

  /**
   * Vector nearest-neighbour, above a minimum similarity.
   *
   * The floor is not optional. Without it this returns the top-N by distance
   * however distant they are, so a small corpus makes every row a result and
   * fusion presents the noise as confidently as the signal.
   */
  abstract semanticSearch(
    scope: WorkspaceScope,
    embedding: readonly number[],
    query: RetrievalQuery,
    minSimilarity: number,
  ): Promise<RankedHit[]>;

  /** Upsert on (entityType, entityId). Clears the embedding when text changes. */
  abstract upsert(entity: IndexableEntity): Promise<void>;

  abstract remove(entityType: SearchEntityType, entityId: string): Promise<void>;

  /** Rows still awaiting a vector, oldest first. Drives the embedding backfill. */
  abstract pendingEmbedding(limit: number): Promise<{ id: string; content: string }[]>;

  abstract attachEmbedding(id: string, embedding: readonly number[]): Promise<void>;

  abstract stats(): Promise<{ total: number; embedded: number }>;
}
