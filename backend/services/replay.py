"""
Replay engine.

Two modes:

* `realtime` - stream every recorded user chunk back at original wall-clock
  cadence. Faithful to the original timing (preserves interruptions, exact
  inter-chunk gaps) but vulnerable to *silence drift*: when the new model's
  response duration differs from the original, subsequent user chunks
  arrive at the wrong place in the new conversation.

* `turn_aligned` - segment the original user audio into discrete user
  *turns* using energy-based VAD, drop the silences that occurred while
  the model was speaking, send each turn at original intra-turn cadence,
  then *wait for the new session's `turn_complete`* before sending the
  next user turn. Decouples replay pacing from new-response duration.
  Loses faithful reproduction of true barge-in interruptions.

The mode is chosen per replay run.

Whichever mode is used, the new conversation is itself recorded as a new
session with `parent_session_id` set, so replays are themselves replayable
and can be diffed.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import time
from typing import Any

from ..core.config import INPUT_SAMPLE_RATE, Settings
from ..utils.turn_segmenter import Turn, segment_turns, summarize
from .live_session import EventCallback, LiveSessionRunner
from .storage import Storage

log = logging.getLogger(__name__)


# Hard cap on how long we'll wait for the new model to emit turn_complete
# after we send audio_stream_end for a user turn. Defensive: a stuck model
# shouldn't block the whole replay forever.
TURN_COMPLETE_TIMEOUT_S = 30.0

# Wait at the very end (after the last user turn) for the model to finish.
FINAL_TURN_TIMEOUT_S = 45.0


class ReplayEngine:
    """
    Drives a single replay run.

    Parameters
    ----------
    settings, storage         shared infra
    original_session_id       session being replayed
    on_event                  async callback that receives every event +
                              optional binary audio (forwarded to the browser)
    mode                      'realtime' | 'turn_aligned' (default)
    label                     human label for the new session
    """

    def __init__(
        self,
        *,
        settings: Settings,
        storage: Storage,
        original_session_id: str,
        on_event: EventCallback,
        mode: str = "turn_aligned",
        label: str | None = None,
    ):
        if mode not in {"realtime", "turn_aligned"}:
            raise ValueError(f"unknown replay mode: {mode!r}")
        self.settings = settings
        self.storage = storage
        self.original_session_id = original_session_id
        self.mode = mode
        self.label = label or f"replay-{mode}-of:{original_session_id[:8]}"
        self._user_on_event = on_event
        self._runner: LiveSessionRunner | None = None
        self._stopping = asyncio.Event()
        # Set every time the *new* session emits turn_complete. Used in
        # turn_aligned mode to gate sending of the next user turn.
        self._turn_complete = asyncio.Event()

    # ------------------------------------------------------------------
    # control
    # ------------------------------------------------------------------
    async def stop(self) -> None:
        self._stopping.set()
        self._turn_complete.set()  # unblock any pending wait
        if self._runner is not None:
            await self._runner.close()

    # ------------------------------------------------------------------
    # main entry
    # ------------------------------------------------------------------
    async def run(self) -> str:
        """Drive the replay end-to-end. Returns the new session ID."""
        original = self.storage.get_session(self.original_session_id)
        if original is None:
            raise ValueError(f"original session {self.original_session_id} not found")

        # Load the raw user audio chunks (small PCM files; cheap to load all).
        raw_chunks: list[tuple[int, bytes]] = list(
            self.storage.iter_user_audio_chunks(self.original_session_id)
        )
        if not raw_chunks:
            raise ValueError(
                f"original session {self.original_session_id} has no user audio"
            )

        # Open the new Live session (always with current config - that's the
        # whole point of replay).
        self._runner = LiveSessionRunner(
            settings=self.settings,
            storage=self.storage,
            kind="replay",
            parent_session_id=self.original_session_id,
            label=self.label,
        )
        new_record = await self._runner.start()

        # Build a per-mode plan (and tell the browser about it).
        if self.mode == "turn_aligned":
            turns = segment_turns(raw_chunks, sample_rate=INPUT_SAMPLE_RATE)
            plan_summary = summarize(turns)
            await self._emit_to_browser(
                {
                    "type": "replay_plan",
                    "mode": self.mode,
                    "plan": plan_summary,
                },
                None,
            )
            if not turns:
                # Nothing detected as speech; degrade to real-time so user
                # at least hears the original recording.
                log.info("turn_aligned: no speech detected; falling back to realtime")
                await self._emit_to_browser(
                    {
                        "type": "info",
                        "msg": "no speech detected; falling back to realtime mode",
                    },
                    None,
                )
                send_coro = self._send_realtime(raw_chunks)
            else:
                send_coro = self._send_turn_aligned(turns)
        else:
            await self._emit_to_browser(
                {
                    "type": "replay_plan",
                    "mode": self.mode,
                    "plan": {
                        "chunk_count": len(raw_chunks),
                        "duration_ms": raw_chunks[-1][0] - raw_chunks[0][0],
                    },
                },
                None,
            )
            send_coro = self._send_realtime(raw_chunks)

        await self._emit_to_browser(
            {
                "type": "replay_started",
                "new_session_id": new_record.id,
                "original_session_id": self.original_session_id,
                "mode": self.mode,
            },
            None,
        )

        # Run sender + receiver concurrently. The receiver is wrapped so
        # we can observe `turn_complete` ourselves.
        receive_task = asyncio.create_task(
            self._runner.run_receive_loop(self._intercepting_on_event),
            name=f"replay-recv-{new_record.id}",
        )
        send_task = asyncio.create_task(send_coro, name=f"replay-send-{new_record.id}")

        try:
            await send_task

            # Flush any trailing audio and let the model produce a final
            # response before we tear down.
            await self._runner.end_user_audio()
            try:
                await asyncio.wait_for(
                    self._wait_final_or_receive_close(receive_task),
                    timeout=FINAL_TURN_TIMEOUT_S,
                )
            except TimeoutError:
                log.info("Replay receive loop timed out after final user turn")
        finally:
            receive_task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await receive_task
            await self._runner.close()
            await self._emit_to_browser({"type": "replay_finished"}, None)

        return new_record.id

    # ------------------------------------------------------------------
    # event interception (so we can see new-session turn_complete)
    # ------------------------------------------------------------------
    async def _intercepting_on_event(
        self, payload: dict[str, Any], audio: bytes | None
    ) -> None:
        """
        Wraps the user's `on_event`: forward everything to the browser, AND
        notice when the new session emits `turn_complete` so the turn_aligned
        sender can advance.
        """
        if payload.get("type") == "turn_complete":
            self._turn_complete.set()
        # Always forward to the browser.
        await self._user_on_event(payload, audio)

    async def _emit_to_browser(
        self, payload: dict[str, Any], audio: bytes | None
    ) -> None:
        try:
            await self._user_on_event(payload, audio)
        except Exception:  # pragma: no cover - connection likely dead
            log.exception("on_event raised")

    # ------------------------------------------------------------------
    # sender - realtime
    # ------------------------------------------------------------------
    async def _send_realtime(self, chunks: list[tuple[int, bytes]]) -> None:
        """Send every recorded chunk at original wall-clock cadence."""
        assert self._runner is not None
        start = time.monotonic()
        first_offset = chunks[0][0]
        for t_offset_ms, pcm in chunks:
            if self._stopping.is_set():
                return
            target = start + max(0.0, (t_offset_ms - first_offset) / 1000.0)
            await self._sleep_until(target)
            if self._stopping.is_set():
                return
            await self._emit_to_browser(
                {"type": "replay_user_audio", "bytes": len(pcm)}, pcm
            )
            await self._runner.send_user_audio(pcm)

    # ------------------------------------------------------------------
    # sender - turn-aligned
    # ------------------------------------------------------------------
    async def _send_turn_aligned(self, turns: list[Turn]) -> None:
        """
        For each detected user turn:
            1. Stream chunks at original intra-turn cadence.
            2. Send audio_stream_end to commit the turn.
            3. Wait for the *new* session's turn_complete (with timeout).
            4. Move to the next turn.
        """
        assert self._runner is not None

        for turn in turns:
            if self._stopping.is_set():
                return

            await self._emit_to_browser(
                {
                    "type": "replay_turn_started",
                    "turn_index": turn.index,
                    "turn_count": len(turns),
                    "start_ms": turn.start_ms,
                    "end_ms": turn.end_ms,
                    "duration_ms": turn.duration_ms,
                    "chunk_count": len(turn.chunks),
                },
                None,
            )

            # Reset the "saw turn_complete" flag *before* sending so we don't
            # accept a stale completion from the previous turn.
            self._turn_complete.clear()

            # Stream this turn's chunks at original intra-turn cadence.
            turn_start_wall = time.monotonic()
            first_offset = turn.chunks[0][0]
            for t_offset_ms, pcm in turn.chunks:
                if self._stopping.is_set():
                    return
                target = turn_start_wall + max(
                    0.0, (t_offset_ms - first_offset) / 1000.0
                )
                await self._sleep_until(target)
                if self._stopping.is_set():
                    return
                await self._emit_to_browser(
                    {"type": "replay_user_audio", "bytes": len(pcm)}, pcm
                )
                await self._runner.send_user_audio(pcm)

            # Commit the turn so VAD doesn't dawdle waiting for more audio.
            await self._runner.end_user_audio()

            # Wait until the new session finishes its response (or we time out).
            await self._emit_to_browser(
                {
                    "type": "replay_awaiting_model",
                    "turn_index": turn.index,
                },
                None,
            )
            try:
                await asyncio.wait_for(
                    self._turn_complete.wait(), timeout=TURN_COMPLETE_TIMEOUT_S
                )
            except TimeoutError:
                log.warning(
                    "turn_complete not received within %ss after turn %d",
                    TURN_COMPLETE_TIMEOUT_S,
                    turn.index,
                )
                await self._emit_to_browser(
                    {
                        "type": "info",
                        "msg": f"turn {turn.index} timed out waiting for model",
                    },
                    None,
                )

            await self._emit_to_browser(
                {
                    "type": "replay_turn_finished",
                    "turn_index": turn.index,
                },
                None,
            )

    # ------------------------------------------------------------------
    # helpers
    # ------------------------------------------------------------------
    async def _sleep_until(self, monotonic_deadline: float) -> None:
        """
        Sleep until `monotonic_deadline`, but wake early if stop() is called.
        """
        delay = monotonic_deadline - time.monotonic()
        if delay <= 0:
            return
        with contextlib.suppress(TimeoutError):
            await asyncio.wait_for(self._stopping.wait(), timeout=delay)

    async def _wait_final_or_receive_close(self, receive_task: asyncio.Task) -> None:
        """
        After the final user turn + audio_stream_end, give the model a chance
        to produce its closing response.

        We wait for whichever happens first:
          * the new session emits turn_complete (we set _turn_complete), OR
          * the receive loop closes naturally (server hung up).
        """
        self._turn_complete.clear()
        complete_task = asyncio.create_task(self._turn_complete.wait())
        try:
            done, _pending = await asyncio.wait(
                {complete_task, receive_task},
                return_when=asyncio.FIRST_COMPLETED,
            )
        finally:
            if not complete_task.done():
                complete_task.cancel()
