import { Injectable } from '@nestjs/common';
import { type WorkspaceScope } from '../../../shared/kernel';
import { PrismaService } from '../../../shared/persistence/prisma.service';
import type { RankedHit, SearchEntityType } from '../domain/rank-fusion';
import {
  SearchIndex,
  type IndexableEntity,
  type RetrievalQuery,
} from '../application/ports/search-index.port';

interface RawHit {
  entity_type: SearchEntityType;
  entity_id: string;
  title: string;
  snippet: string;
  score: number;
}

const toHit = (row: RawHit): RankedHit => ({
  entityType: row.entity_type,
  entityId: row.entity_id,
  title: row.title,
  snippet: row.snippet,
  score: Number(row.score),
});

/**
 * pgvector has no Prisma type, so vectors cross the boundary as a literal and
 * are cast. Built from `Number` values only — every element is validated
 * numeric before it reaches here, so this cannot carry an injection payload.
 */
const toVectorLiteral = (embedding: readonly number[]): string =>
  `[${embedding.map((value) => Number(value)).join(',')}]`;

@Injectable()
export class PrismaSearchIndex extends SearchIndex {
  constructor(private readonly prisma: PrismaService) {
    super();
  }

  /**
   * Keyword retrieval.
   *
   * `websearch_to_tsquery` rather than `plainto_tsquery`: it understands quoted
   * phrases, OR and leading `-` for exclusion — the syntax people already use
   * without being told — and, unlike `to_tsquery`, it cannot throw on
   * malformed input. A search box that 500s on a stray quote is not a search box.
   */
  async keywordSearch(scope: WorkspaceScope, query: RetrievalQuery): Promise<RankedHit[]> {
    const types = query.types === undefined ? null : [...query.types];

    const rows = await this.prisma.$queryRaw<RawHit[]>`
      WITH q AS (SELECT websearch_to_tsquery('english', ${query.text}) AS tsq)
      SELECT
        entity_type,
        entity_id,
        title,
        -- Excerpt around the match, with the matched terms marked. The
        -- alternative is showing the first 200 characters, which for a long
        -- document is almost never where the match is.
        ts_headline(
          'english', content, q.tsq,
          'StartSel=<mark>, StopSel=</mark>, MaxWords=35, MinWords=15, MaxFragments=2'
        ) AS snippet,
        ts_rank_cd(tsv, q.tsq) AS score
      FROM search_index_entries, q
      WHERE owner_id = ${scope.subjectUserId}::uuid
        AND tsv @@ q.tsq
        AND (${types}::text[] IS NULL OR entity_type::text = ANY(${types}::text[]))
      ORDER BY score DESC
      LIMIT ${query.candidateLimit}
    `;

    return rows.map(toHit);
  }

  /**
   * Semantic retrieval.
   *
   * `<=>` is cosine DISTANCE, so smaller is closer and the ORDER BY ascends —
   * which is also what lets the HNSW index serve the query. Wrapping it in
   * `1 - distance` inside the ORDER BY would make the index unusable and turn
   * this into a sequential scan over every row.
   */
  async semanticSearch(
    scope: WorkspaceScope,
    embedding: readonly number[],
    query: RetrievalQuery,
    minSimilarity: number,
  ): Promise<RankedHit[]> {
    const types = query.types === undefined ? null : [...query.types];
    const vector = toVectorLiteral(embedding);
    /**
     * Expressed as a DISTANCE bound rather than `1 - distance > threshold`,
     * so the predicate is on the same operator the HNSW index is built for.
     */
    const maxDistance = 1 - minSimilarity;

    const rows = await this.prisma.$queryRaw<RawHit[]>`
      SELECT
        entity_type,
        entity_id,
        title,
        -- No matched terms to highlight: the vector branch has no notion of
        -- which words matched. Fusion prefers the keyword snippet when both
        -- branches find the same row.
        left(content, 240) AS snippet,
        1 - (embedding <=> ${vector}::vector) AS score
      FROM search_index_entries
      WHERE owner_id = ${scope.subjectUserId}::uuid
        AND embedding IS NOT NULL
        AND embedding <=> ${vector}::vector <= ${maxDistance}
        AND (${types}::text[] IS NULL OR entity_type::text = ANY(${types}::text[]))
      ORDER BY embedding <=> ${vector}::vector
      LIMIT ${query.candidateLimit}
    `;

    return rows.map(toHit);
  }

  /**
   * Upsert, clearing the embedding whenever the text changes.
   *
   * A stale vector is worse than a missing one: the row keeps matching queries
   * about content it no longer contains, and nothing looks broken. Nulling it
   * puts the row back in the backfill queue, so semantic search briefly loses
   * it and then regains it correctly.
   */
  async upsert(entity: IndexableEntity): Promise<void> {
    await this.prisma.$executeRaw`
      INSERT INTO search_index_entries
        (id, owner_id, entity_type, entity_id, title, content, source_updated_at, indexed_at)
      VALUES (
        gen_random_uuid(),
        ${entity.ownerId}::uuid,
        ${entity.entityType}::search_entity_type,
        ${entity.entityId}::uuid,
        ${entity.title},
        ${entity.content},
        ${entity.sourceUpdatedAt},
        now()
      )
      ON CONFLICT (entity_type, entity_id) DO UPDATE SET
        owner_id = EXCLUDED.owner_id,
        title = EXCLUDED.title,
        content = EXCLUDED.content,
        source_updated_at = EXCLUDED.source_updated_at,
        indexed_at = now(),
        embedding = CASE
          WHEN search_index_entries.content IS DISTINCT FROM EXCLUDED.content
            THEN NULL
          ELSE search_index_entries.embedding
        END,
        embedded_at = CASE
          WHEN search_index_entries.content IS DISTINCT FROM EXCLUDED.content
            THEN NULL
          ELSE search_index_entries.embedded_at
        END
    `;
  }

  async remove(entityType: SearchEntityType, entityId: string): Promise<void> {
    await this.prisma.$executeRaw`
      DELETE FROM search_index_entries
      WHERE entity_type = ${entityType}::search_entity_type
        AND entity_id = ${entityId}::uuid
    `;
  }

  async pendingEmbedding(limit: number): Promise<{ id: string; content: string }[]> {
    // Served by the partial index on (indexed_at) WHERE embedding IS NULL.
    return this.prisma.$queryRaw<{ id: string; content: string }[]>`
      SELECT id, content
      FROM search_index_entries
      WHERE embedding IS NULL
      ORDER BY indexed_at ASC
      LIMIT ${limit}
    `;
  }

  async attachEmbedding(id: string, embedding: readonly number[]): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE search_index_entries
      SET embedding = ${toVectorLiteral(embedding)}::vector, embedded_at = now()
      WHERE id = ${id}::uuid
    `;
  }

  async stats(): Promise<{ total: number; embedded: number }> {
    const [row] = await this.prisma.$queryRaw<{ total: bigint; embedded: bigint }[]>`
      SELECT count(*) AS total, count(embedding) AS embedded FROM search_index_entries
    `;
    return { total: Number(row?.total ?? 0), embedded: Number(row?.embedded ?? 0) };
  }
}
