"""Transcription through Groq-hosted Whisper.

The recording is streamed from storage to a temp directory, normalised and cut
into chunks by ffmpeg, and each chunk transcribed in turn — one at a time,
because Groq meters audio-seconds per hour and firing every chunk of a long
meeting at once turns one upload into a wall of 429s.
"""

from __future__ import annotations

import asyncio
import math
import re
import shutil
import tempfile
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Final

import structlog

from synapseos.infra.groq import GroqApiError, GroqClient
from synapseos.kernel import AudioStorage
from synapseos.modules.meetings.application.ports import Transcriber, TranscriptionFailed, TranscriptionResult
from synapseos.modules.meetings.domain import TranscriptSegment

# As 16 kHz mono FLAC, ten minutes is ~10 MB — under Groq's 25 MB request cap
# with room for audio that compresses badly.
CHUNK_SECONDS: Final = 600
# Beyond four hours a job ties up the queue and the API quota.
MAX_RECORDING_SECONDS: Final = 4 * 60 * 60
_CHUNK_NAME: Final = re.compile(r"^chunk-\d{4}\.flac$")

logger = structlog.get_logger("meetings")


@dataclass(frozen=True, slots=True)
class AudioChunk:
    path: Path
    offset_ms: int


class AudioDecodeError(TranscriptionFailed):
    """ffmpeg refused the input. Not retryable; `detail` (ffmpeg's own output)
    is for the logs, not the uploader."""

    def __init__(self, message: str, detail: str) -> None:
        super().__init__(message, retryable=False)
        self.detail = detail


def _chunk_files(directory: Path) -> list[Path]:
    return sorted(path for path in directory.iterdir() if _CHUNK_NAME.match(path.name))


class AudioChunker:
    """Transcodes to 16 kHz mono FLAC — what Whisper resamples to anyway — and
    cuts fixed-length chunks. It is also the type check: only the first audio
    track is mapped, so a file with no decodable audio fails here."""

    def __init__(self, ffmpeg_path: str) -> None:
        self._ffmpeg = ffmpeg_path

    async def split(
        self, input_path: Path, output_dir: Path, chunk_seconds: int = CHUNK_SECONDS
    ) -> list[AudioChunk]:
        await self._run(
            [
                "-hide_banner", "-nostdin", "-loglevel", "error",
                "-i", str(input_path),
                # One second past the limit, so "too long" shows in the chunk
                # count without decoding the rest of a nine-hour file.
                "-t", str(MAX_RECORDING_SECONDS + 1),
                "-map", "0:a:0", "-vn", "-ac", "1", "-ar", "16000", "-c:a", "flac",
                "-f", "segment", "-segment_time", str(chunk_seconds), "-reset_timestamps", "1",
                str(output_dir / "chunk-%04d.flac"),
            ]
        )  # fmt: skip
        files = await asyncio.to_thread(_chunk_files, output_dir)
        if not files:
            raise TranscriptionFailed("This recording contains no audio that could be read", retryable=False)
        if len(files) > math.ceil(MAX_RECORDING_SECONDS / chunk_seconds):
            raise TranscriptionFailed(
                f"Recordings longer than {MAX_RECORDING_SECONDS // 3600} hours are not supported",
                retryable=False,
            )
        return [AudioChunk(path, index * chunk_seconds * 1000) for index, path in enumerate(files)]

    async def _run(self, args: Sequence[str]) -> None:
        # An argument list, never a shell string.
        try:
            process = await asyncio.create_subprocess_exec(
                self._ffmpeg,
                *args,
                stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.PIPE,
            )
        except FileNotFoundError:
            raise TranscriptionFailed(
                "Audio processing is unavailable: ffmpeg is not installed on the server", retryable=False
            ) from None
        _, stderr = await process.communicate()
        if process.returncode != 0:
            raise AudioDecodeError(
                "This file could not be read as an audio or video recording",
                stderr.decode("utf-8", errors="replace")[-4_000:].strip(),
            )


def _number(value: object) -> float | None:
    return float(value) if isinstance(value, int | float) and math.isfinite(value) else None


@dataclass(frozen=True, slots=True)
class ChunkTranscript:
    offset_ms: int
    response: Any  # a verbose_json body, unvalidated


def merge_chunk_transcripts(chunks: Sequence[ChunkTranscript]) -> TranscriptionResult:
    """Each chunk's timestamps start at zero, so its offset is added back. A
    chunk with text but no segments becomes one segment spanning the chunk
    rather than vanishing."""
    segments: list[TranscriptSegment] = []
    detected_language: str | None = None
    duration_ms = 0.0
    for chunk in chunks:
        body = chunk.response if isinstance(chunk.response, dict) else {}
        language = body.get("language")
        if detected_language is None and isinstance(language, str) and language:
            detected_language = language
        raw_segments = body.get("segments")
        chunk_segments = (
            [s for s in raw_segments if isinstance(s, dict)] if isinstance(raw_segments, list) else []
        )
        duration = _number(body.get("duration"))
        chunk_end_ms = duration * 1000 if duration is not None else 0.0
        for segment in chunk_segments:
            start, end, text = _number(segment.get("start")), _number(segment.get("end")), segment.get("text")
            if start is None or end is None or not isinstance(text, str):
                continue
            segments.append(
                TranscriptSegment(chunk.offset_ms + start * 1000, chunk.offset_ms + end * 1000, None, text)
            )
            chunk_end_ms = max(chunk_end_ms, end * 1000)
        text = body.get("text")
        if not chunk_segments and isinstance(text, str) and text.strip():
            segments.append(TranscriptSegment(chunk.offset_ms, chunk.offset_ms + chunk_end_ms, None, text))
        duration_ms = max(duration_ms, chunk.offset_ms + chunk_end_ms)
    return TranscriptionResult(detected_language, math.floor(duration_ms + 0.5), segments)


def to_transcription_failure(error: Exception) -> Exception:
    """What outlasted the client's own retries: rate limits and server errors
    get the queue's slower backoff; a refused key or request is refused again."""
    if not isinstance(error, GroqApiError):
        return error
    if error.status in (401, 403):
        return TranscriptionFailed("The transcription service rejected the API key", retryable=False)
    if error.status in (400, 413, 422):
        return TranscriptionFailed(
            "The transcription service could not process this recording", retryable=False
        )
    if error.status == 429:
        return TranscriptionFailed("Transcription is rate limited right now", retryable=True)
    return TranscriptionFailed("The transcription service is unavailable", retryable=True)


class GroqTranscriber(Transcriber):
    def __init__(
        self, client: GroqClient | None, model: str, storage: AudioStorage, chunker: AudioChunker
    ) -> None:
        self._client = client
        self._model = model
        self._storage = storage
        self._chunker = chunker
        if client is None:
            logger.warning("transcription_disabled", reason="GROQ_API_KEY is not set")

    @property
    def is_available(self) -> bool:
        return self._client is not None

    async def transcribe(
        self, *, storage_key: str, mime_type: str, language_hint: str | None
    ) -> TranscriptionResult:
        client = self._client
        if client is None:
            raise TranscriptionFailed("Transcription is not configured", retryable=False)
        work_dir = Path(await asyncio.to_thread(tempfile.mkdtemp, prefix="synapseos-meeting-"))
        try:
            source, chunk_dir = work_dir / "source", work_dir / "chunks"
            chunk_dir.mkdir()
            await self._storage.download_to_file(storage_key, str(source))
            transcribed: list[ChunkTranscript] = []
            for chunk in await self._chunker.split(source, chunk_dir):
                try:
                    response = await client.transcribe(chunk.path, model=self._model, language=language_hint)
                except Exception as error:
                    raise to_transcription_failure(error) from error
                transcribed.append(ChunkTranscript(chunk.offset_ms, response))
            return merge_chunk_transcripts(transcribed)
        finally:
            # Recordings are the most sensitive content in the system; they do
            # not linger in /tmp whatever happened above.
            await asyncio.to_thread(shutil.rmtree, work_dir, True)
