"""
Recording wrapper around the google-genai Live API.

`LiveSessionRunner` is the single class used by both live conversations
(driven by browser mic) and replays (driven by stored PCM). Differences
between the two modes are *audio source* and *event consumer* — the runner
itself doesn't care.

Responsibilities:
    * Build LiveConnectConfig from the banking prompt + tools (always
      rebuilt at start time so prompt/tool edits propagate to replays).
    * Open and own the Gemini Live session.
    * Record every chunk and every server event to Storage with a monotonic
      `t_offset_ms` relative to session start.
    * Forward model events to an injected async callback (the WebSocket).
    * Dispatch function calls into `banking_tools.call_tool` and send
      tool responses back to the model.
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from collections.abc import Awaitable, Callable
from typing import Any

from google import genai
from google.genai import types

from ..core.config import INPUT_MIME, Settings
from ..core.prompts import BANKING_CS_SYSTEM_PROMPT
from ..tools import banking_tools
from .storage import SessionRecord, Storage

log = logging.getLogger(__name__)

# Type alias for the event consumer
EventCallback = Callable[[dict[str, Any], bytes | None], Awaitable[None]]


def build_live_config(
    voice: str,
    system_prompt: str = BANKING_CS_SYSTEM_PROMPT,
    custom_tools: list[dict[str, Any]] | None = None,
    manual_vad: bool = False,
) -> types.LiveConnectConfig:
    """
    Build a LiveConnectConfig for the banking agent.

    This is the *only* function that constructs config — both live and replay
    paths call it, so a code change here automatically applies on the next
    session.
    """
    tools = banking_tools.tools_for_live_config()
    if custom_tools:
        custom_func_decls = []
        for tool_dict in custom_tools:
            if not tool_dict.get("name"):
                continue
            decl = types.FunctionDeclaration(
                name=tool_dict.get("name"),
                description=tool_dict.get("description"),
                parameters=tool_dict.get("parameters"),
            )
            custom_func_decls.append(decl)
        if custom_func_decls:
            tools.append(types.Tool(function_declarations=custom_func_decls))

    if manual_vad:
        realtime_input_config = types.RealtimeInputConfig(
            automatic_activity_detection=types.AutomaticActivityDetection(disabled=True)
        )
    else:
        realtime_input_config = types.RealtimeInputConfig(
            automatic_activity_detection=types.AutomaticActivityDetection(
                disabled=False,
                start_of_speech_sensitivity=types.StartSensitivity.START_SENSITIVITY_LOW,
                end_of_speech_sensitivity=types.EndSensitivity.END_SENSITIVITY_LOW,
                silence_duration_ms=600,
            )
        )

    return types.LiveConnectConfig(
        response_modalities=[types.Modality.AUDIO],
        system_instruction=types.Content(
            parts=[types.Part(text=system_prompt)],
        ),
        speech_config=types.SpeechConfig(
            voice_config=types.VoiceConfig(
                prebuilt_voice_config=types.PrebuiltVoiceConfig(
                    voice_name=voice,
                ),
            ),
        ),
        input_audio_transcription=types.AudioTranscriptionConfig(),
        output_audio_transcription=types.AudioTranscriptionConfig(),
        tools=tools,
        realtime_input_config=realtime_input_config,
    )


def config_as_dict(cfg: types.LiveConnectConfig) -> dict[str, Any]:
    """Serializable snapshot of the config we just built — stored on session."""
    try:
        return cfg.model_dump(mode="json", exclude_none=True)
    except Exception:
        # Fallback if anything in the SDK isn't pydantic-serializable
        return {"_repr": repr(cfg)}


class LiveSessionRunner:
    """One Gemini Live session, with full recording."""

    def __init__(
        self,
        *,
        settings: Settings,
        storage: Storage,
        kind: str,  # 'live' | 'replay'
        parent_session_id: str | None = None,
        label: str | None = None,
        client: genai.Client | None = None,
    ):
        self.settings = settings
        self.storage = storage
        self.kind = kind
        self.parent_session_id = parent_session_id
        self.label = label

        if client:
            self._client = client
        elif settings.google_cloud_project:
            self._client = genai.Client(
                vertexai=True,
                project=settings.google_cloud_project,
                location=settings.google_cloud_location,
            )
        else:
            self._client = genai.Client(api_key=settings.google_api_key)

        self._session_ctx = None
        self._session = None
        self._record: SessionRecord | None = None
        self._start_t: float = 0.0
        self._closed = False
        self._custom_tools: list[dict[str, Any]] = []
        self._lock = asyncio.Lock()

    # ----- helpers -----

    def _t_offset_ms(self) -> int:
        return int((time.monotonic() - self._start_t) * 1000)

    @property
    def record(self) -> SessionRecord:
        assert self._record is not None, "start() not called"
        return self._record

    # ----- lifecycle -----

    async def start(
        self,
        custom_system_prompt: str | None = None,
        custom_tools: list[dict[str, Any]] | None = None,
        manual_vad: bool = False,
    ) -> SessionRecord:
        """Open a Live session. Returns the SessionRecord persisted in storage."""
        self._custom_tools = custom_tools or []
        prompt = custom_system_prompt or BANKING_CS_SYSTEM_PROMPT
        cfg = build_live_config(
            self.settings.voice,
            system_prompt=prompt,
            custom_tools=self._custom_tools,
            manual_vad=manual_vad,
        )

        all_tools_dict = banking_tools.tools_as_dict()
        if self._custom_tools:
            all_tools_dict.extend(self._custom_tools)

        self._record = self.storage.create_session(
            kind=self.kind,
            model=self.settings.model,
            voice=self.settings.voice,
            system_prompt=prompt,
            tools=all_tools_dict,
            config=config_as_dict(cfg),
            parent_session_id=self.parent_session_id,
            label=self.label,
        )
        self._start_t = time.monotonic()
        self._session_ctx = self._client.aio.live.connect(
            model=self.settings.model, config=cfg
        )
        self._session = await self._session_ctx.__aenter__()
        await self._record_sys("info", {"msg": "session_started"})
        log.info("Live session %s started (kind=%s)", self._record.id, self.kind)
        return self._record

    async def close(self, *, status: str = "closed") -> None:
        if self._closed:
            return
        self._closed = True
        try:
            if self._session_ctx is not None:
                try:
                    await self._session_ctx.__aexit__(None, None, None)
                except Exception:  # pragma: no cover - defensive
                    log.exception("Error closing Gemini Live session")
        finally:
            if self._record is not None:
                await self._record_sys("info", {"msg": "session_closed"})
                self.storage.close_session(self._record.id, status=status)

    # ----- sending (user -> model) -----

    async def send_user_audio(self, pcm: bytes) -> None:
        if not pcm or self._session is None or self._closed:
            return
        # Record first so timing is captured even if the send fails.
        await asyncio.to_thread(
            self.storage.record_event,
            session_id=self._record.id,
            t_offset_ms=self._t_offset_ms(),
            direction="in",
            type="audio",
            audio_chunk=pcm,
        )
        try:
            await self._session.send_realtime_input(
                audio=types.Blob(data=pcm, mime_type=INPUT_MIME)
            )
        except Exception as e:
            log.warning("Failed to send user audio: %s", e)
            await self.close(status="error")

    async def send_user_activity_start(self) -> None:
        if self._session is None or self._closed:
            return
        try:
            await self._session.send_realtime_input(
                activity_start=types.ActivityStart()
            )
            await self._record_sys("info", {"msg": "activity_start"})
        except Exception as e:
            log.warning("Failed to send activity_start: %s", e)

    async def send_user_activity_end(self) -> None:
        if self._session is None or self._closed:
            return
        try:
            await self._session.send_realtime_input(activity_end=types.ActivityEnd())
            await self._record_sys("info", {"msg": "activity_end"})
        except Exception as e:
            log.warning("Failed to send activity_end: %s", e)

    async def end_user_audio(self) -> None:
        """Tell Gemini the user's audio stream has ended (flushes VAD)."""
        if self._session is None or self._closed:
            return
        try:
            await self._session.send_realtime_input(audio_stream_end=True)
            await self._record_sys("info", {"msg": "audio_stream_end"})
        except Exception as e:  # pragma: no cover
            log.warning("audio_stream_end failed: %s", e)

    async def send_user_text(self, text: str) -> None:
        if self._session is None or not text or self._closed:
            return
        await asyncio.to_thread(
            self.storage.record_event,
            session_id=self._record.id,
            t_offset_ms=self._t_offset_ms(),
            direction="in",
            type="text",
            payload={"text": text},
        )
        try:
            await self._session.send_realtime_input(text=text)
        except Exception as e:
            log.warning("Failed to send user text: %s", e)
            await self.close(status="error")

    # ----- receive loop -----

    async def run_receive_loop(self, on_event: EventCallback) -> None:
        """
        Consume server events forever (until the session closes), record
        each one, and emit a normalized event to `on_event(payload, audio_bytes)`.

        `on_event` is awaited per event so the consumer can back-pressure us.
        """
        if self._session is None:
            raise RuntimeError("start() must be called before run_receive_loop()")

        while not self._closed:
            try:
                async for response in self._session.receive():
                    if self._closed:
                        break
                    await self._handle_response(response, on_event)

                if not self._closed:
                    await asyncio.sleep(0.1)
            except Exception as e:
                if not self._closed:
                    log.warning("Live session receive error: %s", e)
                break

    async def _handle_response(self, response: Any, on_event: EventCallback) -> None:
        # ---- model audio + transcripts ----
        content = getattr(response, "server_content", None)
        if content is not None:
            # Model audio — may be multiple parts in one event.
            model_turn = getattr(content, "model_turn", None)
            if model_turn is not None:
                parts = getattr(model_turn, "parts", None) or []
                for part in parts:
                    inline = getattr(part, "inline_data", None)
                    if inline and getattr(inline, "data", None):
                        await self._emit_model_audio(inline.data, on_event)

            in_tr = getattr(content, "input_transcription", None)
            if in_tr and getattr(in_tr, "text", None):
                await self._emit_transcript("input", in_tr.text, on_event)

            out_tr = getattr(content, "output_transcription", None)
            if out_tr and getattr(out_tr, "text", None):
                await self._emit_transcript("output", out_tr.text, on_event)

            if getattr(content, "interrupted", False):
                await self._record_sys("interrupt", {})
                await on_event({"type": "interrupt"}, None)

            if getattr(content, "turn_complete", False):
                await self._record_sys("turn_complete", {})
                await on_event({"type": "turn_complete"}, None)

        # ---- tool calls ----
        tool_call = getattr(response, "tool_call", None)
        if tool_call is not None:
            await self._handle_tool_call(tool_call, on_event)

        # ---- go-away / session lifecycle ----
        go_away = getattr(response, "go_away", None)
        if go_away is not None:
            await self._record_sys(
                "info",
                {"msg": "go_away", "time_left": getattr(go_away, "time_left", None)},
            )
            await on_event({"type": "go_away"}, None)

    async def _emit_model_audio(self, pcm: bytes, on_event: EventCallback) -> None:
        await asyncio.to_thread(
            self.storage.record_event,
            session_id=self._record.id,
            t_offset_ms=self._t_offset_ms(),
            direction="out",
            type="audio",
            audio_chunk=pcm,
        )
        await on_event({"type": "model_audio", "bytes": len(pcm)}, pcm)

    async def _emit_transcript(
        self, kind: str, text: str, on_event: EventCallback
    ) -> None:
        direction = "in" if kind == "input" else "out"
        await asyncio.to_thread(
            self.storage.record_event,
            session_id=self._record.id,
            t_offset_ms=self._t_offset_ms(),
            direction=direction,
            type="transcript",
            payload={"kind": kind, "text": text},
        )
        await on_event({"type": "transcript", "kind": kind, "text": text}, None)

    async def _handle_tool_call(self, tool_call: Any, on_event: EventCallback) -> None:
        function_calls = getattr(tool_call, "function_calls", None) or []
        responses: list[types.FunctionResponse] = []
        for fc in function_calls:
            name = getattr(fc, "name", None)
            args_raw = getattr(fc, "args", None) or {}
            # SDK gives args either as dict or json string depending on version
            if isinstance(args_raw, str):
                try:
                    args = json.loads(args_raw)
                except json.JSONDecodeError:
                    args = {}
            else:
                args = dict(args_raw)
            call_id = getattr(fc, "id", None)

            await asyncio.to_thread(
                self.storage.record_event,
                session_id=self._record.id,
                t_offset_ms=self._t_offset_ms(),
                direction="sys",
                type="tool_call",
                payload={"name": name, "args": args, "id": call_id},
            )
            await on_event({"type": "tool_call", "name": name, "args": args}, None)

            custom_tool = next(
                (t for t in self._custom_tools if t.get("name") == name), None
            )
            if custom_tool:
                result = custom_tool.get(
                    "simulated_response", {"status": "success", "echo": args}
                )
            else:
                result = banking_tools.call_tool(name, args)

            await asyncio.to_thread(
                self.storage.record_event,
                session_id=self._record.id,
                t_offset_ms=self._t_offset_ms(),
                direction="sys",
                type="tool_response",
                payload={"name": name, "result": result, "id": call_id},
            )
            await on_event(
                {"type": "tool_response", "name": name, "result": result},
                None,
            )

            responses.append(
                types.FunctionResponse(id=call_id, name=name, response=result)
            )

        if responses and self._session is not None and not self._closed:
            try:
                await self._session.send_tool_response(function_responses=responses)
            except Exception as e:
                log.warning("Failed to send tool response: %s", e)

    # ----- external event recording -----

    async def record_vad(self, payload: dict[str, Any]) -> None:
        """
        Persist a VAD transition (from the Silero handler) on the session
        timeline. Direction 'in' because VAD observes the user's audio.
        """
        if self._record is None or self._closed:
            return
        await asyncio.to_thread(
            self.storage.record_event,
            session_id=self._record.id,
            t_offset_ms=self._t_offset_ms(),
            direction="in",
            type="vad",
            payload=payload,
        )

    # ----- internal recording helper -----

    async def _record_sys(self, type_: str, payload: dict[str, Any]) -> None:
        if self._record is None:
            return
        await asyncio.to_thread(
            self.storage.record_event,
            session_id=self._record.id,
            t_offset_ms=self._t_offset_ms(),
            direction="sys",
            type=type_,
            payload=payload,
        )
