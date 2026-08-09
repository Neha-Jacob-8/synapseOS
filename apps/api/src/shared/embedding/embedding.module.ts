import { Global, Injectable, Logger, Module } from '@nestjs/common';
import { EmbeddingProvider } from '../kernel';
import { AppConfig, ConfigModule } from '../config/config.module';

const ENDPOINT = 'https://api.jina.ai/v1/embeddings';

/**
 * Jina caps a request by both count and total tokens. 64 keeps each request
 * well inside those limits for realistic document chunks, and keeps a single
 * failure from costing a 1,000-item batch.
 */
const BATCH_SIZE = 64;

/**
 * Roughly 8k tokens at ~4 characters each. Anything longer is truncated
 * server-side anyway; doing it here makes the cost predictable and stops one
 * pathological input from failing a whole batch.
 */
const MAX_CHARACTERS = 32_000;

interface JinaResponse {
  data?: { index: number; embedding: number[] }[];
  detail?: string;
}

@Injectable()
export class JinaEmbeddingProvider extends EmbeddingProvider {
  private readonly logger = new Logger(JinaEmbeddingProvider.name);
  private readonly apiKey: string | undefined;
  private readonly model: string;
  readonly dimensions: number;

  constructor(config: AppConfig) {
    super();
    this.apiKey = config.get('JINA_API_KEY');
    this.model = config.get('JINA_EMBEDDING_MODEL');
    this.dimensions = config.get('JINA_EMBEDDING_DIMENSIONS');

    if (this.apiKey === undefined) {
      this.logger.warn(
        'JINA_API_KEY is not set; semantic search is disabled and hybrid search ' +
          'will return keyword results only',
      );
    }
  }

  get isAvailable(): boolean {
    return this.apiKey !== undefined;
  }

  /** Stored content. See the note on the port about why this is not one method. */
  async embedPassages(texts: readonly string[]): Promise<number[][]> {
    if (texts.length === 0) return [];

    const results: number[][] = [];
    for (let index = 0; index < texts.length; index += BATCH_SIZE) {
      results.push(...(await this.request(texts.slice(index, index + BATCH_SIZE), 'retrieval.passage')));
    }
    return results;
  }

  /** A search query. */
  async embedQuery(text: string): Promise<number[]> {
    const [embedding] = await this.request([text], 'retrieval.query');
    if (embedding === undefined) {
      throw new Error('Embedding provider returned no vector for the query');
    }
    return embedding;
  }

  private async request(
    texts: readonly string[],
    task: 'retrieval.passage' | 'retrieval.query',
  ): Promise<number[][]> {
    if (this.apiKey === undefined) {
      throw new Error('Embeddings are not configured');
    }

    const response = await fetch(ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: this.model,
        task,
        // Matryoshka truncation. Requested explicitly so the vectors always
        // match the pgvector column, even if the model's default changes.
        dimensions: this.dimensions,
        input: texts.map((text) => text.slice(0, MAX_CHARACTERS)),
      }),
    });

    if (!response.ok) {
      const body = await response.text();
      // The key must never reach a log line; only the status and the provider's
      // own message do.
      throw new Error(`Embedding request failed (${response.status}): ${body.slice(0, 300)}`);
    }

    const payload = (await response.json()) as JinaResponse;
    if (payload.data === undefined) {
      throw new Error(`Embedding response had no data: ${payload.detail ?? 'unknown error'}`);
    }

    /**
     * Sorted by index before mapping. The API does not promise response order
     * matches request order, and a silent mismatch would attach every
     * document's vector to the wrong document — search that returns confident
     * nonsense, with nothing failing.
     */
    const ordered = [...payload.data].sort((a, b) => a.index - b.index);

    if (ordered.length !== texts.length) {
      throw new Error(`Expected ${texts.length} embeddings, received ${ordered.length}`);
    }

    for (const item of ordered) {
      if (item.embedding.length !== this.dimensions) {
        // A width mismatch would fail at INSERT with an opaque pgvector error
        // much later; better to say so here.
        throw new Error(
          `Provider returned ${item.embedding.length}-dimension vectors, expected ${this.dimensions}`,
        );
      }
    }

    return ordered.map((item) => item.embedding);
  }
}

@Global()
@Module({
  imports: [ConfigModule],
  providers: [{ provide: EmbeddingProvider, useClass: JinaEmbeddingProvider }],
  exports: [EmbeddingProvider],
})
export class EmbeddingModule {}
