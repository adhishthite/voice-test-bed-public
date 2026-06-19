# VoiceTestBed — Backend

FastAPI backend: Gemini Live WebSocket bridge, session recording/replay, and an
optional audio-cleanup pipeline (Silero VAD + DeepFilterNet 3 denoise).

## Python version: **3.11** (pinned)

This project is pinned to **Python 3.11** (`requires-python = ">=3.11,<3.12"`,
`.python-version = 3.11`). This is deliberate and driven entirely by the
**DeepFilterNet 3** denoise feature.

### Why not 3.12 / 3.13?

| Dependency | Constraint | 3.11 | 3.12 | 3.13 |
| --- | --- | :---: | :---: | :---: |
| `deepfilterlib==0.5.6` (DeepFilterNet's native core) | wheels only up to **cp311** | ✅ | ❌ | ❌ |
| `numpy` (required `<2.0` by deepfilternet) | numpy `<2.0` has no 3.13 wheels | ✅ | ✅ | ❌ |
| `torch>=2.5`, `silero-vad`, `fastapi`, … | broad support | ✅ | ✅ | ✅ |

DeepFilterNet's latest release (`0.5.6`, 2023) hasn't been rebuilt for newer
Pythons. The binding constraint is `deepfilterlib`, whose prebuilt Rust wheels
stop at **cp311** — there is no 3.12/3.13 wheel and no source build path that's
practical here. `numpy<2.0` independently rules out 3.13. So **3.11 is the newest
Python where the whole stack resolves.**

### torch / torchaudio are also pinned (2.0 line)

DeepFilterNet 0.5.6 imports `torchaudio.backend`, which was **removed in
torchaudio 2.2**. So `torch`/`torchaudio` are held at `>=2.0,<2.1` — the last
line that still has it (`torchaudio==2.0.2` pins `torch==2.0.1`, so the pair
resolves together). Silero VAD only needs `torch>=1.12` / `torchaudio>=0.12`
with no upper bound, so it's unaffected by the downgrade.

> If DeepFilterNet later ships wheels for newer torchaudio / Python (or we drop
> denoise), bump `requires-python`, raise `numpy` back to `>=2.1`, and lift the
> `torch`/`torchaudio` pins, then update `.python-version`.

### Alternative if you'd rather stay on 3.13

Run the denoiser as a **separate Python 3.11 sidecar** (its own venv/process)
that the main 3.13 backend calls over a socket. More plumbing, but it isolates
the version pin to just the denoiser. Not currently implemented — open an issue
if you want it.

## Setup

```bash
# from repo root
uv python install 3.11      # if you don't already have 3.11
cd backend
uv venv --python 3.11       # create the 3.11 venv (don't reuse a 3.13 one)
uv sync                     # installs deps, including deepfilternet + torch
```

First run with denoise enabled downloads the DeepFilterNet 3 model weights
(cached afterward).

Secrets live in `backend/.env` (copy from `.env.example`): `GOOGLE_API_KEY` or
`GOOGLE_CLOUD_PROJECT` / `GOOGLE_CLOUD_LOCATION`.

## Audio cleanup pipeline

Both stages are **optional, config-driven, and degrade gracefully** — if their
heavy deps fail to import, the backend still runs and reports the feature as
unavailable to the UI. Non-secret defaults live in the repo-root `config.yaml`
and are overridable per-session from the UI (and by env vars).

### Silero VAD — `services/silero_vad.py`

Mirrors the client's production VAD (Silero v6 via `VADIterator`) at 16 kHz. 

While it was previously observational, the backend now runs an **Active VAD Gate & Duration Filter** in the WebSocket loop by default:
*   **Silence Preservation**: Unconditional audio streaming is disabled. Chunks are discarded unless local VAD detects speech activity.
*   **Rolling Silence Prefix**: Keeps a rolling `200ms` prefix buffer of silence. When speech begins, this prefix is prepended to the speech buffer, ensuring the first consonant of the first word is not chopped off.
*   **Duration-based Backchannel Filtering**: Short vocalizations (e.g., *"hmm"*, *"haan"*, *"okay"*, *"achha"*, *"yes"*) are buffered. If speech ends before a configured threshold (default `400ms`), the buffer is discarded as a backchannel or noise, avoiding false barge-ins. If speech exceeds `400ms`, the gate opens, flushes the prefix, and streams audio in real-time.

#### WebSocket Query Parameters
*   **`gate_vad=1`** (Default: `1`): Gates caller audio transmission to Gemini Live using the local VAD state.
*   **`vad_min_speech_ms=400`** (Default: `400`): Sets the duration threshold (in milliseconds) a speech segment must exceed before the gate opens.
*   **`manual_vad=1`** (Default: `0`): Disables Gemini's server-side VAD entirely and shifts all turn boundary controls to our local Silero VAD gate, manually dispatching `activityStart` and `activityEnd` signals to the Live session.

### DeepFilterNet 3 denoise — `services/deepfilternet.py`

Optional speech enhancement applied to the caller's mic audio **before** VAD and
before forwarding to Gemini ("pre-VAD" placement), so a cleaner signal drives
both endpointing and ASR.

- **Off by default.** It's heavy, adds latency, and can over-suppress and hurt
  ASR — it's an A/B evaluation knob, not always-on.
- DeepFilterNet runs natively at **48 kHz**; our pipeline is 16 kHz, so each
  chunk is resampled 16k↔48k around the model. That round-trip costs quality and
  latency (another reason it's opt-in).
- There is **no DeepFilterNet v4** — v3 is the latest model.
- Tunables (UI + `config.yaml` → `denoise:`): `enabled`, `atten_lim_db` (max
  attenuation in dB; `0` = unlimited/strongest), `post_filter` (comb post-filter
  to trim residual musical noise).

Limitation: enhancement runs per buffered window with `pad=True`, which adds
minor boundary artifacts. Fine for a test bed; a production low-latency path
would use DeepFilterNet's dedicated Rust realtime streaming API.
