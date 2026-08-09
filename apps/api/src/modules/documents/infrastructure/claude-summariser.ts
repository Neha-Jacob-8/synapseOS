import { Injectable, Logger } from '@nestjs/common';
import Anthropic from '@anthropic-ai/sdk';
import { AppConfig } from '../../../shared/config/config.module';
import {
  DocumentSummariser,
  type DocumentSummary,
} from '../application/ports/document.ports';

/**
 * Roughly 4 characters per token, so ~120k characters is ~30k tokens of input.
 * Well inside the context window, and far more than a summary needs: the value
 * of page 200 of a contract to a three-sentence overview is close to zero, and
 * sending it costs real money on every upload.
 *
 * Truncation is reported in the prompt rather than hidden, so the model does
 * not confidently summarise a document it only partly saw.
 */
const MAX_INPUT_CHARACTERS = 120_000;

@Injectable()
export class ClaudeDocumentSummariser extends DocumentSummariser {
  private readonly logger = new Logger(ClaudeDocumentSummariser.name);
  private readonly client: Anthropic | null;

  constructor(config: AppConfig) {
    super();
    const apiKey = config.get('ANTHROPIC_API_KEY');
    /**
     * Absent key is a supported state, not a boot failure. Everything else —
     * upload, storage, extraction, search — works without it, and refusing to
     * start would make an optional capability a hard dependency of the whole
     * platform. The env schema still requires it in production.
     */
    this.client = apiKey === undefined ? null : new Anthropic({ apiKey });
    if (this.client === null) {
      this.logger.warn('ANTHROPIC_API_KEY is not set; document summarisation is disabled');
    }
  }

  get isAvailable(): boolean {
    return this.client !== null;
  }

  async summarise(input: { filename: string; text: string }): Promise<DocumentSummary> {
    if (this.client === null) {
      throw new Error('Summarisation is not configured');
    }

    const truncated = input.text.length > MAX_INPUT_CHARACTERS;
    const text = truncated ? input.text.slice(0, MAX_INPUT_CHARACTERS) : input.text;

    const response = await this.client.messages.create({
      model: 'claude-opus-5',
      max_tokens: 2_000,
      system:
        'You summarise internal workplace documents. Be factual and concise. ' +
        'Never invent details that are not in the text. If the document is ' +
        'unclear or fragmentary, say so rather than guessing.',
      messages: [
        {
          role: 'user',
          content:
            `Summarise this document titled "${input.filename}".` +
            (truncated ? '\n\nNOTE: only the first part of the document is included below.' : '') +
            '\n\nReturn JSON exactly matching:\n' +
            '{"summary": "2-4 sentence overview", "keyPoints": ["point", "..."]}\n' +
            'Between 3 and 7 key points. Return only the JSON object.\n\n' +
            `---\n${text}`,
        },
      ],
    });

    const block = response.content[0];
    if (block === undefined || block.type !== 'text') {
      throw new Error('Summariser returned no text');
    }

    return parseSummary(block.text);
  }
}

/**
 * Models wrap JSON in prose or fences often enough that parsing the raw body is
 * a coin flip. Extracting the outermost braces first is unglamorous and works.
 *
 * A malformed response THROWS rather than degrading to a blank summary: the
 * stage then retries, and if it keeps failing the document is marked
 * FAILED_SUMMARY, which is visible. A silent empty summary is not.
 */
const parseSummary = (raw: string): DocumentSummary => {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end <= start) {
    throw new Error('Summariser did not return JSON');
  }

  const parsed = JSON.parse(raw.slice(start, end + 1)) as {
    summary?: unknown;
    keyPoints?: unknown;
  };

  if (typeof parsed.summary !== 'string' || parsed.summary.trim() === '') {
    throw new Error('Summariser returned no summary');
  }

  const keyPoints = Array.isArray(parsed.keyPoints)
    ? parsed.keyPoints.filter((point): point is string => typeof point === 'string')
    : [];

  return { summary: parsed.summary.trim(), keyPoints };
};
