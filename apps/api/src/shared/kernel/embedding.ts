/**
 * Embedding port (Phase 5).
 *
 * In the kernel because the search module's `application/` layer depends on it,
 * and `application/` may not import shared infrastructure — the same reason
 * `FileStorage` and `AuditTrail` live here. The HTTP adapter lives in
 * `shared/embedding`.
 */

/**
 * Documents and queries are embedded DIFFERENTLY, and conflating them is the
 * single easiest way to build semantic search that quietly underperforms.
 *
 * Retrieval is asymmetric: a stored passage is long, declarative and
 * self-contained; a query is short and interrogative. Models trained for
 * retrieval expose this as a task hint, and using the same hint for both —
 * or none at all — costs real accuracy on exactly the short queries people
 * actually type.
 *
 * Making it two methods rather than an optional argument means a caller cannot
 * forget. There is no default.
 */
export abstract class EmbeddingProvider {
  /**
   * False when no API key is configured. Search must still WORK in that state
   * — the keyword branch needs no key — so callers check this rather than
   * catching an exception per query.
   */
  abstract get isAvailable(): boolean;

  /**
   * Vector width. Read by the search module rather than hardcoded, so a
   * mismatch between the provider and the pgvector column is detectable at
   * boot instead of on the first query.
   */
  abstract get dimensions(): number;

  /**
   * Embed stored content for indexing. Batched, because the per-request
   * overhead dominates when indexing thousands of rows one at a time.
   */
  abstract embedPassages(texts: readonly string[]): Promise<number[][]>;

  /** Embed a search query. */
  abstract embedQuery(text: string): Promise<number[]>;
}
