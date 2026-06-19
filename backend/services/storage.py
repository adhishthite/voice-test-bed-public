"""
Persistence layer.

Two pieces:
  * SQLite for structured metadata (sessions, events, tool calls, transcripts).
  * Filesystem for the raw PCM audio chunks — one file per chunk so replay
    can stream them back in original order with original cadence.

A session looks like this on disk:

    data/sessions/<session_id>/
        meta.json                # convenience snapshot (full config)
        user_audio/000001.pcm    # 16kHz PCM, exactly what the browser sent
        user_audio/000002.pcm
        ...
        model_audio/000001.pcm   # 24kHz PCM, exactly what Gemini returned
        ...

Every chunk is also indexed in the `events` table with a monotonic timestamp
relative to session start, so replay knows the exact inter-chunk gaps.
"""

from __future__ import annotations

import json
import sqlite3
import threading
import time
import uuid
from collections.abc import Iterable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from ..core.config import Settings

SCHEMA = """
CREATE TABLE IF NOT EXISTS sessions (
    id                  TEXT PRIMARY KEY,
    created_at          REAL NOT NULL,
    ended_at            REAL,
    kind                TEXT NOT NULL,            -- 'live' or 'replay'
    parent_session_id   TEXT,                     -- set when kind='replay'
    model               TEXT NOT NULL,
    voice               TEXT NOT NULL,
    system_prompt       TEXT NOT NULL,
    tools_json          TEXT NOT NULL,            -- snapshot of tool defs
    config_json         TEXT NOT NULL,            -- snapshot of LiveConnectConfig
    label               TEXT,                     -- human-friendly note
    status              TEXT NOT NULL DEFAULT 'open'  -- open|closed|error
);
CREATE INDEX IF NOT EXISTS idx_sessions_created ON sessions(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_parent  ON sessions(parent_session_id);

CREATE TABLE IF NOT EXISTS events (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id   TEXT NOT NULL,
    seq          INTEGER NOT NULL,                -- per-session ordinal
    t_offset_ms  INTEGER NOT NULL,                -- ms since session start
    direction    TEXT NOT NULL,                   -- 'in'  (user -> model)
                                                  -- 'out' (model -> user)
                                                  -- 'sys' (lifecycle / tool)
    type         TEXT NOT NULL,                   -- audio|text|transcript|
                                                  -- tool_call|tool_response|
                                                  -- interrupt|turn_complete|
                                                  -- error|info
    payload_json TEXT,                            -- structured data
    audio_path   TEXT,                            -- relative path under session dir
    audio_bytes  INTEGER,                         -- size of audio chunk
    FOREIGN KEY (session_id) REFERENCES sessions(id)
);
CREATE INDEX IF NOT EXISTS idx_events_session_seq
    ON events(session_id, seq);
CREATE INDEX IF NOT EXISTS idx_events_session_type
    ON events(session_id, type);
"""


@dataclass
class SessionRecord:
    id: str
    created_at: float
    ended_at: float | None
    kind: str
    parent_session_id: str | None
    model: str
    voice: str
    system_prompt: str
    tools_json: str
    config_json: str
    label: str | None
    status: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "created_at": self.created_at,
            "ended_at": self.ended_at,
            "kind": self.kind,
            "parent_session_id": self.parent_session_id,
            "model": self.model,
            "voice": self.voice,
            "system_prompt": self.system_prompt,
            "tools": json.loads(self.tools_json),
            "config": json.loads(self.config_json),
            "label": self.label,
            "status": self.status,
        }


@dataclass
class EventRecord:
    id: int
    session_id: str
    seq: int
    t_offset_ms: int
    direction: str
    type: str
    payload: dict[str, Any] | None
    audio_path: str | None
    audio_bytes: int | None

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "session_id": self.session_id,
            "seq": self.seq,
            "t_offset_ms": self.t_offset_ms,
            "direction": self.direction,
            "type": self.type,
            "payload": self.payload,
            "audio_path": self.audio_path,
            "audio_bytes": self.audio_bytes,
        }


class Storage:
    """
    Thread-safe wrapper around SQLite + the per-session filesystem layout.

    Audio I/O happens on disk synchronously — the chunks are small (~32 KB)
    and writing them inline keeps replay timestamps accurate. Callers should
    invoke `record_*` from inside `asyncio.to_thread` if they want strict
    non-blocking behavior.
    """

    def __init__(self, settings: Settings):
        self.settings = settings
        self._db_lock = threading.Lock()
        self._conn = sqlite3.connect(
            settings.db_path,
            check_same_thread=False,
            isolation_level=None,  # autocommit
        )
        self._conn.execute("PRAGMA journal_mode=WAL")
        self._conn.execute("PRAGMA synchronous=NORMAL")
        self._conn.row_factory = sqlite3.Row
        with self._db_lock:
            self._conn.executescript(SCHEMA)
        self._seq_counters: dict[str, int] = {}
        self._seq_lock = threading.Lock()

    # ----- session directory layout -----

    def session_dir(self, session_id: str) -> Path:
        d = self.settings.sessions_dir / session_id
        d.mkdir(parents=True, exist_ok=True)
        (d / "user_audio").mkdir(exist_ok=True)
        (d / "model_audio").mkdir(exist_ok=True)
        return d

    def _next_seq(self, session_id: str) -> int:
        with self._seq_lock:
            n = self._seq_counters.get(session_id, 0) + 1
            self._seq_counters[session_id] = n
            return n

    # ----- session lifecycle -----

    def create_session(
        self,
        *,
        kind: str,
        model: str,
        voice: str,
        system_prompt: str,
        tools: list[dict[str, Any]],
        config: dict[str, Any],
        parent_session_id: str | None = None,
        label: str | None = None,
    ) -> SessionRecord:
        session_id = uuid.uuid4().hex
        now = time.time()
        rec = SessionRecord(
            id=session_id,
            created_at=now,
            ended_at=None,
            kind=kind,
            parent_session_id=parent_session_id,
            model=model,
            voice=voice,
            system_prompt=system_prompt,
            tools_json=json.dumps(tools, ensure_ascii=False),
            config_json=json.dumps(config, ensure_ascii=False, default=str),
            label=label,
            status="open",
        )
        with self._db_lock:
            self._conn.execute(
                """INSERT INTO sessions
                       (id, created_at, ended_at, kind, parent_session_id,
                        model, voice, system_prompt, tools_json, config_json,
                        label, status)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    rec.id,
                    rec.created_at,
                    rec.ended_at,
                    rec.kind,
                    rec.parent_session_id,
                    rec.model,
                    rec.voice,
                    rec.system_prompt,
                    rec.tools_json,
                    rec.config_json,
                    rec.label,
                    rec.status,
                ),
            )
        # Persist a convenience snapshot for offline inspection
        meta_path = self.session_dir(session_id) / "meta.json"
        meta_path.write_text(json.dumps(rec.to_dict(), indent=2, default=str))
        return rec

    def close_session(self, session_id: str, *, status: str = "closed") -> None:
        with self._db_lock:
            self._conn.execute(
                "UPDATE sessions SET ended_at = ?, status = ? WHERE id = ?",
                (time.time(), status, session_id),
            )

    def update_label(self, session_id: str, label: str) -> None:
        with self._db_lock:
            self._conn.execute(
                "UPDATE sessions SET label = ? WHERE id = ?",
                (label, session_id),
            )

    # ----- event recording -----

    def record_event(
        self,
        *,
        session_id: str,
        t_offset_ms: int,
        direction: str,
        type: str,
        payload: dict[str, Any] | None = None,
        audio_chunk: bytes | None = None,
    ) -> EventRecord:
        seq = self._next_seq(session_id)
        audio_path: str | None = None
        audio_bytes: int | None = None
        if audio_chunk is not None:
            subdir = "user_audio" if direction == "in" else "model_audio"
            fname = f"{seq:06d}.pcm"
            rel = f"{subdir}/{fname}"
            abs_path = self.session_dir(session_id) / rel
            abs_path.write_bytes(audio_chunk)
            audio_path = rel
            audio_bytes = len(audio_chunk)
        payload_json = (
            json.dumps(payload, ensure_ascii=False, default=str)
            if payload is not None
            else None
        )
        with self._db_lock:
            cur = self._conn.execute(
                """INSERT INTO events
                       (session_id, seq, t_offset_ms, direction, type,
                        payload_json, audio_path, audio_bytes)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    session_id,
                    seq,
                    t_offset_ms,
                    direction,
                    type,
                    payload_json,
                    audio_path,
                    audio_bytes,
                ),
            )
            event_id = cur.lastrowid
        return EventRecord(
            id=event_id,
            session_id=session_id,
            seq=seq,
            t_offset_ms=t_offset_ms,
            direction=direction,
            type=type,
            payload=payload,
            audio_path=audio_path,
            audio_bytes=audio_bytes,
        )

    # ----- queries -----

    def get_session(self, session_id: str) -> SessionRecord | None:
        with self._db_lock:
            row = self._conn.execute(
                "SELECT * FROM sessions WHERE id = ?", (session_id,)
            ).fetchone()
        return _session_from_row(row) if row else None

    def list_sessions(self, limit: int = 100) -> list[SessionRecord]:
        with self._db_lock:
            rows = self._conn.execute(
                "SELECT * FROM sessions ORDER BY created_at DESC LIMIT ?",
                (limit,),
            ).fetchall()
        return [_session_from_row(r) for r in rows]

    def list_events(
        self,
        session_id: str,
        *,
        types: Iterable[str] | None = None,
    ) -> list[EventRecord]:
        with self._db_lock:
            if types:
                placeholders = ",".join("?" * len(list(types)))
                # re-materialize because we consumed the iterator
                tlist = list(types)
                placeholders = ",".join("?" * len(tlist))
                rows = self._conn.execute(
                    f"""SELECT * FROM events
                        WHERE session_id = ? AND type IN ({placeholders})
                        ORDER BY seq""",
                    (session_id, *tlist),
                ).fetchall()
            else:
                rows = self._conn.execute(
                    "SELECT * FROM events WHERE session_id = ? ORDER BY seq",
                    (session_id,),
                ).fetchall()
        return [_event_from_row(r) for r in rows]

    def iter_user_audio_chunks(self, session_id: str) -> Iterator[tuple[int, bytes]]:
        """
        Yield (t_offset_ms, pcm_bytes) for every user audio chunk in order.
        Used by the replay engine to reproduce original cadence.
        """
        events = self.list_events(session_id, types=["audio"])
        sess_dir = self.session_dir(session_id)
        for ev in events:
            if ev.direction != "in" or not ev.audio_path:
                continue
            yield ev.t_offset_ms, (sess_dir / ev.audio_path).read_bytes()

    def read_audio_chunk(self, session_id: str, rel_path: str) -> bytes:
        return (self.session_dir(session_id) / rel_path).read_bytes()

    # ----- cleanup -----

    def close(self) -> None:
        with self._db_lock:
            self._conn.close()


def _session_from_row(row: sqlite3.Row) -> SessionRecord:
    return SessionRecord(
        id=row["id"],
        created_at=row["created_at"],
        ended_at=row["ended_at"],
        kind=row["kind"],
        parent_session_id=row["parent_session_id"],
        model=row["model"],
        voice=row["voice"],
        system_prompt=row["system_prompt"],
        tools_json=row["tools_json"],
        config_json=row["config_json"],
        label=row["label"],
        status=row["status"],
    )


def _event_from_row(row: sqlite3.Row) -> EventRecord:
    payload = json.loads(row["payload_json"]) if row["payload_json"] else None
    return EventRecord(
        id=row["id"],
        session_id=row["session_id"],
        seq=row["seq"],
        t_offset_ms=row["t_offset_ms"],
        direction=row["direction"],
        type=row["type"],
        payload=payload,
        audio_path=row["audio_path"],
        audio_bytes=row["audio_bytes"],
    )


@contextmanager
def open_storage(settings: Settings) -> Iterator[Storage]:
    s = Storage(settings)
    try:
        yield s
    finally:
        s.close()
