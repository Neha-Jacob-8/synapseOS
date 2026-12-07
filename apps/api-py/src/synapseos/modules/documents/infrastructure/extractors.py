"""Text extraction, one adapter per format. Parsing is CPU-bound and runs on a
worker thread so a 50 MB PDF does not stall the HTTP requests sharing the
process."""

from __future__ import annotations

import asyncio
import io
import re
from typing import Final

import docx
from pypdf import PdfReader
from pypdf.errors import FileNotDecryptedError, PdfReadError

from synapseos.modules.documents.application.ports import ContentExtractor, ExtractionFailed
from synapseos.modules.documents.domain import normalise_text
from synapseos.modules.documents.domain.file_type import DOCX

# Below this, a "successful" extraction almost certainly means there is no text
# layer — a scan, or a deck of images.
MIN_USEFUL_CHARACTERS: Final = 16

_ENCRYPTED: Final = re.compile(r"password|encrypt", re.IGNORECASE)


def _pdf_text(data: bytes) -> str:
    try:
        reader = PdfReader(io.BytesIO(data))
        if reader.is_encrypted:
            raise ExtractionFailed("This PDF is password protected", retryable=False)
        return "\n".join(page.extract_text() or "" for page in reader.pages)
    except ExtractionFailed:
        raise
    except FileNotDecryptedError:
        raise ExtractionFailed("This PDF is password protected", retryable=False) from None
    except Exception as error:
        # A malformed PDF will not become readable on the third attempt.
        encrypted = isinstance(error, PdfReadError) and _ENCRYPTED.search(str(error))
        raise ExtractionFailed(
            "This PDF is password protected" if encrypted else "This PDF could not be read", retryable=False
        ) from None


class PdfExtractor(ContentExtractor):
    def supports(self, mime_type: str) -> bool:
        return mime_type == "application/pdf"

    async def extract(self, data: bytes, mime_type: str) -> str:
        cleaned = normalise_text(await asyncio.to_thread(_pdf_text, data))
        if len(cleaned) < MIN_USEFUL_CHARACTERS:
            raise ExtractionFailed(
                "No text found. This looks like a scanned document; OCR is not supported yet.",
                retryable=False,
            )
        return cleaned


def _docx_text(data: bytes) -> str:
    document = docx.Document(io.BytesIO(data))
    parts = [paragraph.text for paragraph in document.paragraphs]
    for table in document.tables:
        for row in table.rows:
            parts.append("\t".join(cell.text for cell in row.cells))
    return "\n\n".join(parts)


class DocxExtractor(ContentExtractor):
    def supports(self, mime_type: str) -> bool:
        return mime_type == DOCX

    async def extract(self, data: bytes, mime_type: str) -> str:
        try:
            cleaned = normalise_text(await asyncio.to_thread(_docx_text, data))
        except Exception:
            raise ExtractionFailed("This Word document could not be read", retryable=False) from None
        if len(cleaned) < MIN_USEFUL_CHARACTERS:
            raise ExtractionFailed("This document appears to be empty", retryable=False)
        return cleaned


class PlainTextExtractor(ContentExtractor):
    def supports(self, mime_type: str) -> bool:
        return mime_type in ("text/plain", "text/markdown")

    async def extract(self, data: bytes, mime_type: str) -> str:
        # Non-fatal decode: one stray byte must not discard a large file.
        cleaned = normalise_text(data.decode("utf-8", errors="replace"))
        if not cleaned:
            raise ExtractionFailed("This file is empty", retryable=False)
        return cleaned


def default_extractors() -> list[ContentExtractor]:
    return [PdfExtractor(), DocxExtractor(), PlainTextExtractor()]
