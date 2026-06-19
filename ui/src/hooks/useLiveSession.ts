import { useState, useRef, useCallback, useEffect } from "react";
import { StreamingPCMPlayer } from "../audio-player";

export type Message = {
  id: number;
  kind: "user" | "bot" | "tool" | "sys" | "perf";
  who: string;
  text: string;
  ts: number;
};

export type Analysers = {
  input: AnalyserNode | null;
  output: AnalyserNode | null;
};

// Silero VAD params exposed to the operator. Defaults mirror the client's
// production handler (more conservative than Silero's stock 0.5 / 100 / 30).
export type VadConfig = {
  enabled: boolean;
  threshold: number;     // 0..1
  minSilenceMs: number;  // ms of silence before speech-end
  speechPadMs: number;   // ms padding added to each detected segment
};

export const DEFAULT_VAD: VadConfig = {
  enabled: true,
  threshold: 0.7,
  minSilenceMs: 300,
  speechPadMs: 100,
};

export type VadState = "idle" | "speech" | "silence";

// DeepFilterNet 3 speech enhancement (noise suppression). Applied server-side
// to the caller's mic audio *before* VAD + Gemini. On by default for the demo;
// can be toggled off per session (it's heavy and adds latency). (There is no "v4".)
export type DenoiseConfig = {
  enabled: boolean;
  attenLimitDb: number; // max noise attenuation in dB; 0 = unlimited (strongest)
  postFilter: boolean;  // comb post-filter — trims residual "musical" noise
};

export const DEFAULT_DENOISE: DenoiseConfig = {
  enabled: true,
  attenLimitDb: 0,
  postFilter: false,
};

export function useLiveSession() {
  const [status, setStatus] = useState<"disconnected" | "connecting" | "live" | "error">("disconnected");
  const [statusText, setStatusText] = useState("disconnected");
  const [muted, setMuted] = useState(false);
  const [micLevel, setMicLevel] = useState(0);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [modelLabel, setModelLabel] = useState<string>("");
  const [voiceLabel, setVoiceLabel] = useState<string>("");
  const [messages, setMessages] = useState<Message[]>([]);
  const [speaking, setSpeaking] = useState(false);
  // VAD: `vadActive` = backend confirmed Silero is running this session;
  // `vadState` = latest speech/silence transition it reported.
  const [vadActive, setVadActive] = useState(false);
  const [vadState, setVadState] = useState<VadState>("idle");
  // `denoiseActive` = backend confirmed DeepFilterNet is running this session.
  const [denoiseActive, setDenoiseActive] = useState(false);
  // Smoothed per-stage processing latency (ms) reported by the backend.
  const [denoiseMs, setDenoiseMs] = useState<number | null>(null);
  const [vadMs, setVadMs] = useState<number | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const workletNodeRef = useRef<AudioWorkletNode | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const playerRef = useRef<any>(null); // StreamingPCMPlayer
  const nextBinaryConsumerRef = useRef<((buf: ArrayBuffer) => void) | null>(null);

  const msgIdCounter = useRef(0);

  // Latency EMAs (for a stable readout) + a throttle so we only drop a perf
  // line into the chat log every few seconds rather than per chunk.
  const denoiseEmaRef = useRef<number | null>(null);
  const vadEmaRef = useRef<number | null>(null);
  const perfLogRef = useRef(0);

  // Stable accessor for the visualizer's animation loop. Reads refs at call
  // time, so it survives lazy creation of the output AudioContext.
  const getAnalysers = useCallback((): Analysers => ({
    input: analyserRef.current,
    output: playerRef.current?.getAnalyser?.() ?? null,
  }), []);

  const cleanup = useCallback(() => {
    try { if (wsRef.current) wsRef.current.close(); } catch (_) {}
    wsRef.current = null;
    try { if (workletNodeRef.current) workletNodeRef.current.disconnect(); } catch (_) {}
    workletNodeRef.current = null;
    try { if (analyserRef.current) analyserRef.current.disconnect(); } catch (_) {}
    analyserRef.current = null;
    try { if (audioCtxRef.current) audioCtxRef.current.close(); } catch (_) {}
    audioCtxRef.current = null;
    if (micStreamRef.current) {
      for (const t of micStreamRef.current.getTracks()) t.stop();
      micStreamRef.current = null;
    }
    if (playerRef.current) {
      playerRef.current.close();
      playerRef.current = null;
    }
    setStatus("disconnected");
    setStatusText("disconnected");
    setMicLevel(0);
    setSpeaking(false);
    setVadActive(false);
    setVadState("idle");
    setDenoiseActive(false);
    setDenoiseMs(null);
    setVadMs(null);
    denoiseEmaRef.current = null;
    vadEmaRef.current = null;
    perfLogRef.current = 0;
  }, []);

  const addMessage = useCallback((kind: Message["kind"], who: string, text: string) => {
    setMessages(prev => {
      // Append-or-extend logic
      if ((kind === "user" || kind === "bot") && prev.length > 0) {
        const lastMsg = prev[prev.length - 1];
        if (lastMsg.kind === kind && lastMsg.who === who) {
          // extend
          const updated = [...prev];
          updated[updated.length - 1] = { ...lastMsg, text: lastMsg.text + text };
          return updated;
        }
      }
      return [...prev, { id: ++msgIdCounter.current, kind, who, text, ts: Date.now() }];
    });
  }, []);

  const handleJsonEvent = useCallback((evt: any) => {
    switch (evt.type) {
      case "session_started":
        setSessionId(evt.session_id);
        setModelLabel(evt.model);
        setVoiceLabel(evt.voice);
        break;
      case "model_audio":
        setSpeaking(true);
        nextBinaryConsumerRef.current = (buf) => playerRef.current?.playPCM(buf);
        break;
      case "transcript":
        addMessage(evt.kind === "input" ? "user" : "bot", evt.kind === "input" ? "You" : "Aria", evt.text);
        break;
      case "interrupt":
        setSpeaking(false);
        playerRef.current?.interrupt();
        addMessage("sys", "system", "(interrupted)");
        break;
      case "turn_complete":
        setSpeaking(false);
        break;
      case "vad_config":
        setVadActive(!!evt.active);
        if (evt.active) {
          setVadState("silence");
          addMessage("sys", "system", "silero vad armed");
        } else {
          addMessage("sys", "error", `silero vad unavailable: ${evt.detail ?? "n/a"}`);
        }
        break;
      case "vad":
        setVadState(evt.state === "start" ? "speech" : "silence");
        break;
      case "perf": {
        // Smooth each stage's latency for the live readout…
        if (typeof evt.denoise_ms === "number") {
          denoiseEmaRef.current =
            denoiseEmaRef.current == null
              ? evt.denoise_ms
              : denoiseEmaRef.current * 0.7 + evt.denoise_ms * 0.3;
          setDenoiseMs(denoiseEmaRef.current);
        }
        if (typeof evt.vad_ms === "number") {
          vadEmaRef.current =
            vadEmaRef.current == null
              ? evt.vad_ms
              : vadEmaRef.current * 0.7 + evt.vad_ms * 0.3;
          setVadMs(vadEmaRef.current);
        }
        // …and log a compact latency line into the chat every ~2.5s.
        const now = Date.now();
        if (now - perfLogRef.current > 2500) {
          perfLogRef.current = now;
          const parts: string[] = [];
          if (denoiseEmaRef.current != null)
            parts.push(`dfn ${Math.round(denoiseEmaRef.current)} ms`);
          if (vadEmaRef.current != null)
            parts.push(`vad ${Math.round(vadEmaRef.current)} ms`);
          if (parts.length) addMessage("perf", "latency", parts.join("  ·  "));
        }
        break;
      }
      case "denoise_config":
        setDenoiseActive(!!evt.active);
        if (evt.active) {
          addMessage("sys", "system", "deepfilternet 3 denoise armed");
        } else {
          addMessage("sys", "error", `denoise unavailable: ${evt.detail ?? "n/a"}`);
        }
        break;
      case "tool_call":
        addMessage("tool", "tool · call", `${evt.name}(${JSON.stringify(evt.args)})`);
        break;
      case "tool_response":
        addMessage("tool", "tool · response", `${evt.name} → ${JSON.stringify(evt.result)}`);
        break;
      case "go_away":
        addMessage("sys", "system", "server signaled go-away (session ending soon)");
        break;
      case "error":
        addMessage("sys", "error", evt.detail || "unknown");
        setStatus("error");
        setStatusText(evt.detail || "error");
        break;
    }
  }, [addMessage]);

  const start = async (
    systemPrompt: string,
    vad: VadConfig = DEFAULT_VAD,
    denoise: DenoiseConfig = DEFAULT_DENOISE,
    customTools: any[] = [],
  ) => {
    setStatus("connecting");
    setStatusText("connecting…");
    setMessages([]);
    setVadActive(false);
    setVadState("idle");
    setDenoiseActive(false);
    setDenoiseMs(null);
    setVadMs(null);
    denoiseEmaRef.current = null;
    vadEmaRef.current = null;
    perfLogRef.current = 0;

    try {
      micStreamRef.current = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
        video: false,
      });
    } catch (e: any) {
      setStatus("error");
      setStatusText(`mic denied: ${e.message}`);
      return;
    }

    const AudioContextClass = window.AudioContext || (window as any).webkitAudioContext;
    audioCtxRef.current = new AudioContextClass({ latencyHint: "interactive" });
    await audioCtxRef.current.audioWorklet.addModule("/pcm-processor.js");
    const src = audioCtxRef.current.createMediaStreamSource(micStreamRef.current);

    // Time-domain tap for the oscilloscope. Fan-out from the mic source; it
    // runs in parallel with the worklet and never touches the capture path.
    analyserRef.current = audioCtxRef.current.createAnalyser();
    analyserRef.current.fftSize = 2048;
    analyserRef.current.smoothingTimeConstant = 0.75;
    src.connect(analyserRef.current);

    workletNodeRef.current = new AudioWorkletNode(audioCtxRef.current, "pcm-processor", {
      processorOptions: { targetRate: 16000 },
    });
    workletNodeRef.current.port.onmessage = (e) => {
      const d = e.data;
      if (d.type !== "pcm") return;
      const meter = Math.min(1, d.rms * 5);
      setMicLevel(meter);
      if (muted) return;
      if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
        wsRef.current.send(d.buffer);
      }
    };
    src.connect(workletNodeRef.current);

    playerRef.current = new StreamingPCMPlayer(24000);

    const proto = window.location.protocol === "https:" ? "wss" : "ws";
    const customPrompt = systemPrompt.trim();
    const params = new URLSearchParams();
    if (customPrompt) params.set("system_prompt", customPrompt);
    if (vad.enabled) {
      params.set("vad", "1");
      params.set("vad_threshold", String(vad.threshold));
      params.set("vad_min_silence_ms", String(vad.minSilenceMs));
      params.set("vad_speech_pad_ms", String(vad.speechPadMs));
    }
    if (denoise.enabled) {
      params.set("denoise", "1");
      params.set("denoise_atten_db", String(denoise.attenLimitDb));
      params.set("denoise_post_filter", denoise.postFilter ? "1" : "0");
    }
    if (customTools && customTools.length > 0) {
      params.set("custom_tools", JSON.stringify(customTools));
    }
    const qs = params.toString();
    const wsUrl = `${proto}://${window.location.host}/ws/live${qs ? `?${qs}` : ""}`;
    wsRef.current = new WebSocket(wsUrl);
    wsRef.current.binaryType = "arraybuffer";

    wsRef.current.onopen = () => {
      setStatus("live");
      setStatusText("live");
    };
    wsRef.current.onclose = () => {
      cleanup();
    };
    wsRef.current.onerror = () => {
      setStatus("error");
      setStatusText("ws error");
    };

    wsRef.current.onmessage = (ev) => {
      if (typeof ev.data === "string") {
        handleJsonEvent(JSON.parse(ev.data));
      } else {
        const consumer = nextBinaryConsumerRef.current || ((buf) => playerRef.current?.playPCM(buf));
        consumer(ev.data);
        nextBinaryConsumerRef.current = null;
      }
    };
  };

  const end = async () => {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      try { wsRef.current.send(JSON.stringify({ type: "end_audio" })); } catch (_) {}
      try { wsRef.current.send(JSON.stringify({ type: "close" })); } catch (_) {}
    }
    cleanup();
  };

  const sendMessage = (text: string) => {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN && text.trim()) {
      addMessage("user", "You (typed)", text);
      wsRef.current.send(JSON.stringify({ type: "text", text }));
    }
  };

  const saveLabel = (label: string) => {
    if (label.trim() && wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: "label", label: label.trim() }));
      addMessage("sys", "system", `label saved: ${label.trim()}`);
    }
  };

  const toggleMute = () => setMuted(!muted);

  useEffect(() => {
    return () => cleanup();
  }, [cleanup]);

  return {
    status,
    statusText,
    muted,
    micLevel,
    speaking,
    vadActive,
    vadState,
    denoiseActive,
    denoiseMs,
    vadMs,
    sessionId,
    modelLabel,
    voiceLabel,
    messages,
    getAnalysers,
    start,
    end,
    sendMessage,
    saveLabel,
    toggleMute
  };
}
