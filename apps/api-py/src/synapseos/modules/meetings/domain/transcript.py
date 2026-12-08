"""Recording formats, transcript segments and their clean-up rules."""

from __future__ import annotations

import math
import re
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime
from typing import Final, Literal, get_args

from synapseos.kernel import ValidationError

# The declared type only shapes the presigned URL; ffmpeg decides what the
# file really is during transcription. Video containers are accepted because
# that is what meeting tools export — only the audio track is used.
SupportedAudioMimeType = Literal[
    "audio/mpeg",
    "audio/mp4",
    "audio/x-m4a",
    "audio/wav",
    "audio/x-wav",
    "audio/webm",
    "audio/ogg",
    "audio/flac",
    "video/mp4",
    "video/webm",
]
SUPPORTED_AUDIO_MIME_TYPES: Final[tuple[SupportedAudioMimeType, ...]] = get_args(SupportedAudioMimeType)

# 500 MB. Not a memory ceiling — recordings are streamed to disk — but a bound
# on disk use and upload time.
MAX_AUDIO_BYTES: Final = 500 * 1024 * 1024
MAX_CORRECTION_LENGTH: Final = 2_000

_WHITESPACE: Final = re.compile(r"\s+")


def collapse(text: str) -> str:
    return _WHITESPACE.sub(" ", text).strip()


def validate_audio_size(size_bytes: int) -> int:
    if size_bytes <= 0:
        raise ValidationError("Recording is empty", "meetings.empty_file")
    if size_bytes > MAX_AUDIO_BYTES:
        raise ValidationError(
            f"Recording exceeds the {MAX_AUDIO_BYTES // 1024 // 1024} MB limit", "meetings.too_large"
        )
    return size_bytes


@dataclass(frozen=True, slots=True)
class TranscriptSegment:
    """`speaker` is None today — Whisper does not diarize — but a provider
    that does can fill it without a schema change."""

    start_ms: float
    end_ms: float
    speaker: str | None
    text: str


@dataclass(frozen=True, slots=True)
class TranscriptLine:
    """A stored line, as read back."""

    position: int
    start_ms: int
    end_ms: int
    speaker: str | None
    text: str
    # What transcription produced, when the line has been corrected.
    original_text: str | None
    edited_at: datetime | None


def _round(value: float) -> int:
    # JavaScript Math.round: halves go up.
    return math.floor(value + 0.5)


def normalise_segments(segments: Sequence[TranscriptSegment]) -> list[TranscriptSegment]:
    """Provider output is external input: integer ms, non-negative, ordered,
    never empty."""
    cleaned: list[TranscriptSegment] = []
    for segment in segments:
        start = max(0, _round(segment.start_ms))
        end = max(start, _round(segment.end_ms))
        speaker = (segment.speaker or "").strip() or None
        text = collapse(segment.text)
        if text:
            cleaned.append(TranscriptSegment(start, end, speaker, text))
    return sorted(cleaned, key=lambda segment: segment.start_ms)


def transcript_text(segments: Sequence[TranscriptSegment | TranscriptLine]) -> str:
    """Speaker labels are kept: who said it is part of the content."""
    return "\n".join(s.text if s.speaker is None else f"{s.speaker}: {s.text}" for s in segments)


def validate_correction(raw: str) -> str:
    text = collapse(raw)
    if not text:
        raise ValidationError("A transcript line cannot be empty", "meetings.transcript_line_empty")
    if len(text) > MAX_CORRECTION_LENGTH:
        raise ValidationError(
            f"A transcript line can be at most {MAX_CORRECTION_LENGTH} characters",
            "meetings.transcript_line_too_long",
        )
    return text
