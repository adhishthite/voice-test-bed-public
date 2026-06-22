# VoiceTestBed

VoiceTestBed is a modern, full-stack application designed to test and interact with real-time AI voice agents over WebSockets.

The application leverages a **FastAPI** backend for WebSocket communication and a **React/Vite** frontend built with **Tailwind CSS** and **ShadCN UI** for a sleek, responsive interface. 

## Features

- **Real-Time Voice Streaming**: Utilizes raw little-endian 16-bit PCM bytes at 24kHz for instantaneous audio streaming via WebSockets.
- **Modern UI**: Designed with Glassmorphism, dark-mode, and a dynamic audio visualizer to replicate high-end premium products.
- **FastAPI Backend**: Asynchronous and highly performant backend scaffolding using Python's FastAPI.
- **Unified Build System**: A root-level `Makefile` orchestrates both Python (via `uv`) and Node.js (via `npm`) execution flows effortlessly.
- **Audio Cleanup & Gating Pipeline**: Config-driven **Silero VAD** and **DeepFilterNet 3** denoise. It features **Deterministic Turn-Gating** (with a rolling silence prefix and a duration-based backchannel filter to drop short noises/coughs) and supports tuned automatic VAD or full **Manual VAD Control** (disabling Gemini's server-side VAD). Both degrade gracefully if heavy deps are absent and are highly tunable from the UI. Defaults live in the repo-root [`config.yaml`](config.yaml); see [`backend/README.md`](backend/README.md).

## Requirements
- [npm](https://www.npmjs.com/) (for JS package management)
- [uv](https://github.com/astral-sh/uv) (for Python package and environment management)
- **Python 3.11** (pinned — see note below)

> **Python is pinned to 3.11.** This is required by the optional **DeepFilterNet 3**
> denoise feature, whose native core (`deepfilterlib`) ships wheels only through
> cp311 and which requires `numpy<2.0` (no 3.13 wheels). 3.11 is the newest Python
> where the full stack resolves. Run `uv python install 3.11` if needed; `make
> install` / `uv sync` will use it via `backend/.python-version`. See
> [`backend/README.md`](backend/README.md) for the full rationale and the
> sidecar alternative if you'd rather keep the main backend on 3.13.

## Getting Started

A `Makefile` is provided at the root of the project to simplify running both the frontend and backend. 

### 1. Installation

Install all dependencies for both the `ui` and the `backend` using:
```bash
make install
```

### 2. Running Locally

You can start both the backend and the frontend concurrently in a single terminal pane:

```bash
make start
```
*This starts the FastAPI backend (on `http://localhost:8000`) and the Vite development server (typically on `http://localhost:5173`) in parallel, automatically proxying `/ws` and `/api` requests.*

#### Running Separately
Alternatively, you can run them in separate terminal panes to keep their logs isolated:

**Start the Backend:**
```bash
make start-backend
```

**Start the UI:**
```bash
make start-ui
```

## Project Structure

- `backend/`: FastAPI Python code handling the voice logic and WebSocket endpoint routing.
- `ui/`: React/TypeScript single-page application orchestrating the layout, UI state, and audio hardware bridging.
