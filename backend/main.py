"""
FastAPI entrypoint.

Endpoints:
    GET  /                        live testing UI
    GET  /replay                  replay browser UI
    GET  /api/sessions            list sessions (most recent first)
    GET  /api/sessions/{id}       full session detail (metadata + events)
    GET  /api/sessions/{id}/audio/{which}.wav
                                  WAV download of concatenated user/model audio
    WS   /ws/live                 browser <-> live Gemini session
    WS   /ws/replay/{id}          server-driven replay of session `id`

WebSocket framing:
    Browser -> server:
        binary frame    = raw 16kHz PCM mic chunk
        text frame JSON = {"type": "control", ...}  e.g. {"type":"end_audio"}
                       or {"type":"label", "label":"..."}
                       or {"type":"text", "text":"..."}
                       or {"type":"close"}

    Server -> browser:
        binary frame    = raw model PCM (24kHz) OR original-user PCM during replay
                          (preceded by a JSON event identifying which)
        text frame JSON = events like {"type":"transcript","kind":"output","text":"..."}
                          {"type":"model_audio","bytes":N}
                          {"type":"replay_user_audio","bytes":N}
                          {"type":"interrupt"} {"type":"turn_complete"}
                          {"type":"tool_call",...} {"type":"tool_response",...}
                          {"type":"session_started","session_id":"..."}
                          {"type":"replay_started","new_session_id":"...","original_session_id":"..."}
                          {"type":"error","detail":"..."}

The convention is: every binary audio frame is **immediately preceded** by a
JSON event whose `type` tells the client what to do with the bytes. Browsers
that miss the JSON should ignore the binary frame.
"""

from __future__ import annotations

import asyncio
import contextlib
import io
import json
import logging
import time
import wave
from typing import Any

from fastapi import (
    FastAPI,
    HTTPException,
    Request,
    WebSocket,
    WebSocketDisconnect,
    UploadFile,
    File,
)
from fastapi.responses import JSONResponse, Response
from google import genai
from google.genai import types

from .core.analysis_schemas import CallAnalysis
from .core.config import INPUT_SAMPLE_RATE, OUTPUT_SAMPLE_RATE, Settings, load_settings
from .core.prompts import BANKING_CS_SYSTEM_PROMPT
from .services import deepfilternet, silero_vad
from .services.live_session import LiveSessionRunner
from .services.replay import ReplayEngine
from .services.storage import Storage
from .services.audio_analysis import (
    process_uploaded_audio,
    analyze_session_vad,
    denoise_session_audio,
    compute_gated_pcm,
)

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(name)s | %(message)s",
)
log = logging.getLogger("app")

settings: Settings = load_settings()
storage = Storage(settings)

app = FastAPI(title="Gemini Live — Banking CS w/ Replay")


@app.get("/api/config/default-prompt")
async def api_get_default_prompt() -> JSONResponse:
    return JSONResponse({"system_prompt": BANKING_CS_SYSTEM_PROMPT})


@app.get("/api/config")
async def api_get_config() -> JSONResponse:
    """Non-secret runtime config used to seed the UI (from config.yaml/env)."""
    return JSONResponse(
        {
            "model": settings.model,
            "voice": settings.voice,
            "vad_available": silero_vad.vad_available(),
            "vad": {
                "enabled": settings.vad.enabled,
                "threshold": settings.vad.threshold,
                "minSilenceMs": settings.vad.min_silence_duration_ms,
                "speechPadMs": settings.vad.speech_pad_ms,
                "samplingRate": settings.vad.sampling_rate,
            },
            "denoise_available": deepfilternet.denoise_available(),
            "denoise": {
                "enabled": settings.denoise.enabled,
                "attenLimitDb": settings.denoise.atten_lim_db,
                "postFilter": settings.denoise.post_filter,
            },
        }
    )


# ----------------------- REST -----------------------


@app.get("/api/sessions")
async def api_list_sessions(limit: int = 100) -> JSONResponse:
    sessions = storage.list_sessions(limit=limit)
    return JSONResponse([s.to_dict() for s in sessions])


@app.get("/api/sessions/{session_id}")
async def api_get_session(session_id: str) -> JSONResponse:
    rec = storage.get_session(session_id)
    if rec is None:
        raise HTTPException(404, "session not found")
    events = storage.list_events(session_id)

    analysis_data = None
    analysis_path = storage.session_dir(session_id) / "analysis.json"
    if analysis_path.exists():
        with contextlib.suppress(json.JSONDecodeError):
            analysis_data = json.loads(analysis_path.read_text())

    return JSONResponse(
        {
            "session": rec.to_dict(),
            "events": [e.to_dict() for e in events],
            "analysis": analysis_data,
        }
    )


@app.post("/api/sessions/{session_id}/analyze")
async def api_analyze_session(session_id: str) -> JSONResponse:
    rec = storage.get_session(session_id)
    if rec is None:
        raise HTTPException(404, "session not found")

    events = storage.list_events(session_id)
    transcript_lines = []
    for ev in events:
        if ev.type == "transcript" and ev.payload:
            speaker = "User" if ev.payload.get("kind") == "input" else "Agent"
            transcript_lines.append(f"{speaker}: {ev.payload.get('text')}")
        elif ev.type == "tool_call" and ev.payload:
            name = ev.payload.get("name")
            args = ev.payload.get("args")
            transcript_lines.append(f"[System Tool Call]: {name} with args {args}")
        elif ev.type == "tool_response" and ev.payload:
            name = ev.payload.get("name")
            result = ev.payload.get("result")
            transcript_lines.append(f"[System Tool Response]: {name} returned {result}")

    transcript = "\n".join(transcript_lines)

    prompt = f"""
Please analyze this customer service call transcript.
The agent was supposed to follow these instructions:
{BANKING_CS_SYSTEM_PROMPT}

Did the agent follow instructions? Did it call tools when supposed to?
What issues were observed?
Summarize clearly.

Transcript:
{transcript}
"""
    client = (
        genai.Client(api_key=settings.google_api_key)
        if not settings.google_cloud_project
        else genai.Client(
            vertexai=True,
            project=settings.google_cloud_project,
            location=settings.google_cloud_location,
        )
    )
    response = client.models.generate_content(
        model=settings.analysis_model,
        contents=prompt,
        config=types.GenerateContentConfig(
            response_mime_type="application/json",
            response_schema=CallAnalysis,
        ),
    )

    try:
        analysis_json = json.loads(response.text) if response.text else {}
    except Exception as e:
        log.exception("Failed to parse structured response from Gemini")
        analysis_json = {
            "overall_success": False,
            "summary": "Failed to parse structured output from LLM.",
            "language_profile": {
                "detected_language": "Unknown",
                "detected_dialect": None,
                "code_switching_observed": False,
                "agent_linguistic_alignment": False,
            },
            "dynamics": {
                "user_interruption_count": 0,
                "agent_interruption_count": 0,
                "flow_rating": "unknown",
                "sentiment_progression": "unknown",
            },
            "tools": {
                "evaluations": [],
                "missing_tool_calls": [],
                "correct_sequence": False,
            },
            "compliance": {
                "hallucinations_detected": False,
                "hallucinated_details": [],
                "out_of_scope_handled_correctly": False,
                "safety_guidelines_followed": False,
            },
            "issues_observed": [f"JSON Parse Error: {str(e)}"],
        }

    analysis_path = storage.session_dir(session_id) / "analysis.json"
    analysis_path.write_text(json.dumps(analysis_json))

    return JSONResponse({"analysis": analysis_json})


@app.post("/api/upload-analysis")
async def api_upload_analysis(file: UploadFile = File(...)) -> JSONResponse:
    """Accepts an MP3 or WAV file, decodes/resamples it, and saves it as an analysis session."""
    try:
        file_bytes = await file.read()
        session_id = await asyncio.to_thread(
            process_uploaded_audio,
            file_bytes,
            storage,
            file.filename or "uploaded.mp3",
        )
        return JSONResponse({"session_id": session_id})
    except Exception as e:
        log.exception("Failed to process uploaded audio file")
        raise HTTPException(500, f"Audio processing failed: {str(e)}")


@app.get("/api/session/{session_id}/analysis")
async def api_get_session_analysis(
    session_id: str,
    vad_min_speech_ms: int = 400,
    vad_snr_threshold_db: float = 12.0,
) -> JSONResponse:
    """Simulates the local VAD gating pipeline and extracts audio peaks for rendering."""
    try:
        analysis = await asyncio.to_thread(
            analyze_session_vad,
            session_id,
            storage,
            vad_min_speech_ms,
            vad_snr_threshold_db,
        )
        return JSONResponse(analysis)
    except ValueError as ve:
        raise HTTPException(404, str(ve))
    except Exception as e:
        log.exception("Failed to analyze session VAD")
        raise HTTPException(500, f"Analysis failed: {str(e)}")


@app.post("/api/session/{session_id}/denoise")
async def api_denoise_session(session_id: str) -> JSONResponse:
    """Runs DeepFilterNet offline over the session's audio and returns a new session ID."""
    try:
        new_session_id = await asyncio.to_thread(
            denoise_session_audio,
            session_id,
            storage,
        )
        return JSONResponse({"session_id": new_session_id})
    except RuntimeError as re:
        raise HTTPException(501, str(re))
    except ValueError as ve:
        raise HTTPException(404, str(ve))
    except Exception as e:
        log.exception("Failed to denoise session audio")
        raise HTTPException(500, f"Denoising failed: {str(e)}")


def _ranged_audio_response(
    data: bytes, request: Request, *, media_type: str, filename: str
) -> Response:
    """
    Serve bytes with HTTP Range support so browsers can seek reliably.

    Without `Accept-Ranges`/206 handling, seeking forward into a not-yet-buffered
    region of a streamed WAV makes the browser restart playback from 0. Honoring
    `Range` returns just the requested slice and keeps seeks stable.
    """
    total = len(data)
    headers = {
        "Accept-Ranges": "bytes",
        "Content-Disposition": f'inline; filename="{filename}"',
    }
    range_header = request.headers.get("range")
    if range_header and range_header.strip().lower().startswith("bytes="):
        spec = range_header.split("=", 1)[1].split(",", 1)[0]
        start_s, _, end_s = spec.partition("-")
        try:
            start = int(start_s) if start_s.strip() else 0
            end = int(end_s) if end_s.strip() else total - 1
        except ValueError:
            start, end = 0, total - 1
        start = max(0, start)
        end = min(end, total - 1)
        if total == 0 or start > end:
            return Response(
                status_code=416,
                headers={**headers, "Content-Range": f"bytes */{total}"},
            )
        chunk = data[start : end + 1]
        return Response(
            content=chunk,
            status_code=206,
            media_type=media_type,
            headers={
                **headers,
                "Content-Range": f"bytes {start}-{end}/{total}",
                "Content-Length": str(len(chunk)),
            },
        )
    return Response(
        content=data,
        media_type=media_type,
        headers={**headers, "Content-Length": str(total)},
    )


@app.get("/api/sessions/{session_id}/gated-audio.wav")
async def api_session_gated_audio(
    session_id: str,
    request: Request,
    vad_min_speech_ms: int = 400,
    vad_snr_threshold_db: float = 12.0,
) -> Response:
    """
    The "Gemini view": only the audio that survives the gate — i.e. exactly what
    would be forwarded to the model for the given gating params — as a single WAV.
    """
    rec = storage.get_session(session_id)
    if rec is None:
        raise HTTPException(404, "session not found")
    try:
        pcm, sample_rate = await asyncio.to_thread(
            compute_gated_pcm,
            session_id,
            storage,
            vad_min_speech_ms,
            vad_snr_threshold_db,
        )
    except ValueError as ve:
        raise HTTPException(404, str(ve))
    except Exception as e:
        log.exception("Failed to compute gated audio")
        raise HTTPException(500, f"Gated audio failed: {str(e)}")

    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sample_rate)
        w.writeframes(pcm)
    return _ranged_audio_response(
        buf.getvalue(),
        request,
        media_type="audio/wav",
        filename=f"{session_id}-gated.wav",
    )


@app.get("/api/sessions/{session_id}/audio/{which}.wav")
async def api_session_audio(session_id: str, which: str, request: Request) -> Response:
    """
    Stitch all PCM chunks for a side ('user', 'model', or 'both') into a single WAV
    so the operator can scrub the original conversation in any audio player.
    """
    if which not in {"user", "model", "both"}:
        raise HTTPException(400, "which must be 'user', 'model' or 'both'")
    rec = storage.get_session(session_id)
    if rec is None:
        raise HTTPException(404, "session not found")

    if which == "both":
        # Create a dual channel wav
        events = storage.list_events(session_id, types=["audio"])
        sess_dir = storage.session_dir(session_id)

        # Determine total duration. We'll resample everything to 24000 for
        # simplicity or use max time.
        import numpy as np

        max_time_ms = 0

        # first pass, find max time
        for ev in events:
            if ev.audio_path and ev.audio_bytes:
                rate = INPUT_SAMPLE_RATE if ev.direction == "in" else OUTPUT_SAMPLE_RATE
                samples = ev.audio_bytes // 2
                duration_ms = (samples / rate) * 1000
                end_time = ev.t_offset_ms + duration_ms
                if end_time > max_time_ms:
                    max_time_ms = end_time

        total_samples = int((max_time_ms / 1000) * OUTPUT_SAMPLE_RATE)
        left_channel = np.zeros(total_samples, dtype=np.int16)
        right_channel = np.zeros(total_samples, dtype=np.int16)

        for ev in events:
            if not ev.audio_path or not ev.audio_bytes:
                continue
            raw_bytes = (sess_dir / ev.audio_path).read_bytes()
            chunk_data = np.frombuffer(raw_bytes, dtype=np.int16)

            rate = INPUT_SAMPLE_RATE if ev.direction == "in" else OUTPUT_SAMPLE_RATE
            if rate != OUTPUT_SAMPLE_RATE:
                # simple resampling
                chunk_data = np.interp(
                    np.linspace(
                        0.0, 1.0, int(len(chunk_data) * OUTPUT_SAMPLE_RATE / rate)
                    ),
                    np.linspace(0.0, 1.0, len(chunk_data)),
                    chunk_data,
                ).astype(np.int16)

            start_idx = int((ev.t_offset_ms / 1000) * OUTPUT_SAMPLE_RATE)
            end_idx = start_idx + len(chunk_data)

            # bounds check
            if end_idx > total_samples:
                chunk_data = chunk_data[: total_samples - start_idx]
                end_idx = total_samples

            if ev.direction == "in":
                # user on left
                left_channel[start_idx:end_idx] += chunk_data
            else:
                # model on right
                right_channel[start_idx:end_idx] += chunk_data

        # Interleave
        stereo = np.empty((total_samples * 2,), dtype=np.int16)
        stereo[0::2] = left_channel
        stereo[1::2] = right_channel
        raw = stereo.tobytes()

        buf = io.BytesIO()
        with wave.open(buf, "wb") as w:
            w.setnchannels(2)
            w.setsampwidth(2)
            w.setframerate(OUTPUT_SAMPLE_RATE)
            w.writeframes(raw)

    else:
        sample_rate = INPUT_SAMPLE_RATE if which == "user" else OUTPUT_SAMPLE_RATE
        direction = "in" if which == "user" else "out"

        events = storage.list_events(session_id, types=["audio"])
        sess_dir = storage.session_dir(session_id)
        pcm_parts: list[bytes] = []
        for ev in events:
            if ev.direction != direction or not ev.audio_path:
                continue
            pcm_parts.append((sess_dir / ev.audio_path).read_bytes())
        raw = b"".join(pcm_parts)

        buf = io.BytesIO()
        with wave.open(buf, "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(sample_rate)
            w.writeframes(raw)
    return _ranged_audio_response(
        buf.getvalue(),
        request,
        media_type="audio/wav",
        filename=f"{session_id}-{which}.wav",
    )


# ----------------------- live WebSocket -----------------------


@app.websocket("/ws/live")
async def ws_live(ws: WebSocket) -> None:
    await ws.accept()
    custom_prompt = ws.query_params.get("system_prompt")
    vad_params = _parse_vad_params(ws.query_params)
    denoise_params = _parse_denoise_params(ws.query_params)

    manual_vad = ws.query_params.get("manual_vad") == "1"
    gate_vad = ws.query_params.get("gate_vad", "1") == "1"
    try:
        min_speech_ms = int(ws.query_params.get("vad_min_speech_ms", "400"))
    except (TypeError, ValueError):
        min_speech_ms = 400

    speech_buffer = bytearray()
    silence_buffer = bytearray()
    speech_prefix_len = 0
    is_streaming = False

    # Keep last 200ms of silence as prefix padding (16kHz, 16-bit mono = 32000 bytes/sec)
    PREFIX_BYTES = int(16000 * 0.2 * 2)
    MIN_SPEECH_DURATION_BYTES = int(16000 * (min_speech_ms / 1000.0) * 2)

    custom_tools_str = ws.query_params.get("custom_tools")
    custom_tools = []
    if custom_tools_str:
        try:
            custom_tools = json.loads(custom_tools_str)
        except json.JSONDecodeError:
            log.warning("Failed to decode custom_tools query param")

    runner = LiveSessionRunner(settings=settings, storage=storage, kind="live")
    receive_task: asyncio.Task | None = None
    try:
        record = await runner.start(
            custom_system_prompt=custom_prompt,
            custom_tools=custom_tools,
            manual_vad=manual_vad,
        )
        await ws.send_text(
            json.dumps(
                {
                    "type": "session_started",
                    "session_id": record.id,
                    "model": record.model,
                    "voice": record.voice,
                }
            )
        )

        # Optional client-parity Silero VAD. Loading the model can block, so
        # build the handler off the event loop. Observational only — it does
        # not gate what we forward to Gemini unless gate_vad=1 is set.
        vad = await asyncio.to_thread(silero_vad.create_handler, **vad_params)
        if vad is not None:
            await ws.send_text(
                json.dumps(
                    {"type": "vad_config", "active": True, "config": vad.config()}
                )
            )
        elif vad_params["enabled"]:
            await ws.send_text(
                json.dumps(
                    {
                        "type": "vad_config",
                        "active": False,
                        "detail": silero_vad.import_error() or "unavailable",
                    }
                )
            )

        # Optional DeepFilterNet 3 denoise, applied to mic audio *before* VAD
        # and before forwarding to Gemini. Loading weights can block, so build
        # off the event loop.
        denoiser = await asyncio.to_thread(
            deepfilternet.create_handler, **denoise_params
        )
        if denoiser is not None:
            await ws.send_text(
                json.dumps(
                    {
                        "type": "denoise_config",
                        "active": True,
                        "config": denoiser.config(),
                    }
                )
            )
        elif denoise_params["enabled"]:
            await ws.send_text(
                json.dumps(
                    {
                        "type": "denoise_config",
                        "active": False,
                        "detail": deepfilternet.import_error() or "unavailable",
                    }
                )
            )

        async def on_event(payload: dict[str, Any], audio: bytes | None) -> None:
            try:
                await ws.send_text(json.dumps(payload))
                if audio is not None:
                    await ws.send_bytes(audio)
            except Exception:
                # Browser likely disconnected; let the recv loop notice too.
                pass

        receive_task = asyncio.create_task(
            runner.run_receive_loop(on_event), name=f"live-recv-{record.id}"
        )

        # Pump the browser side. `last_perf` throttles latency telemetry so the
        # browser isn't flooded with one perf event per tiny mic chunk.
        last_perf = 0.0
        while True:
            msg = await ws.receive()
            if msg["type"] == "websocket.disconnect":
                break
            if "bytes" in msg and msg["bytes"] is not None:
                pcm = msg["bytes"]
                perf: dict[str, Any] = {}
                # Denoise first so both Gemini and Silero see the cleaned audio.
                # May return empty while the denoiser buffers a full window — in
                # that case there's nothing to forward yet, so skip the chunk.
                if denoiser is not None:
                    pcm, denoise_ms = await _denoise_chunk(denoiser, msg["bytes"])
                    if not pcm:
                        continue
                    perf["denoise_ms"] = round(denoise_ms, 1)

                # Run VAD if available
                vad_events = []
                if vad is not None:
                    t0 = time.perf_counter()
                    try:
                        vad_events = await asyncio.to_thread(vad.process, pcm)
                    except Exception:
                        log.exception("Silero VAD processing failed")
                    perf["vad_ms"] = round((time.perf_counter() - t0) * 1000, 1)

                    # Forward VAD transitions to browser UI
                    for ev in vad_events:
                        with contextlib.suppress(Exception):
                            await ws.send_text(json.dumps({"type": "vad", **ev}))

                # Gating logic
                if gate_vad and vad is not None:
                    has_start = any(ev["state"] == "start" for ev in vad_events)
                    has_end = any(ev["state"] == "end" for ev in vad_events)

                    if is_streaming:
                        # Gate is open, stream audio immediately
                        await runner.send_user_audio(pcm)
                        if has_end:
                            # Speech ended, close gate
                            is_streaming = False
                            speech_prefix_len = 0
                            speech_buffer.clear()
                            if manual_vad:
                                await runner.send_user_activity_end()
                    else:
                        # Gate is closed
                        # If we have a start event or are currently buffering speech
                        if has_start or len(speech_buffer) > 0:
                            if len(speech_buffer) == 0:
                                # Prepend the rolling silence prefix to prevent chopped start
                                speech_prefix_len = len(silence_buffer)
                                speech_buffer.extend(silence_buffer)
                                silence_buffer.clear()

                            speech_buffer.extend(pcm)
                            speech_bytes_only = len(speech_buffer) - speech_prefix_len

                            if speech_bytes_only >= MIN_SPEECH_DURATION_BYTES:
                                # Open the gate!
                                if manual_vad:
                                    await runner.send_user_activity_start()
                                await runner.send_user_audio(bytes(speech_buffer))
                                is_streaming = True
                                speech_buffer.clear()
                                speech_prefix_len = 0

                            # If speech ends before the gate opens (or if both start and end happen)
                            if has_end:
                                # If we didn't open the gate, it's a short filler/backchannel
                                if not is_streaming:
                                    elapsed_ms = (speech_bytes_only / 32000.0) * 1000.0
                                    log.info(
                                        "Filtered short backchannel/noise of duration %.1f ms",
                                        elapsed_ms,
                                    )
                                    speech_prefix_len = 0
                                    speech_buffer.clear()
                                else:
                                    # Gate was opened, but speech ended in the same chunk
                                    is_streaming = False
                                    speech_prefix_len = 0
                                    speech_buffer.clear()
                                    if manual_vad:
                                        await runner.send_user_activity_end()
                        else:
                            # Not speaking, maintain rolling silence prefix
                            silence_buffer.extend(pcm)
                            if len(silence_buffer) > PREFIX_BYTES:
                                silence_buffer = silence_buffer[-PREFIX_BYTES:]
                else:
                    # Gating disabled, stream unconditionally
                    await runner.send_user_audio(pcm)

                now = time.perf_counter()
                if perf and now - last_perf > 0.1:
                    last_perf = now
                    with contextlib.suppress(Exception):
                        await ws.send_text(json.dumps({"type": "perf", **perf}))
            elif "text" in msg and msg["text"] is not None:
                await _handle_browser_control(msg["text"], runner, ws)

    except WebSocketDisconnect:
        log.info("Live websocket disconnected")
    except Exception:
        log.exception("Live websocket error")
        with contextlib.suppress(Exception):
            await ws.send_text(json.dumps({"type": "error", "detail": "internal"}))
    finally:
        if receive_task is not None:
            receive_task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await receive_task
        await runner.close()
        with contextlib.suppress(Exception):
            await ws.close()


# ----------------------- replay WebSocket -----------------------


@app.websocket("/ws/replay/{session_id}")
async def ws_replay(ws: WebSocket, session_id: str) -> None:
    await ws.accept()
    if storage.get_session(session_id) is None:
        await ws.send_text(json.dumps({"type": "error", "detail": "session not found"}))
        await ws.close()
        return

    # Mode is selected by the browser via ?mode=realtime|turn_aligned.
    # Default to turn_aligned because it's robust to silence drift, which is
    # what most prompt-regression workflows want.
    mode = (ws.query_params.get("mode") or "turn_aligned").strip().lower()
    if mode not in {"realtime", "turn_aligned"}:
        await ws.send_text(json.dumps({"type": "error", "detail": f"bad mode: {mode}"}))
        await ws.close()
        return

    async def on_event(payload: dict[str, Any], audio: bytes | None) -> None:
        try:
            await ws.send_text(json.dumps(payload))
            if audio is not None:
                await ws.send_bytes(audio)
        except Exception:
            pass

    engine = ReplayEngine(
        settings=settings,
        storage=storage,
        original_session_id=session_id,
        on_event=on_event,
        mode=mode,
    )

    run_task = asyncio.create_task(engine.run(), name=f"replay-{session_id}")

    # Watch the websocket for an early-cancel control message while replay runs.
    try:
        while not run_task.done():
            try:
                msg = await asyncio.wait_for(ws.receive(), timeout=0.5)
            except TimeoutError:
                continue
            if msg["type"] == "websocket.disconnect":
                break
            if "text" in msg and msg["text"]:
                try:
                    data = json.loads(msg["text"])
                except json.JSONDecodeError:
                    continue
                if data.get("type") == "cancel":
                    await engine.stop()
                    break
    except WebSocketDisconnect:
        await engine.stop()
    except Exception:
        log.exception("Replay websocket error")
        await engine.stop()
    finally:
        if not run_task.done():
            run_task.cancel()
        with contextlib.suppress(asyncio.CancelledError, Exception):
            await run_task
        with contextlib.suppress(Exception):
            await ws.close()


# ----------------------- VAD helpers -----------------------


def _parse_vad_params(query: Any) -> dict[str, Any]:
    """Read Silero VAD params off the WS query string, clamped to safe ranges."""

    def _flt(name: str, default: float, lo: float, hi: float) -> float:
        try:
            return max(lo, min(hi, float(query.get(name, default))))
        except (TypeError, ValueError):
            return default

    def _int(name: str, default: int, lo: int, hi: int) -> int:
        try:
            return max(lo, min(hi, int(float(query.get(name, default)))))
        except (TypeError, ValueError):
            return default

    # config.yaml/env supply the defaults; the UI overrides per-session via query.
    defaults = settings.vad
    vad_q = query.get("vad")
    return {
        "enabled": defaults.enabled if vad_q is None else vad_q == "1",
        "sampling_rate": defaults.sampling_rate,
        "threshold": _flt("vad_threshold", defaults.threshold, 0.0, 1.0),
        "min_silence_duration_ms": _int(
            "vad_min_silence_ms", defaults.min_silence_duration_ms, 0, 5000
        ),
        "speech_pad_ms": _int("vad_speech_pad_ms", defaults.speech_pad_ms, 0, 1000),
    }


async def _run_vad(
    vad: silero_vad.SileroVADHandler,
    pcm: bytes,
    runner: LiveSessionRunner,
    ws: WebSocket,
) -> float:
    """
    Run VAD on a chunk off-thread; forward + persist any transitions.

    Returns the VAD *compute* time in ms (the model call only — excludes the
    websocket send / persistence that follow).
    """
    t0 = time.perf_counter()
    try:
        events = await asyncio.to_thread(vad.process, pcm)
    except Exception:
        log.exception("Silero VAD processing failed")
        return (time.perf_counter() - t0) * 1000
    elapsed_ms = (time.perf_counter() - t0) * 1000
    for ev in events:
        with contextlib.suppress(Exception):
            await ws.send_text(json.dumps({"type": "vad", **ev}))
        await runner.record_vad(ev)
    return elapsed_ms


# ----------------------- denoise helpers -----------------------


def _parse_denoise_params(query: Any) -> dict[str, Any]:
    """Read DeepFilterNet params off the WS query string, clamped to safe ranges."""
    defaults = settings.denoise

    def _flt(name: str, default: float, lo: float, hi: float) -> float:
        try:
            return max(lo, min(hi, float(query.get(name, default))))
        except (TypeError, ValueError):
            return default

    denoise_q = query.get("denoise")
    return {
        "enabled": defaults.enabled if denoise_q is None else denoise_q == "1",
        "sampling_rate": INPUT_SAMPLE_RATE,
        "atten_lim_db": _flt("denoise_atten_db", defaults.atten_lim_db, 0.0, 100.0),
        "post_filter": (
            defaults.post_filter
            if query.get("denoise_post_filter") is None
            else query.get("denoise_post_filter") == "1"
        ),
    }


async def _denoise_chunk(
    denoiser: deepfilternet.DeepFilterNetHandler, pcm: bytes
) -> tuple[bytes, float]:
    """
    Enhance a mic chunk off-thread; fall back to the original on failure.

    Returns (cleaned_pcm, elapsed_ms). The cleaned PCM may be empty while the
    denoiser is still buffering a full window.
    """
    t0 = time.perf_counter()
    try:
        out = await asyncio.to_thread(denoiser.process, pcm)
    except Exception:
        log.exception("DeepFilterNet processing failed; passing audio through")
        out = pcm
    return out, (time.perf_counter() - t0) * 1000


# ----------------------- control message handling -----------------------


async def _handle_browser_control(
    text: str, runner: LiveSessionRunner, ws: WebSocket
) -> None:
    try:
        data = json.loads(text)
    except json.JSONDecodeError:
        return
    typ = data.get("type")
    if typ == "end_audio":
        await runner.end_user_audio()
    elif typ == "text":
        await runner.end_user_audio()
        await runner.send_user_text(str(data.get("text", "")))
    elif typ == "label":
        label = str(data.get("label", "")).strip()
        if label:
            storage.update_label(runner.record.id, label)
    elif typ == "close":
        await runner.close()
        with contextlib.suppress(Exception):
            await ws.close()


# ----------------------- shutdown -----------------------


@app.on_event("shutdown")
async def on_shutdown() -> None:
    storage.close()
