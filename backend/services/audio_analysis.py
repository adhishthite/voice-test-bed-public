"""
Audio analysis and ingest services.

Responsible for:
1. Decoding and resampling uploaded audio (MP3/WAV) using torchaudio.
2. Saving the audio as a standard 'analysis' session.
3. Extracting envelope peaks for rendering the waveform in the UI.
4. Simulating our active VAD gating state machine offline to generate a timeline of segments.
"""

from __future__ import annotations

import logging
import tempfile
from pathlib import Path
from typing import Any

import torch
import torchaudio

from ..services.silero_vad import SileroVADHandler
from ..services.storage import Storage
from ..services.deepfilternet import create_handler, denoise_available

log = logging.getLogger(__name__)

# Constants matching our pipeline
SAMPLE_RATE = 16000
CHUNK_MS = 100
# 16000 samples/sec * 0.1 sec = 1600 samples
# 1600 samples * 2 bytes/sample = 3200 bytes per 100ms chunk
CHUNK_SAMPLES = int(SAMPLE_RATE * (CHUNK_MS / 1000.0))
CHUNK_BYTES = CHUNK_SAMPLES * 2


def process_uploaded_audio(file_bytes: bytes, storage: Storage, filename: str) -> str:
    """
    Decodes and resamples the uploaded audio bytes to 16kHz mono PCM,
    slices it into 100ms chunks, and saves it as a new analysis session.

    Returns the newly created session_id.
    """
    # Write bytes to a temporary file so torchaudio can load it reliably
    with tempfile.NamedTemporaryFile(delete=False, suffix=Path(filename).suffix) as tmp:
        tmp.write(file_bytes)
        tmp_path = Path(tmp.name)

    try:
        # Load audio using torchaudio
        waveform, sr = torchaudio.load(str(tmp_path))

        # Downmix to mono if stereo/multichannel
        if waveform.shape[0] > 1:
            waveform = torch.mean(waveform, dim=0, keepdim=True)

        # Resample to 16kHz if needed
        if sr != SAMPLE_RATE:
            resampler = torchaudio.transforms.Resample(
                orig_freq=sr, new_freq=SAMPLE_RATE
            )
            waveform = resampler(waveform)

        # Convert to 16-bit signed PCM bytes
        # Clamp to [-1.0, 1.0] before multiplying to avoid overflow
        waveform = torch.clamp(waveform, -1.0, 1.0)
        pcm_tensor = (waveform[0] * 32767.0).to(torch.int16)
        pcm_bytes = pcm_tensor.numpy().tobytes()

    finally:
        # Always clean up the temporary file
        if tmp_path.exists():
            tmp_path.unlink()

    # Create a new session record in storage
    session_label = f"Uploaded File: {filename}"
    # Dummy config since this is a source session
    dummy_config = {"voice": "Puck", "model": "gemini-3.1-flash-live-preview"}
    session = storage.create_session(
        kind="analysis",
        model=dummy_config["model"],
        voice=dummy_config["voice"],
        system_prompt="Analysis source session",
        tools=[],
        config=dummy_config,
        label=session_label,
    )

    # Slice the PCM bytes into 100ms chunks and record them as audio events
    num_chunks = len(pcm_bytes) // CHUNK_BYTES
    log.info(
        "Processing %d PCM bytes into %d chunks of %d ms for session %s",
        len(pcm_bytes),
        num_chunks,
        CHUNK_MS,
        session.id,
    )

    for i in range(num_chunks):
        start = i * CHUNK_BYTES
        end = start + CHUNK_BYTES
        chunk = pcm_bytes[start:end]
        t_offset_ms = i * CHUNK_MS

        # Write chunk and record in DB
        storage.record_event(
            session_id=session.id,
            t_offset_ms=t_offset_ms,
            direction="in",
            type="audio",
            audio_chunk=chunk,
        )

    # Close the session since it is a completed ingest
    storage.close_session(session.id, status="closed")
    return session.id


class DynamicNoiseTracker:
    """
    Tracks the background noise floor of an audio stream dynamically
    using an asymmetric envelope follower.
    """

    def __init__(self, initial_noise: float = 0.001):
        self.v_noise = initial_noise

    def update(self, rms: float) -> float:
        if rms < self.v_noise:
            # Noise floor is dropping - adapt quickly (alpha = 0.90)
            self.v_noise = 0.90 * self.v_noise + 0.10 * rms
        else:
            # Loud signal/speech - leak upwards extremely slowly (beta = 0.999)
            self.v_noise = 0.999 * self.v_noise + 0.001 * rms
        return self.v_noise


def _peaks_from_pcm(pcm: bytes, num_peaks: int = 300) -> list[float]:
    """Envelope peaks (max-abs per window) over raw int16 PCM, for UI rendering."""
    import numpy as np

    if not pcm:
        return [0.0] * num_peaks
    samples = np.frombuffer(pcm, dtype=np.int16).astype(np.float32) / 32768.0
    abs_s = np.abs(samples)
    win = max(1, len(abs_s) // num_peaks)
    peaks: list[float] = []
    for i in range(num_peaks):
        start = i * win
        if start >= len(abs_s):
            peaks.append(0.0)
        else:
            end = min(start + win, len(abs_s))
            peaks.append(round(float(abs_s[start:end].max()), 3))
    return peaks


def _simulate_gate(
    chunks: list[tuple[int, bytes]],
    vad: SileroVADHandler,
    noise_tracker: "DynamicNoiseTracker",
    min_speech_bytes: int,
    snr_threshold_db: float,
) -> tuple[list[str], bytes]:
    """
    Run the adaptive SNR + Silero gate over 100ms PCM chunks.

    Returns ``(chunk_states, gated_pcm)`` where ``chunk_states`` is the per-chunk
    label (silence / filtered_backchannel / gated_prefix / speech_streaming) and
    ``gated_pcm`` is the concatenation of the audio that would actually be
    forwarded to Gemini — the buffered prefix that opens each turn plus every
    streamed chunk. This is the single source of truth shared by the timeline
    view and the gated ("Gemini view") audio export.
    """
    import numpy as np

    PREFIX_BYTES = int(16000 * 0.2 * 2)  # 200ms rolling prefix

    speech_buffer = bytearray()
    silence_buffer = bytearray()
    speech_voiced_bytes = 0
    is_streaming = False
    chunk_states: list[str] = []
    gated_pcm = bytearray()

    for _t_offset_ms, pcm in chunks:
        chunk_samples = np.frombuffer(pcm, dtype=np.int16).astype(np.float32) / 32768.0
        rms = (
            float(np.sqrt(np.mean(chunk_samples**2))) if len(chunk_samples) > 0 else 0.0
        )
        v_noise = noise_tracker.update(rms)
        snr_db = 20 * np.log10(rms / max(1e-5, v_noise)) if rms > 0 else -100.0

        events = vad.process(pcm)
        has_start = any(ev["state"] == "start" for ev in events)
        has_end = any(ev["state"] == "end" for ev in events)

        is_above_noise = snr_db >= snr_threshold_db
        if not is_above_noise:
            has_start = False
            if is_streaming:
                has_end = True

        if is_streaming:
            chunk_states.append("speech_streaming")
            gated_pcm.extend(pcm)  # streamed to Gemini
            if has_end:
                is_streaming = False
                speech_voiced_bytes = 0
                speech_buffer.clear()
        else:
            # Gate is closed
            if has_start or len(speech_buffer) > 0:
                if len(speech_buffer) == 0:
                    speech_buffer.extend(silence_buffer)
                    silence_buffer.clear()
                    speech_voiced_bytes = 0

                speech_buffer.extend(pcm)
                # Only above-noise audio earns the turn; silence padding does not
                # (otherwise a short backchannel trailed by silence would open it).
                if is_above_noise:
                    speech_voiced_bytes += len(pcm)
                speech_bytes_only = speech_voiced_bytes

                if speech_bytes_only >= min_speech_bytes:
                    # Gate opens: the whole buffer (prefix + speech) is forwarded.
                    is_streaming = True
                    gated_pcm.extend(speech_buffer)
                    speech_buffer.clear()
                    speech_voiced_bytes = 0
                    chunk_states.append("speech_streaming")
                else:
                    chunk_states.append("gated_prefix")

                if has_end:
                    if not is_streaming:
                        # Short blip filtered out: relabel the buffered tail.
                        num_buffered_chunks = len(speech_buffer) // CHUNK_BYTES
                        for idx in range(
                            len(chunk_states) - num_buffered_chunks, len(chunk_states)
                        ):
                            if 0 <= idx < len(chunk_states):
                                chunk_states[idx] = "filtered_backchannel"
                        speech_voiced_bytes = 0
                        speech_buffer.clear()
                    else:
                        is_streaming = False
                        speech_voiced_bytes = 0
                        speech_buffer.clear()
            else:
                chunk_states.append("silence")
                silence_buffer.extend(pcm)
                if len(silence_buffer) > PREFIX_BYTES:
                    silence_buffer = silence_buffer[-PREFIX_BYTES:]

    return chunk_states, bytes(gated_pcm)


def compute_gated_pcm(
    session_id: str,
    storage: Storage,
    min_speech_ms: int = 400,
    snr_threshold_db: float = 12.0,
) -> tuple[bytes, int]:
    """
    Re-run the gate and return ``(gated_pcm, sample_rate)`` — exactly the audio
    that would reach Gemini for the given params. Used by the gated-audio export.
    """
    session = storage.get_session(session_id)
    if not session:
        raise ValueError(f"Session {session_id} not found")
    chunks = list(storage.iter_user_audio_chunks(session_id))
    vad = SileroVADHandler(
        sampling_rate=16000,
        threshold=0.7,
        min_silence_duration_ms=300,
        speech_pad_ms=100,
    )
    noise_tracker = DynamicNoiseTracker()
    min_bytes = int(16000 * (min_speech_ms / 1000.0) * 2)
    _states, gated_pcm = _simulate_gate(
        chunks, vad, noise_tracker, min_bytes, snr_threshold_db
    )
    return gated_pcm, 16000


def analyze_session_vad(
    session_id: str,
    storage: Storage,
    min_speech_ms: int = 400,
    snr_threshold_db: float = 12.0,
) -> dict[str, Any]:
    """
    Simulates our active VAD gating state machine offline over the session's PCM chunks.
    Also extracts volume envelope peaks for UI waveform rendering.

    Returns a dictionary containing:
      - peaks: list[float]
      - duration_ms: int
      - timeline: list[dict]
    """
    session = storage.get_session(session_id)
    if not session:
        raise ValueError(f"Session {session_id} not found")

    # 1. Load all chunks and reconstruct the waveform for peak extraction
    chunks: list[tuple[int, bytes]] = list(storage.iter_user_audio_chunks(session_id))
    if not chunks:
        return {"peaks": [], "duration_ms": 0, "timeline": []}

    # Convert all chunks back to a single float tensor to compute peaks
    all_pcm = b"".join(chunk[1] for chunk in chunks)
    # Using numpy to decode contiguous PCM and torch to handle math
    import numpy as np

    raw_samples = np.frombuffer(all_pcm, dtype=np.int16).copy()
    samples = torch.from_numpy(raw_samples).float() / 32768.0

    # Extract volume envelope peaks (e.g. 300 points is optimal for UI rendering)
    num_peaks = 300
    peaks = []
    if len(samples) > 0:
        abs_samples = torch.abs(samples)
        window_size = max(1, len(abs_samples) // num_peaks)
        for i in range(num_peaks):
            start = i * window_size
            end = min(start + window_size, len(abs_samples))
            if start >= len(abs_samples):
                peaks.append(0.0)
            else:
                val = float(torch.max(abs_samples[start:end]))
                peaks.append(round(val, 3))
    else:
        peaks = [0.0] * num_peaks

    # 2. Run the offline gate simulation (shared with the gated-audio export so
    # the timeline and the "Gemini view" audio always agree).
    vad = SileroVADHandler(
        sampling_rate=16000,
        threshold=0.7,
        min_silence_duration_ms=300,
        speech_pad_ms=100,
    )
    noise_tracker = DynamicNoiseTracker()
    MIN_SPEECH_DURATION_BYTES = int(16000 * (min_speech_ms / 1000.0) * 2)

    chunk_states, gated_pcm = _simulate_gate(
        chunks, vad, noise_tracker, MIN_SPEECH_DURATION_BYTES, snr_threshold_db
    )

    # 3. Compress the chunk_states list into merged timeline segments
    timeline: list[dict[str, Any]] = []
    if chunk_states:
        current_state = chunk_states[0]
        start_ms = 0
        for i, state in enumerate(chunk_states):
            if state != current_state:
                timeline.append(
                    {
                        "start_ms": start_ms,
                        "end_ms": i * CHUNK_MS,
                        "state": current_state,
                    }
                )
                current_state = state
                start_ms = i * CHUNK_MS
        # Append final segment
        timeline.append(
            {
                "start_ms": start_ms,
                "end_ms": len(chunk_states) * CHUNK_MS,
                "state": current_state,
            }
        )

    duration_ms = len(chunks) * CHUNK_MS
    # Gated ("Gemini view") representation: only the audio that survives the gate.
    gated_duration_ms = int(round(len(gated_pcm) / 2 / 16000 * 1000))
    gated_peaks = _peaks_from_pcm(gated_pcm, num_peaks)
    return {
        "peaks": peaks,
        "duration_ms": duration_ms,
        "timeline": timeline,
        "gated_peaks": gated_peaks,
        "gated_duration_ms": gated_duration_ms,
    }


def denoise_session_audio(session_id: str, storage: Storage) -> str:
    """
    1. Reads all PCM chunks of the given session.
    2. Runs DeepFilterNet noise suppression over the accumulated PCM.
    3. Creates a new session of kind='analysis' (labeled 'Denoised: <original>').
    4. Writes the cleaned PCM chunks in 100ms segments.
    Returns the new session_id.
    """
    if not denoise_available():
        raise RuntimeError("DeepFilterNet noise suppression is not available")

    session = storage.get_session(session_id)
    if not session:
        raise ValueError(f"Session {session_id} not found")

    # Load all user audio chunks
    chunks = list(storage.iter_user_audio_chunks(session_id))
    if not chunks:
        raise ValueError(f"No audio chunks found in session {session_id}")

    # Create DeepFilterNet handler (enabled=True, defaults)
    handler = create_handler(enabled=True)
    if not handler:
        raise RuntimeError("Failed to initialize DeepFilterNet handler")

    # Process all chunks through the denoiser
    cleaned_parts = []
    for _, pcm in chunks:
        cleaned_parts.append(handler.process(pcm))
    cleaned_parts.append(handler.flush())

    cleaned_pcm = b"".join(cleaned_parts)

    # Save as a new analysis session
    new_label = f"Denoised: {session.label or 'Uploaded File'}"
    dummy_config = {"voice": session.voice, "model": session.model}

    new_session = storage.create_session(
        kind="analysis",
        model=session.model,
        voice=session.voice,
        system_prompt="Denoised analysis session",
        tools=[],
        config=dummy_config,
        label=new_label,
    )

    # Slice into 100ms chunks and record
    num_chunks = len(cleaned_pcm) // CHUNK_BYTES
    for i in range(num_chunks):
        start = i * CHUNK_BYTES
        end = start + CHUNK_BYTES
        chunk = cleaned_pcm[start:end]
        t_offset_ms = i * CHUNK_MS

        storage.record_event(
            session_id=new_session.id,
            t_offset_ms=t_offset_ms,
            direction="in",
            type="audio",
            audio_chunk=chunk,
        )

    storage.close_session(new_session.id, status="closed")
    return new_session.id
