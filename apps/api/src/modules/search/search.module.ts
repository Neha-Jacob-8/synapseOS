import { Module } from '@nestjs/common';
import { AppConfig } from '../../shared/config/config.module';
import { SearchIndex } from './application/ports/search-index.port';
import {
  BackfillEmbeddingsUseCase,
  HybridSearchUseCase,
  IndexEntityUseCase,
  SearchRelevancePolicy,
} from './application/use-cases/search.use-cases';
import { PrismaSearchIndex } from './infrastructure/prisma-search-index';
import { SearchIndexingWorker } from './infrastructure/search-indexing.worker';
import { SearchController } from './interface/http/search.controller';

/** Published contract (§2.3): the assistant's SearchAgent queries through this. */
export { HybridSearchUseCase, type SearchOutcome } from './application/use-cases/search.use-cases';
export { SEARCH_ENTITY_TYPES, type FusedHit, type SearchEntityType } from './domain/rank-fusion';

/**
 * Hybrid search (Phase 5).
 *
 * Owns `search_index_entries` outright. Tasks and documents do not know this
 * module exists — they record domain events, the outbox relay routes them here,
 * and the worker projects the current source row into the index.
 */
@Module({
  controllers: [SearchController],
  providers: [
    { provide: SearchIndex, useClass: PrismaSearchIndex },
    {
      provide: SearchRelevancePolicy,
      useFactory: (config: AppConfig): SearchRelevancePolicy => ({
        minSimilarity: config.get('SEARCH_MIN_SIMILARITY'),
      }),
      inject: [AppConfig],
    },
    HybridSearchUseCase,
    IndexEntityUseCase,
    BackfillEmbeddingsUseCase,
    SearchIndexingWorker,
  ],
  // Phase 7's SearchAgent calls this use case — through the module root, never
  // by reaching into the repository.
  exports: [HybridSearchUseCase],
})
export class SearchModule {}
