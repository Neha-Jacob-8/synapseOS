import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { type WorkspaceScope } from '../../../../shared/kernel';
import { RequiresWorkspaceScope, Scope } from '../../../../shared/auth';
import { HybridSearchUseCase } from '../../application/use-cases/search.use-cases';
import { SearchQueryDto, SearchResponse } from './dto/search.dto';

/**
 * Unified search (§3.3).
 *
 * Keyword and semantic retrieval run in parallel and are combined with
 * Reciprocal Rank Fusion. Both branches apply the workspace scope INSIDE their
 * own query — filtering the fused list afterwards would mean the ranking was
 * computed over rows the caller is not allowed to see, and "it was removed at
 * the end" is not the same as "it never influenced the result".
 */
@ApiTags('search')
@ApiBearerAuth('access-token')
@RequiresWorkspaceScope()
@Controller({ path: 'search', version: '1' })
export class SearchController {
  constructor(private readonly search: HybridSearchUseCase) {}

  @Get()
  @ApiOperation({
    summary: 'Search tasks and documents',
    description:
      'Searches everything by default; pass `type` to narrow to one kind. Combines ' +
      'full-text and vector retrieval — so "how do I migrate the database" finds a ' +
      'document titled "Migration runbook" that shares no exact wording with the query.',
  })
  @ApiResponse({ status: 200, type: SearchResponse })
  async query(
    @Scope() scope: WorkspaceScope,
    @Query() query: SearchQueryDto,
  ): Promise<SearchResponse> {
    const outcome = await this.search.execute(scope, {
      query: query.q,
      ...(query.type === undefined ? {} : { types: query.type }),
      limit: query.limit ?? 20,
    });

    return {
      hits: outcome.hits.map((hit) => ({
        entityType: hit.entityType,
        entityId: hit.entityId,
        title: hit.title,
        snippet: hit.snippet,
        matchedBy: [...hit.matchedBy],
        score: hit.fusedScore,
      })),
      semanticEnabled: outcome.semanticEnabled,
    };
  }
}
