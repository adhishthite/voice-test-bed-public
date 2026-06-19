"""
Configuration.

Layered config, highest precedence first:
    1. environment variables (and backend/.env, loaded by python-dotenv)
    2. config.yaml at the repo root  (override path with CONFIG_FILE)
    3. built-in defaults below

Secrets (API keys, GCP project) come from the environment only — they are
never read from config.yaml.
"""

from __future__ import annotations

import logging
import os
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from dotenv import load_dotenv

load_dotenv()

log = logging.getLogger(__name__)

# Repo root = two levels up from backend/core/config.py
DEFAULT_CONFIG_PATH = Path(__file__).resolve().parents[2] / "config.yaml"


@dataclass(frozen=True)
class VadDefaults:
    enabled: bool
    threshold: float
    min_silence_duration_ms: int
    speech_pad_ms: int
    sampling_rate: int


@dataclass(frozen=True)
class DenoiseDefaults:
    enabled: bool
    atten_lim_db: float
    post_filter: bool


@dataclass(frozen=True)
class Settings:
    google_api_key: str
    google_cloud_project: str | None
    google_cloud_location: str | None
    model: str
    voice: str
    analysis_model: str
    host: str
    port: int
    data_dir: Path
    vad: VadDefaults
    denoise: DenoiseDefaults

    @property
    def db_path(self) -> Path:
        return self.data_dir / "sessions.db"

    @property
    def sessions_dir(self) -> Path:
        return self.data_dir / "sessions"


def _load_yaml() -> dict[str, Any]:
    """Read config.yaml if present; tolerate a missing or malformed file."""
    raw = os.getenv("CONFIG_FILE", "").strip()
    path = Path(raw).expanduser() if raw else DEFAULT_CONFIG_PATH
    if not path.exists():
        return {}
    try:
        import yaml

        with path.open() as f:
            data = yaml.safe_load(f)
        return data if isinstance(data, dict) else {}
    except Exception:  # pragma: no cover - defensive
        log.warning(
            "Failed to parse %s; falling back to env/defaults", path, exc_info=True
        )
        return {}


def _env_or(name: str, yaml_val: Any, default: Any) -> Any:
    """Env var (if set and non-empty) wins, then yaml, then the default."""
    v = os.getenv(name)
    if v is not None and v.strip() != "":
        return v.strip()
    if yaml_val is not None:
        return yaml_val
    return default


def load_settings() -> Settings:
    cfg = _load_yaml()
    gemini = cfg.get("gemini") or {}
    vad_cfg = cfg.get("vad") or {}
    denoise_cfg = cfg.get("denoise") or {}
    storage_cfg = cfg.get("storage") or {}

    api_key = os.getenv("GOOGLE_API_KEY", "").strip()
    gcp_project = os.getenv("GOOGLE_CLOUD_PROJECT", "").strip() or None
    gcp_location = os.getenv("GOOGLE_CLOUD_LOCATION", "").strip() or None
    if not api_key and not gcp_project:
        raise RuntimeError(
            "Neither GOOGLE_API_KEY nor GOOGLE_CLOUD_PROJECT is set. "
            "Copy .env.example to .env and set it."
        )

    data_dir = Path(
        str(_env_or("DATA_DIR", storage_cfg.get("data_dir"), "./data"))
    ).resolve()
    data_dir.mkdir(parents=True, exist_ok=True)
    (data_dir / "sessions").mkdir(parents=True, exist_ok=True)

    vad = VadDefaults(
        enabled=bool(vad_cfg.get("enabled", True)),
        threshold=float(vad_cfg.get("threshold", 0.7)),
        min_silence_duration_ms=int(vad_cfg.get("min_silence_duration_ms", 300)),
        speech_pad_ms=int(vad_cfg.get("speech_pad_ms", 100)),
        sampling_rate=int(vad_cfg.get("sampling_rate", 16000)),
    )

    # Denoise (DeepFilterNet 3) defaults ON for the demo; operators can still
    # turn it off per session from the UI (it's heavy and adds latency).
    denoise = DenoiseDefaults(
        enabled=bool(denoise_cfg.get("enabled", True)),
        atten_lim_db=float(denoise_cfg.get("atten_lim_db", 0)),
        post_filter=bool(denoise_cfg.get("post_filter", False)),
    )

    return Settings(
        google_api_key=api_key,
        google_cloud_project=gcp_project,
        google_cloud_location=gcp_location,
        model=str(
            _env_or(
                "GEMINI_LIVE_MODEL",
                gemini.get("live_model"),
                "gemini-3.1-flash-live-preview",
            )
        ),
        voice=str(_env_or("GEMINI_VOICE", gemini.get("voice"), "Puck")),
        analysis_model=str(
            _env_or(
                "GEMINI_ANALYSIS_MODEL",
                gemini.get("analysis_model"),
                "gemini-2.5-flash",
            )
        ),
        host=str(_env_or("HOST", None, "127.0.0.1")),
        port=int(_env_or("PORT", None, "8000")),
        data_dir=data_dir,
        vad=vad,
        denoise=denoise,
    )


# Audio format constants — fixed by the Live API spec
INPUT_SAMPLE_RATE = 16_000  # Hz, mono, 16-bit PCM little-endian
OUTPUT_SAMPLE_RATE = 24_000  # Hz, mono, 16-bit PCM little-endian
INPUT_MIME = "audio/pcm;rate=16000"
