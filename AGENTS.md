# AI Agent Guidelines (Workspace Rules)

This file serves as a local `.agents` configuration equivalent. It contains project-scoped rules that any AI agent working on `VoiceTestBed` must strictly follow.

## Tech Stack Rules
1. **Frontend**:
    - **Language**: TypeScript exclusively. Do not write plain JavaScript files unless strictly necessary for API limitations (e.g. `pcm-processor.js` for AudioWorklet execution context compatibility).
    - **Framework**: React via Vite.
    - **Styling**: Tailwind CSS (v3.4.1) & ShadCN UI. Do not use Tailwind v4 syntax, as the build chain specifically targets v3 for ShadCN component compatibility.
    - **Package Manager**: `npm`. **Never use `bun`, `yarn`, or `pnpm`.**

2. **Backend**:
    - **Language**: Python **3.11** (pinned). Held at 3.11 by the optional DeepFilterNet 3 denoise feature — its native `deepfilterlib` ships cp311 wheels only and requires `numpy<2.0`. Do not bump unless denoise is dropped or upstream ships newer wheels. See `backend/README.md`.
    - **Framework**: FastAPI (Async-first).
    - **Package Manager & Environments**: `uv`. **Never use `pip` directly or standard `venv`.**
    - **Linting & Formatting**: `ruff` only. Do not use `flake8`, `black`, or `isort`.

## Architecture & Code Guidelines
1. **Asynchronous execution**: Both Python and React flows must prioritize non-blocking async methodologies, especially since real-time WebSockets and Audio processing define the core functionality.
2. **Audio Streaming Lifecycle**: Never mutate the global `AudioContext` timeline unnecessarily. `StreamingPCMPlayer` is responsible for strictly gapless timeline injection.
3. **Deterministic Turn-Gating**: Audio from the client must be actively gated by the local VAD on the backend before being forwarded to Gemini Live. Ambient silence and short vocalizations (<400ms) should be discarded on the backend to prevent false barge-ins and unnecessary server-side interruptions.
4. **Audio Duration vs. Wall-Clock Jitter**: When measuring speech segment duration in streaming loops, always calculate duration based on the exact size of the accumulated PCM bytes (16kHz, 16-bit mono = 32,000 bytes/sec) rather than wall-clock time (`time.perf_counter()`), ensuring complete immunity to network packet delivery jitter and buffering bursts.
5. **Aesthetics over Functionality**: If the UI looks generic, it is considered a failure. Maintain dark mode, proper spacing, glowing interactive elements, and ShadCN's design system principles for a premium feel.

## Workflow Execution
- All tasks should prefer interacting with the root `Makefile` (`make install`, `make start-ui`, `make start-backend`, `make format`, `make lint`).
- If adding a new task (like testing), extend the Makefile rather than running terminal commands manually.
