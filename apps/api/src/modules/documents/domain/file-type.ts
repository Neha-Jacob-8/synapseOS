import { ValidationError, err, ok, type Result } from '../../../shared/kernel';

/**
 * What the platform accepts, and how it decides.
 *
 * The type is determined by SNIFFING THE BYTES, never from the file extension
 * and never from the browser-supplied `Content-Type`. Both are attacker
 * controlled: renaming `payload.html` to `report.pdf`, or declaring
 * `text/plain` while uploading anything at all, costs nothing. Extension trust
 * is how a file that renders as HTML ends up served from your storage origin.
 *
 * Deliberately a small closed set. Every accepted type needs an extractor
 * (Phase 4) and will need an indexer (Phase 5); accepting a format nothing can
 * read produces documents that upload successfully and are permanently empty.
 */

export const SUPPORTED_MIME_TYPES = [
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/plain',
  'text/markdown',
] as const;

export type SupportedMimeType = (typeof SUPPORTED_MIME_TYPES)[number];

/**
 * 50 MB. The extraction worker loads the whole object into memory, so this cap
 * is also the worker's memory ceiling per job — raising it means revisiting
 * that, not just changing a number.
 */
export const MAX_FILE_BYTES = 50 * 1024 * 1024;

const startsWith = (bytes: Buffer, signature: readonly number[]): boolean =>
  bytes.length >= signature.length && signature.every((byte, index) => bytes[index] === byte);

/** `%PDF-` */
const PDF_SIGNATURE = [0x25, 0x50, 0x44, 0x46, 0x2d];
/** `PK\x03\x04` — the ZIP header. DOCX is a ZIP container. */
const ZIP_SIGNATURE = [0x50, 0x4b, 0x03, 0x04];

/**
 * Determine the real type of an upload.
 *
 * `declared` is used only to disambiguate cases the bytes genuinely cannot
 * settle — plain text and Markdown are both just UTF-8 — and never to override
 * what the bytes say.
 */
export const sniffMimeType = (
  bytes: Buffer,
  declared: string,
): Result<SupportedMimeType, ValidationError> => {
  const reject = (detail: string) =>
    err(
      new ValidationError(
        `Unsupported file type: ${detail}. Accepted: PDF, DOCX, plain text, Markdown.`,
        'documents.unsupported_type',
      ),
    );

  if (startsWith(bytes, PDF_SIGNATURE)) return ok('application/pdf');

  if (startsWith(bytes, ZIP_SIGNATURE)) {
    /**
     * Every OOXML file is a ZIP, and so is a .jar, a .zip, and an .xlsx. The
     * distinguishing marker is the `word/` entry in the archive directory. A
     * full ZIP parse would be more rigorous; searching the first chunk for the
     * local file header name is enough to tell DOCX from XLSX without pulling
     * in a ZIP library at the validation boundary — and the extractor fails
     * cleanly if it turns out to be neither.
     */
    const header = bytes.subarray(0, 4096).toString('latin1');
    if (header.includes('word/')) {
      return ok('application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    }
    return reject('ZIP archive that is not a Word document');
  }

  /**
   * No magic bytes for text. Accept it only if it decodes as UTF-8 without
   * replacement characters and contains no NUL — which is what separates real
   * text from a binary someone renamed to .txt.
   */
  if (isProbablyUtf8Text(bytes)) {
    return ok(declared === 'text/markdown' ? 'text/markdown' : 'text/plain');
  }

  return reject('unrecognised binary content');
};

const isProbablyUtf8Text = (bytes: Buffer): boolean => {
  if (bytes.length === 0) return false;

  // Sample the head rather than the whole file: enough to catch binaries,
  // cheap on a 50 MB upload.
  const sample = bytes.subarray(0, 8192);
  if (sample.includes(0x00)) return false;

  const decoded = new TextDecoder('utf-8', { fatal: false }).decode(sample);
  // U+FFFD means the decoder hit bytes that are not valid UTF-8.
  return !decoded.includes('�');
};

export const validateSize = (sizeBytes: number): Result<number, ValidationError> => {
  if (sizeBytes <= 0) {
    return err(new ValidationError('File is empty', 'documents.empty_file'));
  }
  if (sizeBytes > MAX_FILE_BYTES) {
    return err(
      new ValidationError(
        `File exceeds the ${Math.floor(MAX_FILE_BYTES / 1024 / 1024)} MB limit`,
        'documents.too_large',
      ),
    );
  }
  return ok(sizeBytes);
};
