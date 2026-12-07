"""What the platform accepts, and how it decides.

The type is determined by sniffing the bytes, never from the file extension or
the browser-supplied Content-Type — both are attacker controlled. A small,
closed set: every accepted type needs an extractor.
"""

from __future__ import annotations

from typing import Final, Literal, get_args

from synapseos.kernel import ValidationError

SupportedMimeType = Literal[
    "application/pdf",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "text/plain",
    "text/markdown",
]
SUPPORTED_MIME_TYPES: Final[tuple[SupportedMimeType, ...]] = get_args(SupportedMimeType)
DOCX: Final = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"

# 50 MB. The extraction worker loads the whole object into memory, so this is
# also the worker's memory ceiling per job.
MAX_FILE_BYTES: Final = 50 * 1024 * 1024

_PDF_SIGNATURE: Final = b"%PDF-"
_ZIP_SIGNATURE: Final = b"PK\x03\x04"


def sniff_mime_type(data: bytes, declared: str) -> SupportedMimeType:
    """`declared` only settles what the bytes cannot (text vs Markdown)."""

    def reject(detail: str) -> ValidationError:
        return ValidationError(
            f"Unsupported file type: {detail}. Accepted: PDF, DOCX, plain text, Markdown.",
            "documents.unsupported_type",
        )

    if data.startswith(_PDF_SIGNATURE):
        return "application/pdf"
    if data.startswith(_ZIP_SIGNATURE):
        # Every OOXML file is a ZIP, and so is an .xlsx or a .jar; the `word/`
        # entry is what marks a Word document.
        if b"word/" in data[:4096]:
            return DOCX
        raise reject("ZIP archive that is not a Word document")
    if _is_probably_utf8_text(data):
        return "text/markdown" if declared == "text/markdown" else "text/plain"
    raise reject("unrecognised binary content")


def _is_probably_utf8_text(data: bytes) -> bool:
    if not data:
        return False
    sample = data[:8192]
    if b"\x00" in sample:
        return False
    # A multi-byte character cut at the sample boundary is not an error.
    decoded = sample.decode("utf-8", errors="replace")
    if len(data) > len(sample):
        decoded = decoded.rstrip("�")
    return "�" not in decoded


def validate_size(size_bytes: int) -> int:
    if size_bytes <= 0:
        raise ValidationError("File is empty", "documents.empty_file")
    if size_bytes > MAX_FILE_BYTES:
        raise ValidationError(
            f"File exceeds the {MAX_FILE_BYTES // 1024 // 1024} MB limit", "documents.too_large"
        )
    return size_bytes
