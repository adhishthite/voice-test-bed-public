"""
Real-time Voice Activity Detection using Silero VAD.

This mirrors the handler the *client* runs in production (Silero v6 model via
the `VADIterator` streaming API) so the test bed can exercise the exact same
endpointing behaviour and let operators tune the exact same parameters.

Design notes specific to the test bed:
    * The heavy imports (`torch`, `silero_vad`) are guarded. If they're not
      installed the rest of the app still runs — VAD is simply reported as
      unavailable to the browser instead of crashing the live socket.
    * The Silero model is loaded once, lazily, and shared across connections.
      Only the per-connection `VADIterator` (which holds streaming state) is
      created per handler.
    * `process()` returns the discrete start/end transitions detected in the
      chunk (rather than only a tri-state int) so the socket layer can forward
      them to the browser and persist them for replay/analysis.

The handler is observational: it does **not** gate what is forwarded to Gemini
Live. Gemini keeps its own server-side VAD. Running both lets an operator
compare Silero's decisions (with the client's params) against Gemini's turns.
"""

from __future__ import annotations

import logging
import struct
import threading
from typing import Any

log = logging.getLogger(__name__)

# Guarded heavy imports — keep the app importable without torch installed.
try:
    import torch
    from silero_vad import VADIterator, load_silero_vad

    _VAD_AVAILABLE = True
    _IMPORT_ERROR: Exception | None = None
except Exception as e:  # pragma: no cover - environment dependent
    _VAD_AVAILABLE = False
    _IMPORT_ERROR = e

# Silero requires fixed window sizes: 256 samples @ 8kHz, 512 @ 16kHz.
_CHUNK_SAMPLES = {8000: 256, 16000: 512}

# Client-tuned defaults (more conservative than Silero's stock 0.5/100/30).
DEFAULT_THRESHOLD = 0.7
DEFAULT_MIN_SILENCE_MS = 300
DEFAULT_SPEECH_PAD_MS = 100
DEFAULT_SAMPLING_RATE = 16000

_model: Any = None
_model_lock = threading.Lock()


def vad_available() -> bool:
    return _VAD_AVAILABLE


def import_error() -> str | None:
    return repr(_IMPORT_ERROR) if _IMPORT_ERROR is not None else None


def _get_model() -> Any:
    """Load the Silero model once and reuse it across connections."""
    global _model
    if _model is None:
        with _model_lock:
            if _model is None:  # re-check under lock
                _model = load_silero_vad()
                log.info("Silero VAD model loaded")
    return _model


class SileroVADHandler:
    """
    Real-time VAD over a stream of raw int16 PCM bytes.

    Buffers incoming bytes and feeds fixed-size chunks to `VADIterator`,
    emitting speech start/end transitions as they're detected.
    """

    def __init__(
        self,
        *,
        sampling_rate: int = DEFAULT_SAMPLING_RATE,
        threshold: float = DEFAULT_THRESHOLD,
        min_silence_duration_ms: int = DEFAULT_MIN_SILENCE_MS,
        speech_pad_ms: int = DEFAULT_SPEECH_PAD_MS,
    ):
        if not _VAD_AVAILABLE:
            raise RuntimeError(f"Silero VAD not available: {import_error()}")
        if sampling_rate not in _CHUNK_SAMPLES:
            raise ValueError(
                f"SileroVADHandler supports only 8000 or 16000 Hz, got {sampling_rate}"
            )

        self.sampling_rate = sampling_rate
        self.threshold = threshold
        self.min_silence_duration_ms = min_silence_duration_ms
        self.speech_pad_ms = speech_pad_ms
        self.chunk_samples = _CHUNK_SAMPLES[sampling_rate]
        self.bytes_per_chunk = self.chunk_samples * 2  # int16 → 2 bytes/sample

        self.model = _get_model()
        self.vad_iterator = VADIterator(
            model=self.model,
            threshold=threshold,
            sampling_rate=sampling_rate,
            min_silence_duration_ms=min_silence_duration_ms,
            speech_pad_ms=speech_pad_ms,
        )

        self._buffer: bytes = b""
        self.is_speech_active: int = -1  # 1 speaking, 0 ended, -1 unknown

        log.info(
            "SileroVADHandler init — sr=%d threshold=%.2f min_silence=%dms speech_pad=%dms",
            sampling_rate,
            threshold,
            min_silence_duration_ms,
            speech_pad_ms,
        )

    def config(self) -> dict[str, Any]:
        """Serializable snapshot of the active config (for the UI + storage)."""
        return {
            "sampling_rate": self.sampling_rate,
            "chunk_samples": self.chunk_samples,
            "threshold": self.threshold,
            "min_silence_duration_ms": self.min_silence_duration_ms,
            "speech_pad_ms": self.speech_pad_ms,
        }

    def process(self, audio_bytes: bytes) -> list[dict[str, Any]]:
        """
        Feed raw int16 PCM bytes. Returns the speech transitions detected in
        this call: a list of {"state": "start"|"end", "sample": int}.

        May yield multiple events if `audio_bytes` spans several VAD chunks.
        """
        events: list[dict[str, Any]] = []
        self._buffer += audio_bytes

        while len(self._buffer) >= self.bytes_per_chunk:
            chunk_bytes = self._buffer[: self.bytes_per_chunk]
            self._buffer = self._buffer[self.bytes_per_chunk :]

            samples = struct.unpack(f"<{self.chunk_samples}h", chunk_bytes)
            # Normalise to float32 [-1, 1] as Silero expects.
            audio_tensor = torch.tensor(samples, dtype=torch.float32) / 32768.0

            result = self.vad_iterator(audio_tensor)
            if result is None:
                continue
            if "start" in result:
                self.is_speech_active = 1
                events.append({"state": "start", "sample": int(result["start"])})
            elif "end" in result:
                self.is_speech_active = 0
                events.append({"state": "end", "sample": int(result["end"])})

        return events

    def reset(self) -> None:
        """Reset streaming state and flush the byte buffer."""
        self.vad_iterator.reset_states()
        self._buffer = b""
        self.is_speech_active = -1


def create_handler(
    *,
    enabled: bool,
    sampling_rate: int = DEFAULT_SAMPLING_RATE,
    threshold: float = DEFAULT_THRESHOLD,
    min_silence_duration_ms: int = DEFAULT_MIN_SILENCE_MS,
    speech_pad_ms: int = DEFAULT_SPEECH_PAD_MS,
) -> SileroVADHandler | None:
    """
    Construct a handler, or return None if VAD is disabled or unavailable.

    Loads the model on first call, so this may block — call it off the event
    loop (e.g. via asyncio.to_thread).
    """
    if not enabled:
        return None
    if not _VAD_AVAILABLE:
        log.warning("Silero VAD requested but unavailable: %s", import_error())
        return None
    try:
        return SileroVADHandler(
            sampling_rate=sampling_rate,
            threshold=threshold,
            min_silence_duration_ms=min_silence_duration_ms,
            speech_pad_ms=speech_pad_ms,
        )
    except Exception:
        log.exception("Failed to initialise Silero VAD")
        return None
