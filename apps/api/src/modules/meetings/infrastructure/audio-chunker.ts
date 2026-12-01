import { spawn } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { TranscriptionFailed } from '../application/ports/meeting.ports';

export interface AudioChunk {
  readonly path: string;
  /** Where this chunk starts in the original recording. */
  readonly offsetMs: number;
}

/**
 * Ten minutes per chunk.
 *
 * As 16 kHz mono FLAC that is roughly 10 MB — comfortably under the 25 MB
 * per-request limit of Groq's free tier, with room for noisy audio that
 * compresses badly. Shorter chunks mean more requests and more cut points.
 */
export const CHUNK_SECONDS = 600;

/** Four hours. Beyond that the job ties up the queue and the API quota. */
export const MAX_RECORDING_SECONDS = 4 * 60 * 60;

/**
 * Normalises a recording and cuts it into transcribable chunks.
 *
 * Everything is transcoded to 16 kHz mono FLAC first, whatever came in. That
 * is the rate Whisper resamples to internally anyway, so nothing is lost; it
 * shrinks a typical upload several-fold before it crosses the network; and it
 * makes chunk sizes predictable regardless of the source codec.
 *
 * It is also the type check. Video containers are accepted at upload and only
 * the first audio track is mapped, so a file with no decodable audio — a
 * renamed PDF, a silent screen recording — fails here, with a reason the
 * uploader can act on.
 *
 * Chunks are cut at fixed times, so a word that straddles a boundary may be
 * split or dropped. At ten-minute chunks that is a handful of words an hour,
 * which is a fair price for not needing silence detection.
 */
export class AudioChunker {
  constructor(private readonly ffmpegPath: string) {}

  async split(
    inputPath: string,
    outputDir: string,
    chunkSeconds: number = CHUNK_SECONDS,
  ): Promise<AudioChunk[]> {
    await this.run([
      '-hide_banner',
      '-nostdin',
      '-loglevel',
      'error',
      '-i',
      inputPath,
      // One second past the limit, so "longer than the limit" is detectable
      // from the chunk count without decoding the rest of a nine-hour file.
      '-t',
      String(MAX_RECORDING_SECONDS + 1),
      '-map',
      '0:a:0',
      '-vn',
      '-ac',
      '1',
      '-ar',
      '16000',
      '-c:a',
      'flac',
      '-f',
      'segment',
      '-segment_time',
      String(chunkSeconds),
      '-reset_timestamps',
      '1',
      path.join(outputDir, 'chunk-%04d.flac'),
    ]);

    const files = (await readdir(outputDir)).filter((name) => /^chunk-\d{4}\.flac$/.test(name)).sort();

    if (files.length === 0) {
      throw new TranscriptionFailed('This recording contains no audio that could be read', false);
    }
    // Decoding stopped at limit + 1s, so a recording over the limit always
    // produces one chunk more than the limit can fill.
    if (files.length > Math.ceil(MAX_RECORDING_SECONDS / chunkSeconds)) {
      throw new TranscriptionFailed(
        `Recordings longer than ${MAX_RECORDING_SECONDS / 3600} hours are not supported`,
        false,
      );
    }

    return files.map((name, index) => ({
      path: path.join(outputDir, name),
      offsetMs: index * chunkSeconds * 1000,
    }));
  }

  /** Arguments as an array, never a shell string: the paths are ours, but still. */
  private run(args: readonly string[]): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', (chunk: Buffer) => {
        // Keep the tail; ffmpeg's last lines are the ones that explain it.
        stderr = (stderr + chunk.toString('utf8')).slice(-4_000);
      });

      child.on('error', (error: NodeJS.ErrnoException) => {
        reject(
          error.code === 'ENOENT'
            ? new TranscriptionFailed(
                'Audio processing is unavailable: ffmpeg is not installed on the server',
                false,
              )
            : error,
        );
      });

      child.on('close', (code) => {
        if (code === 0) return resolve();
        reject(
          new AudioDecodeError(
            'This file could not be read as an audio or video recording',
            stderr.trim(),
          ),
        );
      });
    });
  }
}

/**
 * ffmpeg refused the input. Not retryable — the file will not decode any
 * better next time. Carries ffmpeg's own output for the logs, which is not
 * shown to the uploader.
 */
export class AudioDecodeError extends TranscriptionFailed {
  constructor(
    message: string,
    readonly detail: string,
  ) {
    super(message, false);
    this.name = 'AudioDecodeError';
  }
}
