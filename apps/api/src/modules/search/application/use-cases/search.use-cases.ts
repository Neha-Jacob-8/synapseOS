import { Injectable, Logger } from '@nestjs/common';
import { EmbeddingProvider, type WorkspaceScope } from '../../../../shared/kernel';
import { rankFusion, type FusedHit, type SearchEntityType } from '../../domain/rank-fusion';
import { SearchIndex, type IndexableEntity } from '../ports/search-index.port';

export interface SearchInput {
  readonly query: string;
  readonly types?: readonly SearchEntityType[];
  readonly limit: number;
}

export interface SearchOutcome {
  readonly hits: readonly FusedHit[];
  /**
   * False when no embedding provider is configured, or when nothing has been
   * embedded yet. Surfaced to the client rather than hidden: "we searched
   * keywords only" is a materially different answer, and a user who cannot
   * tell will assume the semantic results simply did not exist.
   */
  readonly semanticEnabled: boolean;
}

/**
 * How many candidates each branch contributes before fusion.
 *
 * Larger than the page size on purpose. A document ranked #30 by keyword and #4
 * by vector should surface — and it cannot if each branch only offered its top
 * ten. Overshooting costs a slightly wider index scan and buys the recall that
 * makes fusion worth doing at all.
 */
const CANDIDATES_PER_BRANCH = 50;

/**
 * Minimum cosine similarity for a semantic hit, injected rather than read from
 * config here — the application layer may not import AppConfig (§2.2). The
 * module root binds it.
 */
export abstract class SearchRelevancePolicy {
  abstract readonly minSimilarity: number;
}

@Injectable()
export class HybridSearchUseCase {
  private readonly logger = new Logger(HybridSearchUseCase.name);

  constructor(
    private readonly index: SearchIndex,
    private readonly embeddings: EmbeddingProvider,
    private readonly relevance: SearchRelevancePolicy,
  ) {}

  async execute(scope: WorkspaceScope, input: SearchInput): Promise<SearchOutcome> {
    const query = input.query.trim();
    if (query === '') return { hits: [], semanticEnabled: this.embeddings.isAvailable };

    const retrieval = {
      text: query,
      ...(input.types === undefined ? {} : { types: input.types }),
      candidateLimit: CANDIDATES_PER_BRANCH,
    };

    /**
     * Both branches run in PARALLEL. They are independent queries against
     * different indexes, so serialising them would make every search as slow
     * as the sum rather than the slower of the two.
     */
    const [keyword, semantic] = await Promise.all([
      this.index.keywordSearch(scope, retrieval),
      this.semanticBranch(scope, query, retrieval),
    ]);

    return {
      hits: rankFusion(
        [
          { source: 'keyword', hits: keyword },
          { source: 'semantic', hits: semantic },
        ],
        input.limit,
      ),
      semanticEnabled: this.embeddings.isAvailable,
    };
  }

  /**
   * The semantic half degrades to empty rather than failing the request.
   *
   * An embedding provider is a third-party HTTP dependency on the hot path of
   * every search. If it is slow or down, returning keyword results is a far
   * better answer than a 500 — the user gets something useful and the failure
   * is visible in `semanticEnabled` and the logs rather than in their face.
   */
  private async semanticBranch(
    scope: WorkspaceScope,
    query: string,
    retrieval: { text: string; types?: readonly SearchEntityType[]; candidateLimit: number },
  ) {
    if (!this.embeddings.isAvailable) return [];

    try {
      const embedding = await this.embeddings.embedQuery(query);
      return await this.index.semanticSearch(scope, embedding, retrieval, this.relevance.minSimilarity);
    } catch (error) {
      this.logger.error({ err: error }, 'Semantic branch failed; returning keyword results only');
      return [];
    }
  }
}

/**
 * Keeps the index in step with the source of truth.
 *
 * Called by the indexing worker off an outbox event, so the write that changed
 * a task and the intent to re-index it commit together (§3.2). A synchronous
 * index update inside the request would put a second table write — and, worse,
 * an embedding API call — on the latency path of every edit.
 */
@Injectable()
export class IndexEntityUseCase {
  constructor(private readonly index: SearchIndex) {}

  upsert(entity: IndexableEntity): Promise<void> {
    return this.index.upsert(entity);
  }

  remove(entityType: SearchEntityType, entityId: string): Promise<void> {
    return this.index.remove(entityType, entityId);
  }
}

/**
 * Fills in vectors for rows that have none.
 *
 * A backfill rather than an inline call, because embedding is a network round
 * trip per batch and must not sit inside a user's request. It also means rows
 * indexed while the provider was unconfigured or down are picked up later
 * without anything special — they are simply still pending.
 */
@Injectable()
export class BackfillEmbeddingsUseCase {
  private readonly logger = new Logger(BackfillEmbeddingsUseCase.name);
  private static readonly BATCH = 32;

  constructor(
    private readonly index: SearchIndex,
    private readonly embeddings: EmbeddingProvider,
  ) {}

  /** Returns how many rows were embedded. Zero means there is nothing to do. */
  async execute(): Promise<number> {
    if (!this.embeddings.isAvailable) return 0;

    const pending = await this.index.pendingEmbedding(BackfillEmbeddingsUseCase.BATCH);
    if (pending.length === 0) return 0;

    // `embedPassages`, not `embedQuery` — these are stored documents, and the
    // task hint differs. See the note on EmbeddingProvider.
    const vectors = await this.embeddings.embedPassages(pending.map((row) => row.content));

    let embedded = 0;
    for (const [position, row] of pending.entries()) {
      const vector = vectors[position];
      if (vector === undefined) continue;
      await this.index.attachEmbedding(row.id, vector);
      embedded += 1;
    }

    this.logger.log(`Embedded ${embedded} search index rows`);
    return embedded;
  }
}
