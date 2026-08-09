import { describe, expect, it } from 'vitest';
import { MAX_FILE_BYTES, sniffMimeType, validateSize } from './file-type';

/**
 * Upload validation is a security boundary, so these test the ADVERSARIAL
 * cases, not the happy path. Every one of them is a file a browser would
 * happily let someone upload with a misleading name.
 */
describe('sniffMimeType', () => {
  const pdf = (extra = '') => Buffer.from(`%PDF-1.7\n${extra}`, 'latin1');
  const zip = (entry: string) => Buffer.from(`PK\x03\x04${'\x00'.repeat(26)}${entry}`, 'latin1');

  it('identifies a PDF by its signature', () => {
    expect(sniffMimeType(pdf(), 'application/pdf').unwrap()).toBe('application/pdf');
  });

  it('ignores a lying Content-Type', () => {
    // The browser said plain text; the bytes say PDF. The bytes win.
    expect(sniffMimeType(pdf(), 'text/plain').unwrap()).toBe('application/pdf');
  });

  it('identifies DOCX by the word/ entry inside the ZIP', () => {
    expect(sniffMimeType(zip('word/document.xml'), 'application/pdf').unwrap()).toBe(
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );
  });

  it('rejects a ZIP that is not a Word document', () => {
    // XLSX, JAR and plain .zip all share the DOCX magic bytes.
    const result = sniffMimeType(zip('xl/workbook.xml'), 'application/pdf');
    expect(result.isErr()).toBe(true);
    expect(result.unwrapErr().code).toBe('documents.unsupported_type');
  });

  it('rejects an executable renamed to look like a document', () => {
    // ELF header. The classic "report.pdf" that is not a report.
    const elf = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00, 0x00]);
    expect(sniffMimeType(elf, 'application/pdf').isErr()).toBe(true);
  });

  it('rejects binary content containing NUL bytes as text', () => {
    const binary = Buffer.from([0x41, 0x42, 0x00, 0x43, 0x44]);
    expect(sniffMimeType(binary, 'text/plain').isErr()).toBe(true);
  });

  it('accepts UTF-8 text and honours the declared markdown flavour', () => {
    const text = Buffer.from('# Heading\n\nSome notes — with an em dash.', 'utf8');
    expect(sniffMimeType(text, 'text/markdown').unwrap()).toBe('text/markdown');
    expect(sniffMimeType(text, 'text/plain').unwrap()).toBe('text/plain');
  });

  it('rejects an empty file', () => {
    expect(sniffMimeType(Buffer.alloc(0), 'text/plain').isErr()).toBe(true);
  });

  it('rejects invalid UTF-8', () => {
    // A lone continuation byte: not valid UTF-8, so not text.
    expect(sniffMimeType(Buffer.from([0xc3, 0x28, 0x41]), 'text/plain').isErr()).toBe(true);
  });
});

describe('validateSize', () => {
  it('rejects an empty file', () => {
    expect(validateSize(0).unwrapErr().code).toBe('documents.empty_file');
  });

  it('accepts a file exactly at the limit', () => {
    expect(validateSize(MAX_FILE_BYTES).unwrap()).toBe(MAX_FILE_BYTES);
  });

  it('rejects one byte over', () => {
    expect(validateSize(MAX_FILE_BYTES + 1).unwrapErr().code).toBe('documents.too_large');
  });
});
