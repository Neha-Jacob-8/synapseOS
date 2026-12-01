import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TranscriptionFailed } from '../application/ports/meeting.ports';
import { AudioChunker } from './audio-chunker';
import { mergeChunkTranscripts } from './groq-transcriber';

describe('mergeChunkTranscripts', () => {
  it('shifts each chunk by its offset and keeps the first detected language', () => {
    const result = mergeChunkTranscripts([
      {
        offsetMs: 0,
        response: {
          language: 'English',
          duration: 600,
          segments: [
            { start: 0, end: 4.5, text: ' Welcome everyone.' },
            { start: 4.5, end: 9.25, text: ' First item.' },
          ],
        },
      },
      {
        offsetMs: 600_000,
        response: {
          language: 'Spanish',
          duration: 30.5,
          segments: [{ start: 1, end: 3, text: ' Thanks, bye.' }],
        },
      },
    ]);

    expect(result.detectedLanguage).toBe('English');
    expect(result.durationMs).toBe(630_500);
    expect(result.segments).toEqual([
      { startMs: 0, endMs: 4_500, speaker: null, text: ' Welcome everyone.' },
      { startMs: 4_500, endMs: 9_250, speaker: null, text: ' First item.' },
      { startMs: 601_000, endMs: 603_000, speaker: null, text: ' Thanks, bye.' },
    ]);
  });

  it('keeps the text of a chunk that came back without segments', () => {
    const result = mergeChunkTranscripts([
      { offsetMs: 600_000, response: { duration: 12, text: 'Just text.' } },
    ]);
    expect(result.segments).toEqual([
      { startMs: 600_000, endMs: 612_000, speaker: null, text: 'Just text.' },
    ]);
  });

  it('ignores malformed segments rather than trusting the response shape', () => {
    const result = mergeChunkTranscripts([
      {
        offsetMs: 0,
        response: {
          segments: [{ start: 'zero', end: 1, text: 'bad' }, { start: 1, end: 2, text: 'good' }, null],
        },
      },
    ]);
    expect(result.segments.map((segment) => segment.text)).toEqual(['good']);
  });
});

/**
 * Runs the real ffmpeg. Skipped locally when it is not installed so `pnpm test`
 * still works on a fresh machine — but never skipped in CI, which installs it,
 * so these cannot quietly stop running.
 */
const ffmpegInstalled = spawnSync('ffmpeg', ['-version']).status === 0;

describe.skipIf(!ffmpegInstalled && process.env['CI'] === undefined)('AudioChunker', () => {
  let workDir: string;
  const chunker = new AudioChunker('ffmpeg');

  beforeEach(async () => {
    workDir = await mkdtemp(path.join(tmpdir(), 'chunker-spec-'));
  });

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  const tone = (seconds: number, extraArgs: string[] = []): string => {
    const file = path.join(workDir, `tone-${seconds}.mp4`);
    const result = spawnSync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`,
      ...extraArgs,
      '-c:a', 'aac', file,
    ]);
    expect(result.status, result.stderr.toString()).toBe(0);
    return file;
  };

  it('cuts a recording into fixed-length chunks with matching offsets', async () => {
    const chunks = await chunker.split(tone(25), workDir, 10);

    expect(chunks.map((chunk) => chunk.offsetMs)).toEqual([0, 10_000, 20_000]);
    for (const chunk of chunks) {
      // 16 kHz mono FLAC, whatever the source was.
      const probe = spawnSync('ffmpeg', ['-hide_banner', '-i', chunk.path]).stderr.toString();
      expect(probe).toMatch(/flac, 16000 Hz, mono/);
    }
  });

  it('rejects a file that is not audio, permanently', async () => {
    const notAudio = path.join(workDir, 'renamed.mp3');
    await writeFile(notAudio, '%PDF-1.7 this is a document, not a recording');

    const failure = await chunker.split(notAudio, workDir).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(TranscriptionFailed);
    expect((failure as TranscriptionFailed).retryable).toBe(false);
    expect((failure as Error).message).toMatch(/could not be read/);
  });

  it('reports a missing ffmpeg as a configuration problem, not a bad file', async () => {
    const missing = new AudioChunker(path.join(workDir, 'no-such-ffmpeg'));
    const failure = await missing.split(tone(1), workDir).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(TranscriptionFailed);
    expect((failure as Error).message).toMatch(/ffmpeg is not installed/);
  });
});
