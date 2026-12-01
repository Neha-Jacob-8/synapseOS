import { ValidationError, err, ok, type Result } from '../../../shared/kernel';

/**
 * Recording formats the upload endpoint accepts.
 *
 * The declared type only shapes the presigned URL. What the file really is gets
 * decided by ffmpeg during transcription: anything it cannot decode as audio
 * fails the meeting with a reason the uploader can act on. That makes ffmpeg
 * the sniffer here, the way magic bytes are for documents — and a stricter one,
 * because it has to actually decode the stream rather than match a header.
 *
 * Video containers are accepted because that is what meeting tools export
 * (Zoom, Meet and Teams recordings are MP4). Only the audio track is used.
 * Both `audio/mp4` and `audio/x-m4a` are listed because browsers disagree on
 * which one an `.m4a` file is.
 */
export const SUPPORTED_AUDIO_MIME_TYPES = [
  'audio/mpeg',
  'audio/mp4',
  'audio/x-m4a',
  'audio/wav',
  'audio/x-wav',
  'audio/webm',
  'audio/ogg',
  'audio/flac',
  'video/mp4',
  'video/webm',
] as const;

export type SupportedAudioMimeType = (typeof SUPPORTED_AUDIO_MIME_TYPES)[number];

/**
 * 500 MB — about an hour of 720p video, or many hours of compressed audio.
 *
 * Unlike documents this is NOT the worker's memory ceiling: recordings are
 * streamed to disk and transcoded from there, never held in memory whole. The
 * cap exists to bound disk use and upload time.
 */
export const MAX_AUDIO_BYTES = 500 * 1024 * 1024;

export const validateAudioSize = (sizeBytes: number): Result<number, ValidationError> => {
  if (sizeBytes <= 0) {
    return err(new ValidationError('Recording is empty', 'meetings.empty_file'));
  }
  if (sizeBytes > MAX_AUDIO_BYTES) {
    return err(
      new ValidationError(
        `Recording exceeds the ${Math.floor(MAX_AUDIO_BYTES / 1024 / 1024)} MB limit`,
        'meetings.too_large',
      ),
    );
  }
  return ok(sizeBytes);
};
