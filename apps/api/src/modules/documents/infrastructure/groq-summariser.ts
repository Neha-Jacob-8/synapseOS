import { Injectable, Logger } from '@nestjs/common';
import Groq from 'groq-sdk';
import { AppConfig } from '../../../shared/config/config.module';
import { DocumentSummariser, type DocumentSummary } from '../application/ports/document.ports';

/**
 * Roughly 4 characters per token, so ~120k characters is ~30k tokens of input.
 * Far more than a summary needs — the value of page 200 of a contract to a
 * three-sentence overview is near zero — and open models served by Groq
 * generally have tighter context windows than Claude, so this ceiling matters
 * more here than it did.
 *
 * Truncation is declared in the prompt rather than hidden, so the model does
 * not confidently summarise a document it only partly saw.
 */
const MAX_INPUT_CHARACTERS = 120_000;

@Injectable()
export class GroqDocumentSummariser extends DocumentSummariser {
  private readonly logger = new Logger(GroqDocumentSummariser.name);
  private readonly client: Groq | null;
  private readonly model: string;

  constructor(private readonly config: AppConfig) {
    super();
    const apiKey = config.get('GROQ_API_KEY');
    this.model = config.get('GROQ_MODEL');

    /**
     * An absent key is a supported state, not a boot failure. Upload, storage,
     * extraction and search all work without it; refusing to start would make
     * an optional capability a hard dependency of the whole platform. The env
     * schema still requires it in production.
     */
    this.client = apiKey === undefined ? null : new Groq({ apiKey });
    if (this.client === null) {
      this.logger.warn('GROQ_API_KEY is not set; document summarisation is disabled');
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

    const response = await this.client.chat.completions.create({
      model: this.model,
      temperature: 0.2,
      max_tokens: 2_000,
      /**
       * JSON mode. Groq's OpenAI-compatible API guarantees syntactically valid
       * JSON but NOT that it matches our shape, so `parseSummary` still
       * validates rather than trusting the response.
       */
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content:
            'You summarise internal workplace documents. Be factual and concise. ' +
            'Never invent details that are not in the text. If the document is unclear ' +
            'or fragmentary, say so rather than guessing. Reply with JSON only.',
        },
        {
          role: 'user',
          content:
            `Summarise this document titled "${input.filename}".` +
            (truncated ? '\n\nNOTE: only the first part of the document is included below.' : '') +
            '\n\nReturn JSON exactly matching:\n' +
            '{"summary": "2-4 sentence overview", "keyPoints": ["point", "..."]}\n' +
            'Between 3 and 7 key points.\n\n' +
            `---\n${text}`,
        },
      ],
    });

    const content = response.choices[0]?.message.content;
    if (content === null || content === undefined || content.trim() === '') {
      throw new Error('Summariser returned no content');
    }

    return parseSummary(content);
  }
}

/**
 * Validated, not trusted.
 *
 * JSON mode guarantees the response parses; it does not guarantee the keys are
 * the ones asked for. A malformed response THROWS rather than degrading to a
 * blank summary: the stage then retries, and a persistent failure marks the
 * document FAILED_SUMMARY, which is visible. A silent empty summary is not.
 */
const parseSummary = (raw: string): DocumentSummary => {
  // Some models still wrap JSON in prose or fences despite json_object mode.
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
