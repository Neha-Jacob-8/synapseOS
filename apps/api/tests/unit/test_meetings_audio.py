"""The transcription adapter's own pieces: response merging, and chunking
against the real ffmpeg."""

from __future__ import annotations

import os
import shutil
import subprocess
from pathlib import Path

import pytest

from synapseos.modules.meetings.application.ports import TranscriptionFailed
from synapseos.modules.meetings.domain import TranscriptSegment
from synapseos.modules.meetings.infrastructure.transcription import (
    AudioChunker,
    ChunkTranscript,
    GroqTranscriber,
    merge_chunk_transcripts,
)

# ── merge_chunk_transcripts ───────────────────────────────────────────────


def test_shifts_each_chunk_by_its_offset_and_keeps_the_first_detected_language() -> None:
    result = merge_chunk_transcripts(
        [
            ChunkTranscript(
                0,
                {
                    "language": "English",
                    "duration": 600,
                    "segments": [
                        {"start": 0, "end": 4.5, "text": " Welcome everyone."},
                        {"start": 4.5, "end": 9.25, "text": " First item."},
                    ],
                },
            ),
            ChunkTranscript(
                600_000,
                {
                    "language": "Spanish",
                    "duration": 30.5,
                    "segments": [{"start": 1, "end": 3, "text": " Thanks, bye."}],
                },
            ),
        ]
    )
    assert result.detected_language == "English"
    assert result.duration_ms == 630_500
    assert result.segments == [
        TranscriptSegment(0, 4_500, None, " Welcome everyone."),
        TranscriptSegment(4_500, 9_250, None, " First item."),
        TranscriptSegment(601_000, 603_000, None, " Thanks, bye."),
    ]


def test_keeps_the_text_of_a_chunk_that_came_back_without_segments() -> None:
    result = merge_chunk_transcripts([ChunkTranscript(600_000, {"duration": 12, "text": "Just text."})])
    assert result.segments == [TranscriptSegment(600_000, 612_000, None, "Just text.")]


def test_ignores_malformed_segments_rather_than_trusting_the_response_shape() -> None:
    result = merge_chunk_transcripts(
        [
            ChunkTranscript(
                0,
                {
                    "segments": [
                        {"start": "zero", "end": 1, "text": "bad"},
                        {"start": 1, "end": 2, "text": "good"},
                        None,
                    ]
                },
            )
        ]
    )
    assert [segment.text for segment in result.segments] == ["good"]


async def test_the_transcriber_refuses_to_run_without_a_client() -> None:
    transcriber = GroqTranscriber(None, "whisper", storage=None, chunker=AudioChunker("ffmpeg"))  # type: ignore[arg-type]
    assert not transcriber.is_available
    with pytest.raises(TranscriptionFailed, match="not configured"):
        await transcriber.transcribe(storage_key="k", mime_type="audio/mpeg", language_hint=None)


# ── AudioChunker, against the real ffmpeg ─────────────────────────────────

# Skipped locally when ffmpeg is not installed, so the suite still runs on a
# fresh machine — but never in CI, which installs it, so these cannot quietly
# stop running.
FFMPEG = shutil.which("ffmpeg") or "ffmpeg"
needs_ffmpeg = pytest.mark.skipif(
    shutil.which("ffmpeg") is None and "CI" not in os.environ, reason="ffmpeg is not installed"
)


def tone(directory: Path, seconds: int) -> Path:
    file = directory / f"tone-{seconds}.mp4"
    result = subprocess.run(
        [
            FFMPEG, "-hide_banner", "-loglevel", "error",
            "-f", "lavfi", "-i", f"sine=frequency=440:duration={seconds}",
            "-c:a", "aac", str(file),
        ],
        capture_output=True,
        check=False,
    )  # fmt: skip
    assert result.returncode == 0, result.stderr.decode()
    return file


def probe(file: Path) -> str:
    """What ffmpeg says about a file's streams."""
    return subprocess.run(
        [FFMPEG, "-hide_banner", "-i", str(file)], capture_output=True, check=False
    ).stderr.decode()


@needs_ffmpeg
async def test_cuts_a_recording_into_fixed_length_chunks_with_matching_offsets(tmp_path: Path) -> None:
    out = tmp_path / "chunks"
    out.mkdir()
    chunks = await AudioChunker(FFMPEG).split(tone(tmp_path, 25), out, 10)

    assert [chunk.offset_ms for chunk in chunks] == [0, 10_000, 20_000]
    for chunk in chunks:
        # 16 kHz mono FLAC, whatever the source was.
        assert "flac, 16000 Hz, mono" in probe(chunk.path)


@needs_ffmpeg
async def test_rejects_a_file_that_is_not_audio_permanently(tmp_path: Path) -> None:
    not_audio = tmp_path / "renamed.mp3"
    not_audio.write_text("%PDF-1.7 this is a document, not a recording")

    with pytest.raises(TranscriptionFailed) as caught:
        await AudioChunker(FFMPEG).split(not_audio, tmp_path)
    assert not caught.value.retryable
    assert "could not be read" in caught.value.message


@needs_ffmpeg
async def test_reports_a_missing_ffmpeg_as_a_configuration_problem_not_a_bad_file(tmp_path: Path) -> None:
    missing = AudioChunker(str(tmp_path / "no-such-ffmpeg"))
    with pytest.raises(TranscriptionFailed, match="ffmpeg is not installed"):
        await missing.split(tone(tmp_path, 1), tmp_path)
