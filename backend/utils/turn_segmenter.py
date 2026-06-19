"""
Energy-based turn segmentation over recorded user PCM chunks.

Why this exists
---------------
Naive replay sends every recorded user chunk back to a fresh Live session at
the original wall-clock cadence. That works for short pauses, but breaks
down for the long silences that *the user produced while the model was
talking*: if the new model's response is shorter or longer than the
original, the next user "speech" chunk arrives in the wrong place and
either gets ignored or is interpreted as an interruption.

Turn-aligned replay fixes this by:
    1. Segmenting the original user audio into discrete *user turns*
       (continuous speech with short intra-turn pauses allowed).
    2. Dropping the long silences that happened while the model was
       speaking.
    3. Letting the replay engine wait for the new session's `turn_complete`
       between user turns.

This module is just the segmenter. It is pure (no I/O, no asyncio) so it's
trivial to unit-test.

Algorithm
---------
* Each chunk is classified as `speech` or `silence` based on its RMS
  amplitude vs `silence_rms_threshold` (normalized 0..1, default ~0.012,
  which empirically corresponds to "quiet office background" at moderate
  mic gain).
* A turn starts on the first speech chunk after a long silence (gap of at
  least `min_gap_ms`) and continues until the next long silence.
* Short within-turn pauses (umm... yeah) are kept — they're part of how
  Gemini's VAD shapes the turn server-side, and dropping them would slur
  the audio together unnaturally.
* Chunks before the first turn and between turns are dropped entirely.

Inputs/outputs
--------------
Input:  list[(t_offset_ms, pcm_bytes)]   in chronological order
Output: list[Turn(start_ms, end_ms, chunks=[(t_offset_ms, pcm_bytes)...])]

Tune `silence_rms_threshold` upward if your mic is noisy and the segmenter
treats noise as speech; tune `min_gap_ms` downward if the segmenter merges
two real turns into one.
"""

from __future__ import annotations

import struct
from collections.abc import Iterable
from dataclasses import dataclass, field

# --- Defaults (tuned for 16 kHz/16-bit speech, AGC on) -------------------
DEFAULT_SILENCE_RMS_THRESHOLD = 0.012  # normalized 0..1
DEFAULT_MIN_GAP_MS = 600  # silence ≥ this ⇒ turn boundary
DEFAULT_MIN_TURN_MS = 200  # discard speech blobs shorter than this
DEFAULT_PAD_HEAD_MS = 100  # include a little silence at turn start
DEFAULT_PAD_TAIL_MS = 200  # …and at turn end (helps Gemini VAD commit)


@dataclass
class Chunk:
    t_offset_ms: int
    pcm: bytes
    rms: float
    duration_ms: int


@dataclass
class Turn:
    index: int  # 0-based
    start_ms: int
    end_ms: int
    chunks: list[tuple[int, bytes]] = field(default_factory=list)

    @property
    def duration_ms(self) -> int:
        return self.end_ms - self.start_ms

    @property
    def total_bytes(self) -> int:
        return sum(len(c[1]) for c in self.chunks)


def chunk_rms(pcm: bytes) -> float:
    """RMS of a 16-bit little-endian mono PCM blob, normalized to 0..1."""
    if not pcm or len(pcm) < 2:
        return 0.0
    n = len(pcm) // 2
    samples = struct.unpack(f"<{n}h", pcm[: n * 2])
    s = 0.0
    for x in samples:
        s += x * x
    rms = (s / n) ** 0.5
    return rms / 32768.0


def chunk_duration_ms(pcm: bytes, sample_rate: int) -> int:
    """ms of audio in a 16-bit mono PCM blob at `sample_rate`."""
    samples = len(pcm) // 2
    return int(round(samples * 1000.0 / sample_rate))


def segment_turns(
    chunks: Iterable[tuple[int, bytes]],
    *,
    sample_rate: int = 16_000,
    silence_rms_threshold: float = DEFAULT_SILENCE_RMS_THRESHOLD,
    min_gap_ms: int = DEFAULT_MIN_GAP_MS,
    min_turn_ms: int = DEFAULT_MIN_TURN_MS,
    pad_head_ms: int = DEFAULT_PAD_HEAD_MS,
    pad_tail_ms: int = DEFAULT_PAD_TAIL_MS,
) -> list[Turn]:
    """
    Group user chunks into turns. See module docstring for algorithm.

    `chunks` must be in chronological order (as returned by
    `Storage.iter_user_audio_chunks`).

    Returns an empty list if no chunks contain detectable speech.
    """
    classified: list[Chunk] = []
    for t_ms, pcm in chunks:
        if not pcm:
            continue
        classified.append(
            Chunk(
                t_offset_ms=t_ms,
                pcm=pcm,
                rms=chunk_rms(pcm),
                duration_ms=chunk_duration_ms(pcm, sample_rate),
            )
        )
    if not classified:
        return []

    # Sliding pass: emit turns based on speech runs separated by long silences.
    turns: list[Turn] = []
    cur_start: int | None = None  # absolute start_ms of current turn
    cur_last_speech_end: int | None = None
    cur_chunks: list[Chunk] = []  # all chunks since cur_start, including
    # tolerated intra-turn silence

    def end_turn() -> None:
        nonlocal cur_start, cur_last_speech_end, cur_chunks
        if cur_start is None or cur_last_speech_end is None:
            cur_start = None
            cur_last_speech_end = None
            cur_chunks = []
            return
        speech_span_ms = cur_last_speech_end - cur_start
        if speech_span_ms < min_turn_ms:
            cur_start = None
            cur_last_speech_end = None
            cur_chunks = []
            return

        # Trim trailing silence beyond pad_tail_ms, keep within-turn silence.
        end_cap = cur_last_speech_end + pad_tail_ms
        kept: list[tuple[int, bytes]] = []
        for c in cur_chunks:
            if c.t_offset_ms + c.duration_ms <= end_cap:
                kept.append((c.t_offset_ms, c.pcm))
            elif c.t_offset_ms < end_cap:
                # partially kept — keep as-is, we don't slice PCM mid-chunk
                kept.append((c.t_offset_ms, c.pcm))
            # else: drop
        if not kept:
            cur_start = None
            cur_last_speech_end = None
            cur_chunks = []
            return

        turns.append(
            Turn(
                index=len(turns),
                start_ms=kept[0][0],
                end_ms=cur_last_speech_end + pad_tail_ms,
                chunks=kept,
            )
        )
        cur_start = None
        cur_last_speech_end = None
        cur_chunks = []

    for i, ch in enumerate(classified):
        is_speech = ch.rms >= silence_rms_threshold
        ch_end = ch.t_offset_ms + ch.duration_ms

        if cur_start is None:
            # not in a turn
            if not is_speech:
                continue
            # Start a new turn, optionally padded by including the previous
            # silence chunk for natural lead-in.
            cur_start = max(0, ch.t_offset_ms - pad_head_ms)
            cur_last_speech_end = ch_end
            # include immediately-prior silence chunk if it's close enough
            if i > 0 and classified[i - 1].t_offset_ms >= cur_start:
                cur_chunks.append(classified[i - 1])
            cur_chunks.append(ch)
        else:
            # currently in a turn — decide whether to extend or close
            gap_since_speech = ch.t_offset_ms - (cur_last_speech_end or ch.t_offset_ms)
            if is_speech:
                cur_last_speech_end = ch_end
                cur_chunks.append(ch)
            else:
                # silence chunk — keep it as intra-turn padding, but if the
                # gap from the last speech chunk is too large, close the turn.
                if gap_since_speech >= min_gap_ms:
                    end_turn()
                else:
                    cur_chunks.append(ch)

    end_turn()
    return turns


def summarize(turns: list[Turn]) -> dict:
    """Compact summary suitable for emitting to the UI."""
    return {
        "turn_count": len(turns),
        "turns": [
            {
                "index": t.index,
                "start_ms": t.start_ms,
                "end_ms": t.end_ms,
                "duration_ms": t.duration_ms,
                "chunk_count": len(t.chunks),
                "bytes": t.total_bytes,
            }
            for t in turns
        ],
        "total_speech_ms": sum(t.duration_ms for t in turns),
    }
