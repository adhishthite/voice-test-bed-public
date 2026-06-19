"""
Real-time speech enhancement (noise suppression) using DeepFilterNet 3.

This is an optional pre-processing stage that *cleans* the caller's microphone
audio before it is forwarded to Gemini Live and to the Silero VAD. Cleaner audio
generally means tighter VAD endpointing and steadier ASR — but it is not free,
so the test bed lets an operator toggle it and A/B the result.

Naming note for anyone chasing a "v4": DeepFilterNet ships as DeepFilterNet ->
DeepFilterNet2 -> DeepFilterNet3. v3 is the latest model; there is no v4.

Design notes specific to the test bed (mirrors services/silero_vad.py):
    * The heavy imports (`torch`, `df`) are guarded. If they're not installed
      the rest of the app still runs — denoise is reported as unavailable to the
      browser instead of crashing the live socket.
    * DeepFilterNet runs natively at 48 kHz full-band; our pipeline is 16 kHz.
      Each chunk is resampled 16k -> 48k, enhanced, then resampled back to 16k.
      This round-trip costs quality + latency and is the main reason denoise is
      off by default.
    * `init_df()` couples the model with a stateful `df_state` (STFT/ISTFT
      buffers), so we build one per connection rather than sharing a singleton —
      the same reasoning behind Silero's per-connection `VADIterator`. Model
      weights are cached on disk after first download, so this is cheap-ish.
    * `process()` buffers incoming bytes and enhances in fixed windows, so very
      small mic chunks don't get denoised in isolation. It returns cleaned int16
      PCM at the *input* sample rate, ready to hand straight back to the socket.

Limitation: this enhances each window with `pad=True`, which compensates STFT
delay per call and so introduces minor boundary artifacts. That's an acceptable
trade for a test bed evaluating DeepFilterNet's effect; a production low-latency
path would use DeepFilterNet's dedicated realtime (Rust `DF`) streaming API.
"""

from __future__ import annotations

import logging
import threading
from typing import Any

log = logging.getLogger(__name__)

# Guarded heavy imports — keep the app importable without torch / DeepFilterNet.
try:
    import numpy as np
    import torch
    from df.enhance import enhance, init_df

    _DF_AVAILABLE = True
    _IMPORT_ERROR: Exception | None = None
except Exception as e:  # pragma: no cover - environment dependent
    _DF_AVAILABLE = False
    _IMPORT_ERROR = e

# DeepFilterNet's native full-band rate. Confirmed at runtime via df_state.sr().
NATIVE_RATE = 48000

# Defaults: gentle. 0 dB attenuation limit == unlimited suppression; post-filter
# off. Denoise itself defaults OFF at the config layer (it can hurt ASR and adds
# latency) — these only describe behaviour *when* an operator turns it on.
DEFAULT_ATTEN_LIM_DB = 0.0  # 0 => None => unlimited; >0 caps removal in dB
DEFAULT_POST_FILTER = False
DEFAULT_SAMPLING_RATE = 16000

# Enhance in ~100 ms windows so we always feed the model meaningful context
# rather than denoising 5 ms mic fragments in isolation.
_WINDOW_MS = 100

# Model + df_state are built per (post_filter) variant and cached, but each
# handler still gets its own df_state via a fresh init_df (state is per-stream).
_init_lock = threading.Lock()


def denoise_available() -> bool:
    return _DF_AVAILABLE


def import_error() -> str | None:
    return repr(_IMPORT_ERROR) if _IMPORT_ERROR is not None else None


def _resample(x: "np.ndarray", src_rate: int, dst_rate: int) -> "np.ndarray":
    """Linear resample a float32 mono signal. Adequate for a 16k<->48k test bed."""
    if src_rate == dst_rate or len(x) == 0:
        return x
    n_out = int(round(len(x) * dst_rate / src_rate))
    if n_out <= 0:
        return np.zeros(0, dtype=np.float32)
    src_idx = np.linspace(0.0, len(x) - 1, num=n_out)
    return np.interp(src_idx, np.arange(len(x)), x).astype(np.float32)


class DeepFilterNetHandler:
    """
    Streaming speech enhancement over raw int16 PCM bytes.

    Buffers incoming bytes and enhances them in fixed windows, returning cleaned
    int16 PCM at the same input sample rate.
    """

    def __init__(
        self,
        *,
        sampling_rate: int = DEFAULT_SAMPLING_RATE,
        atten_lim_db: float = DEFAULT_ATTEN_LIM_DB,
        post_filter: bool = DEFAULT_POST_FILTER,
    ):
        if not _DF_AVAILABLE:
            raise RuntimeError(f"DeepFilterNet not available: {import_error()}")

        self.sampling_rate = sampling_rate
        # 0 (or negative) means "no limit" — pass None to enhance().
        self.atten_lim_db: float | None = atten_lim_db if atten_lim_db > 0 else None
        self.post_filter = post_filter

        # init_df returns (model, df_state, suffix, epoch) on current releases;
        # tolerate the older 3-tuple too.
        with _init_lock:
            model, df_state, *_ = init_df(
                post_filter=post_filter, log_level="WARNING", log_file=None
            )
        self.model = model
        self.df_state = df_state
        self.model.eval()

        # df_state.sr() is the model's native rate (48 kHz). Trust it over our
        # constant in case a different model variant is ever loaded.
        try:
            self.native_rate = int(df_state.sr())
        except Exception:  # pragma: no cover - defensive
            self.native_rate = NATIVE_RATE

        self.window_bytes = int(self.sampling_rate * (_WINDOW_MS / 1000)) * 2
        self._buffer: bytes = b""

        log.info(
            "DeepFilterNetHandler init — in_sr=%d native_sr=%d atten_lim_db=%s post_filter=%s",
            sampling_rate,
            self.native_rate,
            self.atten_lim_db,
            post_filter,
        )

    def config(self) -> dict[str, Any]:
        """Serializable snapshot of the active config (for the UI + storage)."""
        return {
            "model": "DeepFilterNet3",
            "sampling_rate": self.sampling_rate,
            "native_rate": self.native_rate,
            "atten_lim_db": self.atten_lim_db or 0,
            "post_filter": self.post_filter,
        }

    def _enhance_window(self, chunk_bytes: bytes) -> bytes:
        samples = (
            np.frombuffer(chunk_bytes, dtype=np.int16).astype(np.float32) / 32768.0
        )
        up = _resample(samples, self.sampling_rate, self.native_rate)

        tensor = torch.from_numpy(up).unsqueeze(0)  # [C=1, T]
        with torch.no_grad():
            enhanced = enhance(
                self.model, self.df_state, tensor, atten_lim_db=self.atten_lim_db
            )
        out = enhanced.squeeze(0).detach().cpu().numpy()

        down = _resample(out, self.native_rate, self.sampling_rate)
        clipped = np.clip(down, -1.0, 1.0)
        return (clipped * 32767.0).astype("<i2").tobytes()

    def process(self, audio_bytes: bytes) -> bytes:
        """
        Feed raw int16 PCM bytes. Returns cleaned int16 PCM for whatever whole
        windows are now available (possibly empty if still buffering, possibly
        several windows' worth if `audio_bytes` was large).
        """
        self._buffer += audio_bytes
        out_parts: list[bytes] = []
        while len(self._buffer) >= self.window_bytes:
            window = self._buffer[: self.window_bytes]
            self._buffer = self._buffer[self.window_bytes :]
            out_parts.append(self._enhance_window(window))
        return b"".join(out_parts)

    def flush(self) -> bytes:
        """Enhance and return any buffered tail (e.g. on end-of-audio)."""
        if not self._buffer:
            return b""
        tail = self._buffer
        self._buffer = b""
        return self._enhance_window(tail)

    def reset(self) -> None:
        self._buffer = b""


def create_handler(
    *,
    enabled: bool,
    sampling_rate: int = DEFAULT_SAMPLING_RATE,
    atten_lim_db: float = DEFAULT_ATTEN_LIM_DB,
    post_filter: bool = DEFAULT_POST_FILTER,
) -> DeepFilterNetHandler | None:
    """
    Construct a handler, or return None if denoise is disabled or unavailable.

    Loads model weights on first call, so this may block — call it off the event
    loop (e.g. via asyncio.to_thread).
    """
    if not enabled:
        return None
    if not _DF_AVAILABLE:
        log.warning("DeepFilterNet requested but unavailable: %s", import_error())
        return None
    try:
        return DeepFilterNetHandler(
            sampling_rate=sampling_rate,
            atten_lim_db=atten_lim_db,
            post_filter=post_filter,
        )
    except Exception:
        log.exception("Failed to initialise DeepFilterNet")
        return None
