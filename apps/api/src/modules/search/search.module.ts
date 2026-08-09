import { Module } from '@nestjs/common';
import { SearchIndex } from './application/ports/search-index.port';
import {
  BackfillEmbeddingsUseCase,
  HybridSearchUseCase,
  IndexEntityUseCase,
} from './application/use-cases/search.use-cases';
import { PrismaSearchIndex } from './infrastructure/prisma-search-index';
import { SearchIndexingWorker } from './infrastructure/search-indexing.worker';
import { SearchController } from './interface/http/search.controller';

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
