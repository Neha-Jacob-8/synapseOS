import { Injectable, Logger } from '@nestjs/common';
import Groq, { APIError } from 'groq-sdk';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AudioStorage } from '../../../shared/kernel';
import { AppConfig } from '../../../shared/config/config.module';
import type { TranscriptSegment } from '../domain/transcript';
import {
  Transcriber,
  TranscriptionFailed,
  type TranscriptionResult,
} from '../application/ports/meeting.ports';
import { AudioChunker } from './audio-chunker';

/**
 * Transcription through Groq-hosted Whisper.
 *
 * The recording is streamed from storage to a temp directory, normalised and
 * cut into chunks by ffmpeg, and each chunk is transcribed in turn. Chunks go
 * one at a time rather than in parallel: Groq meters audio-seconds per hour,
 * and firing every chunk of a long meeting at once is the fastest way to turn
 * one upload into a wall of 429s.
 *
 * No speaker labels — Groq's Whisper does not diarize. Segments carry
 * `speaker: null`, and a provider that can fill it slots in behind the same
 * port.
 */
@Injectable()
export class GroqTranscriber extends Transcriber {
  private readonly logger = new Logger(GroqTranscriber.name);
  private readonly client: Groq | null;
  private readonly model: string;

  constructor(
    config: AppConfig,
    private readonly storage: AudioStorage,
    private readonly chunker: AudioChunker,
  ) {
    super();
    const apiKey = config.get('GROQ_API_KEY');
    this.model = config.get('GROQ_TRANSCRIPTION_MODEL');
    this.client = apiKey === undefined ? null : new Groq({ apiKey });
    if (this.client === null) {
      this.logger.warn('GROQ_API_KEY is not set; meeting transcription is disabled');
    }
  }

  get isAvailable(): boolean {
    return this.client !== null;
  }

  async transcribe(input: {
    storageKey: string;
    languageHint: string | null;
  }): Promise<TranscriptionResult> {
    const client = this.client;
    if (client === null) throw new TranscriptionFailed('Transcription is not configured', false);

    const workDir = await mkdtemp(path.join(tmpdir(), 'synapseos-meeting-'));
    try {
      const source = path.join(workDir, 'source');
      const chunkDir = path.join(workDir, 'chunks');
      await mkdir(chunkDir);

      await this.storage.downloadToFile(input.storageKey, source);
      const chunks = await this.chunker.split(source, chunkDir);

      const transcribed: ChunkTranscript[] = [];
      for (const chunk of chunks) {
        transcribed.push({
          offsetMs: chunk.offsetMs,
          response: await this.transcribeChunk(client, chunk.path, input.languageHint),
        });
      }
      return mergeChunkTranscripts(transcribed);
    } finally {
      // Recordings are the most sensitive content in the system; they do not
      // get to linger in /tmp, whatever happened above.
      await rm(workDir, { recursive: true, force: true });
    }
  }

  private async transcribeChunk(
    client: Groq,
    file: string,
    languageHint: string | null,
  ): Promise<unknown> {
    try {
      return await client.audio.transcriptions.create({
        file: createReadStream(file),
        model: this.model,
        // verbose_json is what carries segment timestamps; the SDK's return
        // type only declares `text`, so the result is parsed, not trusted.
        response_format: 'verbose_json',
        timestamp_granularities: ['segment'],
        temperature: 0,
        ...(languageHint === null ? {} : { language: languageHint }),
      });
    } catch (error) {
      throw toTranscriptionFailure(error);
    }
  }
}

/**
 * Which provider errors are worth retrying.
 *
 * The SDK already retries 429s and 5xxs a couple of times internally, so an
 * error that reaches here has outlasted that. Rate limits and server errors
 * still get the queue's slower backoff; a rejected key or a request the API
 * refuses outright will be refused again.
 */
const toTranscriptionFailure = (error: unknown): Error => {
  if (!(error instanceof APIError)) return error instanceof Error ? error : new Error(String(error));

  if (error.status === 401 || error.status === 403) {
    return new TranscriptionFailed('The transcription service rejected the API key', false);
  }
  if (error.status === 400 || error.status === 413 || error.status === 422) {
    return new TranscriptionFailed('The transcription service could not process this recording', false);
  }
  if (error.status === 429) {
    return new TranscriptionFailed('Transcription is rate limited right now', true);
  }
  return new TranscriptionFailed('The transcription service is unavailable', true);
};

export interface ChunkTranscript {
  readonly offsetMs: number;
  /** A `verbose_json` response body, unvalidated. */
  readonly response: unknown;
}

interface VerboseSegment {
  start?: unknown;
  end?: unknown;
  text?: unknown;
}

const isNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

/**
 * Stitch per-chunk responses back into one transcript.
 *
 * Each chunk's timestamps start at zero, so its offset in the recording is
 * added back. A chunk that came back without segments but with text — which a
 * provider is entitled to do — becomes one segment spanning the chunk, rather
 * than silently vanishing from the transcript.
 */
export const mergeChunkTranscripts = (chunks: readonly ChunkTranscript[]): TranscriptionResult => {
  const segments: TranscriptSegment[] = [];
  let detectedLanguage: string | null = null;
  let durationMs = 0;

  for (const chunk of chunks) {
    const body = (chunk.response ?? {}) as {
      language?: unknown;
      duration?: unknown;
      text?: unknown;
      segments?: unknown;
    };

    if (detectedLanguage === null && typeof body.language === 'string' && body.language !== '') {
      detectedLanguage = body.language;
    }

    const chunkSegments = Array.isArray(body.segments)
      ? (body.segments as unknown[]).filter(
          (segment): segment is VerboseSegment => typeof segment === 'object' && segment !== null,
        )
      : [];
    let chunkEndMs = isNumber(body.duration) ? body.duration * 1000 : 0;

    for (const segment of chunkSegments) {
      if (!isNumber(segment.start) || !isNumber(segment.end) || typeof segment.text !== 'string') {
        continue;
      }
      segments.push({
        startMs: chunk.offsetMs + segment.start * 1000,
        endMs: chunk.offsetMs + segment.end * 1000,
        speaker: null,
        text: segment.text,
      });
      chunkEndMs = Math.max(chunkEndMs, segment.end * 1000);
    }

    if (chunkSegments.length === 0 && typeof body.text === 'string' && body.text.trim() !== '') {
      segments.push({
        startMs: chunk.offsetMs,
        endMs: chunk.offsetMs + chunkEndMs,
        speaker: null,
        text: body.text,
      });
    }

    durationMs = Math.max(durationMs, chunk.offsetMs + chunkEndMs);
  }

  return { detectedLanguage, durationMs: Math.round(durationMs), segments };
};
