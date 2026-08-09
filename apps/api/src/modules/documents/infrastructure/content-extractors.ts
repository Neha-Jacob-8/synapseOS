import { Injectable } from '@nestjs/common';
import mammoth from 'mammoth';
import { PDFParse } from 'pdf-parse';
import { ContentExtractor, ExtractionFailed } from '../application/ports/document.ports';

/**
 * Below this, a "successful" extraction almost certainly means the file has no
 * text layer — a scanned PDF, or a deck that is entirely images. Reporting that
 * as a failure the user can see beats storing an empty document that silently
 * matches nothing in Phase 5's search.
 */
const MIN_USEFUL_CHARACTERS = 16;

@Injectable()
export class PdfExtractor extends ContentExtractor {
  supports(mimeType: string): boolean {
    return mimeType === 'application/pdf';
  }

  async extract(bytes: Buffer): Promise<string> {
    let text: string;
    /**
     * pdf-parse v2 is a class with an explicit lifecycle, not the v1 callable.
     * `destroy()` releases the worker it spins up internally; skipping it leaks
     * one per document, which a long-running ingestion worker would notice.
     */
    const parser = new PDFParse({ data: new Uint8Array(bytes) });
    try {
      text = (await parser.getText()).text;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // An encrypted or malformed PDF will not become readable on the third
      // attempt, so it is marked non-retryable and surfaces immediately.
      const encrypted = /password|encrypt/i.test(message);
      throw new ExtractionFailed(
        encrypted ? 'This PDF is password protected' : 'This PDF could not be read',
        false,
      );
    } finally {
      await parser.destroy();
    }

    const cleaned = normalise(text);
    if (cleaned.length < MIN_USEFUL_CHARACTERS) {
      throw new ExtractionFailed(
        'No text found. This looks like a scanned document; OCR is not supported yet.',
        false,
      );
    }
    return cleaned;
  }
}

@Injectable()
export class DocxExtractor extends ContentExtractor {
  supports(mimeType: string): boolean {
    return mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  }

  async extract(bytes: Buffer): Promise<string> {
    try {
      const { value } = await mammoth.extractRawText({ buffer: bytes });
      const cleaned = normalise(value);
      if (cleaned.length < MIN_USEFUL_CHARACTERS) {
        throw new ExtractionFailed('This document appears to be empty', false);
      }
      return cleaned;
    } catch (error) {
      if (error instanceof ExtractionFailed) throw error;
      throw new ExtractionFailed('This Word document could not be read', false);
    }
  }
}

@Injectable()
export class PlainTextExtractor extends ContentExtractor {
  supports(mimeType: string): boolean {
    return mimeType === 'text/plain' || mimeType === 'text/markdown';
  }

  async extract(bytes: Buffer): Promise<string> {
    // Already validated as UTF-8 at upload; decode non-fatally so one stray
    // byte in a large file does not discard the whole thing.
    const cleaned = normalise(new TextDecoder('utf-8').decode(bytes));
    if (cleaned.length === 0) {
      throw new ExtractionFailed('This file is empty', false);
    }
    return cleaned;
  }
}

/**
 * PDF extraction in particular produces ragged whitespace — page breaks, run-on
 * spacing from column layouts. Collapsing it keeps the text readable, and keeps
 * the token count (and therefore the cost) of summarisation down.
 */
const normalise = (text: string): string =>
  text
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
