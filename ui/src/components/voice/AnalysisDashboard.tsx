import React, { useState, useRef, useEffect } from "react"
import {
  Upload,
  Play,
  Pause,
  RotateCcw,
  Sliders,
  MessageSquare,
  FileAudio,
  Activity,
  Sparkles,
  Download,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { WaveformTimeline } from "./WaveformTimeline"

interface VadSegment {
  start_ms: number
  end_ms: number
  state: "silence" | "filtered_backchannel" | "gated_prefix" | "speech_streaming"
}

interface AnalysisData {
  peaks: number[]
  duration_ms: number
  timeline: VadSegment[]
  // Gated ("Gemini view"): only the audio that survives the gate.
  gated_peaks: number[]
  gated_duration_ms: number
}

interface ReplayEvent {
  t_offset_ms: number
  type: "interrupt" | "turn_complete"
}

interface TranscriptLine {
  speaker: "User" | "Gemini" | "System"
  text: string
  t_offset_ms: number
}

export function AnalysisDashboard() {
  // Session states
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [filename, setFilename] = useState<string>("")
  const [uploading, setUploading] = useState(false)
  const [denoising, setDenoising] = useState(false)
  const [analysis, setAnalysis] = useState<AnalysisData | null>(null)

  const handleDenoise = async () => {
    if (!sessionId || denoising) return
    setDenoising(true)
    try {
      const res = await fetch(`/api/session/${sessionId}/denoise`, {
        method: "POST",
      })
      if (res.status === 501) {
        alert("DeepFilterNet noise suppression is not available in the current environment.")
        return
      }
      if (!res.ok) throw new Error("Denoising failed")
      const data = await res.json()
      
      // Update filename label to indicate it's denoised
      if (filename && !filename.startsWith("Denoised: ")) {
        setFilename(`Denoised: ${filename}`)
      }
      
      setSessionId(data.session_id)
      handleReset()
      setTranscript([])
      setReplayEvents([])
      // Re-analyze the denoised session with the current gating params.
      fetchAnalysis(data.session_id, minSpeechMs, snrThresholdDb)
    } catch (err) {
      console.error("Failed to denoise audio:", err)
      alert("Failed to denoise audio file. Please try again.")
    } finally {
      setDenoising(false)
    }
  }

  // Gating tuning parameters
  const [minSpeechMs, setMinSpeechMs] = useState<number>(400)
  const [snrThresholdDb, setSnrThresholdDb] = useState<number>(12)
  const [applyingParams, setApplyingParams] = useState(false)

  // Audio Playback states
  const [currentTime, setCurrentTime] = useState(0)
  const [isPlaying, setIsPlaying] = useState(false)
  const audioRef = useRef<HTMLAudioElement | null>(null)

  // "Gemini view": when on, the waveform + player show ONLY the gated audio that
  // would actually be sent to the model. appliedParams are the gating params that
  // produced the current analysis, so the gated audio stays in sync with it.
  const [geminiView, setGeminiView] = useState(false)
  const [appliedParams, setAppliedParams] = useState({ minSpeechMs: 400, snrThresholdDb: 12 })

  // Replay states
  const [replaying, setReplaying] = useState(false)
  const [replayEvents, setReplayEvents] = useState<ReplayEvent[]>([])
  const [transcript, setTranscript] = useState<TranscriptLine[]>([])
  const socketRef = useRef<WebSocket | null>(null)
  const audioContextRef = useRef<AudioContext | null>(null)

  // Drag and drop states
  const [isDragOver, setIsDragOver] = useState(false)

  // --- 1. File Upload Ingest ---
  const handleFileUpload = async (file: File) => {
    if (!file) return
    setUploading(true)
    setSessionId(null)
    setAnalysis(null)
    setTranscript([])
    setReplayEvents([])
    setFilename(file.name)

    const formData = new FormData()
    formData.append("file", file)

    try {
      const res = await fetch("/api/upload-analysis", {
        method: "POST",
        body: formData,
      })
      if (!res.ok) throw new Error("Upload failed")
      const data = await res.json()
      setSessionId(data.session_id)
      // Analyze the freshly uploaded session with the current gating params.
      fetchAnalysis(data.session_id, minSpeechMs, snrThresholdDb)
    } catch (err) {
      console.error("Failed to upload audio file:", err)
      alert("Failed to process audio file. Make sure it is a valid MP3/WAV.")
    } finally {
      setUploading(false)
    }
  }

  // --- 2. Load and Recalculate Gating Analysis ---
  const fetchAnalysis = async (sid: string, minSpeech: number, snrThresh: number) => {
    setApplyingParams(true)
    try {
      const res = await fetch(
        `/api/session/${sid}/analysis?vad_min_speech_ms=${minSpeech}&vad_snr_threshold_db=${snrThresh}`
      )
      if (!res.ok) throw new Error("Analysis failed")
      const data = await res.json()
      setAnalysis(data)
      setAppliedParams({ minSpeechMs: minSpeech, snrThresholdDb: snrThresh })
    } catch (err) {
      console.error("Failed to load analysis:", err)
    } finally {
      setApplyingParams(false)
    }
  }

  const handleApplyParams = () => {
    if (sessionId) {
      fetchAnalysis(sessionId, minSpeechMs, snrThresholdDb)
    }
  }

  // --- 3. Audio Synchronization ---
  useEffect(() => {
    const audio = audioRef.current
    if (!audio) return

    const onTimeUpdate = () => {
      setCurrentTime(audio.currentTime)
    }
    const onEnded = () => {
      setIsPlaying(false)
    }

    audio.addEventListener("timeupdate", onTimeUpdate)
    audio.addEventListener("ended", onEnded)

    return () => {
      audio.removeEventListener("timeupdate", onTimeUpdate)
      audio.removeEventListener("ended", onEnded)
    }
  }, [analysis])

  const togglePlayback = () => {
    const audio = audioRef.current
    if (!audio) return

    if (isPlaying) {
      audio.pause()
      setIsPlaying(false)
    } else {
      audio.play().then(() => setIsPlaying(true)).catch(console.error)
    }
  }

  // Duration of whatever the player is currently bound to (full vs gated).
  const activeDurationSec = () => {
    const audio = audioRef.current
    if (audio?.duration && isFinite(audio.duration)) return audio.duration
    if (!analysis) return 0
    return (geminiView ? analysis.gated_duration_ms : analysis.duration_ms) / 1000
  }

  // Seek without changing play/pause state; used by the transport buttons.
  const seekTo = (timeSec: number) => {
    const audio = audioRef.current
    if (!audio) return
    const dur = activeDurationSec()
    const next = Math.max(0, dur ? Math.min(timeSec, dur) : timeSec)
    audio.currentTime = next
    setCurrentTime(next)
  }

  const seekBy = (deltaSec: number) => seekTo((audioRef.current?.currentTime ?? 0) + deltaSec)

  const toggleGeminiView = () => {
    handleReset() // pause + rewind so the swapped audio source starts clean
    setGeminiView((v) => !v)
  }

  const handleSeek = (timeSec: number) => {
    const audio = audioRef.current
    if (!audio) return
    audio.currentTime = timeSec
    setCurrentTime(timeSec)
    
    // Auto-play from this point onwards
    audio.play()
      .then(() => setIsPlaying(true))
      .catch(console.error)
  }

  const handleReset = () => {
    const audio = audioRef.current
    if (audio) {
      audio.pause()
      audio.currentTime = 0
    }
    setIsPlaying(false)
    setCurrentTime(0)
  }

  const handleDownload = () => {
    if (!sessionId) return
    const a = document.createElement("a")
    
    // The backend returns the audio as .wav
    let outName = filename.replace("Denoised: ", "Denoised_")
    
    if (geminiView) {
      outName = `Gated_${outName}`
    }
    
    if (!outName.toLowerCase().endsWith(".wav") && !outName.toLowerCase().endsWith(".mp3")) {
      outName += ".wav"
    } else if (outName.toLowerCase().endsWith(".mp3")) {
      outName = outName.replace(/\.mp3$/i, ".wav")
    }

    a.href = audioSrc
    a.download = outName
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
  }

  // --- Keyboard Controls ---
  // Transport keys for the file player:
  //   Space / K            play-pause
  //   ArrowRight / L       seek +5s   (Shift = +10s)
  //   ArrowLeft  / J       seek -5s   (Shift = -10s)
  //   Home / End           jump to start / end
  // Keyboard seeks preserve play/pause state (unlike click-seek, which auto-plays).
  useEffect(() => {
    const SEEK_SMALL = 5
    const SEEK_LARGE = 10

    const activeDurSec = () => {
      const audio = audioRef.current
      if (audio?.duration && isFinite(audio.duration)) return audio.duration
      if (!analysis) return 0
      return (geminiView ? analysis.gated_duration_ms : analysis.duration_ms) / 1000
    }

    // Seek without changing the play/pause state. Reads the live element time so
    // relative jumps never use a stale React value.
    const seekTo = (timeSec: number) => {
      const audio = audioRef.current
      if (!audio) return
      const dur = activeDurSec()
      const next = Math.max(0, dur ? Math.min(timeSec, dur) : timeSec)
      audio.currentTime = next
      setCurrentTime(next)
    }

    const handleKeyDown = (e: KeyboardEvent) => {
      // Ignore if user is typing in an input field
      if (
        e.target instanceof HTMLElement &&
        (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA" || e.target.isContentEditable)
      ) {
        return
      }
      // Don't fight browser/OS shortcuts
      if (e.metaKey || e.ctrlKey || e.altKey) return
      // Transport only applies to a loaded recording that isn't mid-replay
      if (!sessionId || replaying) return

      const audio = audioRef.current
      const cur = audio?.currentTime ?? 0
      const dur = activeDurSec()

      switch (e.code) {
        case "Space":
        case "KeyK":
          e.preventDefault()
          // Toggle off the element's real state to avoid a stale React value.
          if (audio) {
            if (audio.paused) {
              audio.play().then(() => setIsPlaying(true)).catch(console.error)
            } else {
              audio.pause()
              setIsPlaying(false)
            }
          }
          break
        case "ArrowRight":
        case "KeyL":
          e.preventDefault()
          seekTo(cur + (e.shiftKey ? SEEK_LARGE : SEEK_SMALL))
          break
        case "ArrowLeft":
        case "KeyJ":
          e.preventDefault()
          seekTo(cur - (e.shiftKey ? SEEK_LARGE : SEEK_SMALL))
          break
        case "Home":
          e.preventDefault()
          seekTo(0)
          break
        case "End":
          e.preventDefault()
          if (dur) seekTo(dur)
          break
        default:
          break
      }
    }

    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [sessionId, replaying, analysis, geminiView])

  // --- 4. Gemini Replay WebSocket Simulation ---
  const startReplaySimulation = () => {
    if (!sessionId || replaying) return

    // Setup Audio Context for Model Audio Playback
    if (!audioContextRef.current) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
      audioContextRef.current = new AudioCtx()
    }

    setReplaying(true)
    setReplayEvents([])
    setTranscript([])
    handleReset() // Reset the file player so they start in sync

    // Build Replay WebSocket
    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:"
    const wsUrl = `${protocol}//${window.location.host}/ws/replay/${sessionId}`
    const ws = new WebSocket(wsUrl)
    socketRef.current = ws

    // Start playing the local file immediately to simulate original caller pace
    const audioFile = audioRef.current
    if (audioFile) {
      audioFile.play().then(() => setIsPlaying(true)).catch(console.error)
    }

    ws.onmessage = async (e) => {
      if (typeof e.data === "string") {
        // Parse JSON events from replay session
        try {
          const ev = JSON.parse(e.data)
          const offsetMs = ev.t_offset_ms ?? (audioFile ? Math.floor(audioFile.currentTime * 1000) : 0)

          if (ev.type === "transcript") {
            const speaker = ev.kind === "input" ? "User" : "Gemini"
            setTranscript((prev) => [
              ...prev,
              { speaker, text: ev.text, t_offset_ms: offsetMs },
            ])
          } else if (ev.type === "interrupt") {
            // Plot interruption point
            setReplayEvents((prev) => [...prev, { t_offset_ms: offsetMs, type: "interrupt" }])
            setTranscript((prev) => [
              ...prev,
              { speaker: "System", text: "⚡ Interruption Detected!", t_offset_ms: offsetMs },
            ])
          } else if (ev.type === "turn_complete") {
            setReplayEvents((prev) => [...prev, { t_offset_ms: offsetMs, type: "turn_complete" }])
          } else if (ev.type === "replay_started") {
            setTranscript((prev) => [
              ...prev,
              { speaker: "System", text: "Conversation replay started with Gemini Live...", t_offset_ms: 0 },
            ])
          } else if (ev.type === "replay_finished") {
            setTranscript((prev) => [
              ...prev,
              { speaker: "System", text: "Replay completed.", t_offset_ms: offsetMs },
            ])
            setReplaying(false)
          }
        } catch {
          // Ignore parse errors
        }
      } else if (e.data instanceof Blob) {
        // We received Gemini's spoken audio response! Play it through the AudioContext
        const arrayBuffer = await e.data.arrayBuffer()
        playModelAudioChunk(arrayBuffer)
      }
    }

    ws.onclose = () => {
      setReplaying(false)
    }
  }

  const playModelAudioChunk = async (arrayBuffer: ArrayBuffer) => {
    const ctx = audioContextRef.current
    if (!ctx) return

    try {
      // Audio returned is 24kHz 16-bit mono.
      // Convert int16 bytes to Float32 for Web Audio API
      const int16Array = new Int16Array(arrayBuffer)
      const f32Array = new Float32Array(int16Array.length)
      for (let i = 0; i < int16Array.length; i++) {
        f32Array[i] = int16Array[i] / 32768.0
      }

      const audioBuffer = ctx.createBuffer(1, f32Array.length, 24000)
      audioBuffer.getChannelData(0).set(f32Array)

      const source = ctx.createBufferSource()
      source.buffer = audioBuffer
      source.connect(ctx.destination)
      source.start()
    } catch (err) {
      console.error("Failed to play model audio chunk", err)
    }
  }

  const stopReplaySimulation = () => {
    if (socketRef.current) {
      socketRef.current.close()
    }
    handleReset()
    setReplaying(false)
  }

  useEffect(() => {
    return () => {
      if (socketRef.current) {
        socketRef.current.close()
      }
    }
  }, [])

  // --- Drag and Drop Handlers ---
  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault()
    setIsDragOver(true)
  }

  const handleDragLeave = () => {
    setIsDragOver(false)
  }

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault()
    setIsDragOver(false)
    const files = e.dataTransfer.files
    if (files && files.length > 0) {
      handleFileUpload(files[0])
    }
  }

  const formatTime = (timeSec: number) => {
    const m = Math.floor(timeSec / 60)
    const s = Math.floor(timeSec % 60)
    const ms = Math.floor((timeSec % 1) * 10)
    return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${ms}`
  }

  // What the player + waveform are currently bound to: full recording, or the
  // gated "Gemini view" (only the audio that survives the gate).
  const activePeaks = geminiView ? analysis?.gated_peaks ?? [] : analysis?.peaks ?? []
  const activeDurationMs = geminiView
    ? analysis?.gated_duration_ms ?? 0
    : analysis?.duration_ms ?? 0
  const activeTimeline: VadSegment[] = geminiView
    ? analysis && analysis.gated_duration_ms > 0
      ? [{ start_ms: 0, end_ms: analysis.gated_duration_ms, state: "speech_streaming" }]
      : []
    : analysis?.timeline ?? []
  const audioSrc = sessionId
    ? geminiView
      ? `/api/sessions/${sessionId}/gated-audio.wav?vad_min_speech_ms=${appliedParams.minSpeechMs}&vad_snr_threshold_db=${appliedParams.snrThresholdDb}`
      : `/api/sessions/${sessionId}/audio/user.wav`
    : ""

  return (
    <div className="flex flex-1 flex-col overflow-hidden bg-background/20">
      <div className="flex flex-1 overflow-hidden">
        {/* Main Timeline Panel */}
        <div className="flex flex-1 flex-col overflow-y-auto p-6 space-y-6">
          {/* Header Card */}
          <div className="flex items-center justify-between bg-card/40 backdrop-blur-md border border-border/60 rounded-xl p-5 shadow-sm">
            <div>
              <h2 className="text-[16px] xl:text-[18px] font-bold text-foreground flex items-center gap-2">
                <FileAudio className="text-signal size-5" />
                VAD Interruption Debugger
              </h2>
              <p className="text-[12px] text-muted-foreground mt-1">
                Upload a loan-call audio recording (MP3/WAV) to diagnose turns, backchannels, and interruptions.
              </p>
            </div>
            {sessionId && (
              <div className="flex items-center gap-3">
                <Button
                  onClick={handleDenoise}
                  disabled={denoising || replaying}
                  className="font-mono text-[11px] font-bold px-4 py-2 flex items-center gap-1.5 bg-secondary border border-border text-foreground hover:bg-card shadow disabled:opacity-50"
                >
                  <Sliders className="size-4 text-signal" />
                  {denoising ? "CLEANING AUDIO..." : "CLEAN AUDIO"}
                </Button>
                <Button
                  onClick={replaying ? stopReplaySimulation : startReplaySimulation}
                  disabled={denoising}
                  className={`font-mono text-[11px] font-bold px-4 py-2 flex items-center gap-1.5 shadow ${
                    replaying
                      ? "bg-destructive text-destructive-foreground hover:bg-destructive/80"
                      : "bg-signal text-background hover:bg-signal/85 animate-pulse-ring"
                  }`}
                >
                  <Activity className="size-4" />
                  {replaying ? "STOP SIMULATION" : "SIMULATE GEMINI REPLAY"}
                </Button>
                <Button
                  variant="outline"
                  onClick={handleDownload}
                  disabled={denoising || replaying || !sessionId}
                  className="font-mono text-[11px] font-bold px-4 py-2 flex items-center gap-1.5 bg-background border-border shadow-sm hover:bg-muted"
                  title="Download the current audio"
                >
                  <Download className="size-4 text-muted-foreground" />
                  DOWNLOAD
                </Button>
              </div>
            )}
          </div>

          {/* Upload & Dashboard Core */}
          {!analysis ? (
            <div
              onDragOver={handleDragOver}
              onDragLeave={handleDragLeave}
              onDrop={handleDrop}
              className={`flex flex-col items-center justify-center border-2 border-dashed rounded-xl h-80 transition-all duration-300 ${
                isDragOver ? "border-signal bg-signal/5" : "border-border/60 bg-card/10 hover:bg-card/20"
              }`}
            >
              <div className="flex flex-col items-center justify-center space-y-4 max-w-sm text-center">
                <div className="p-4 rounded-full bg-secondary/50 border border-border text-signal">
                  <Upload className="size-8" />
                </div>
                <div>
                  <h3 className="font-bold text-foreground text-[14px]">
                    {uploading ? "Processing Audio..." : "Upload Call Recording"}
                  </h3>
                  <p className="text-[11.5px] text-muted-foreground mt-1">
                    {uploading
                      ? "Decoding, resampling to 16kHz mono PCM, and indexing..."
                      : "Drag & drop an MP3/WAV file here, or click to choose from your computer."}
                  </p>
                </div>
                {!uploading && (
                  <label className="cursor-pointer">
                    <span className="inline-flex h-9 items-center justify-center rounded-md bg-signal px-4 text-[11.5px] font-bold font-mono text-background hover:bg-signal/90 shadow">
                      CHOOSE FILE
                    </span>
                    <input
                      type="file"
                      accept="audio/mp3,audio/wav,audio/mpeg"
                      className="hidden"
                      onChange={(e) => {
                        const file = e.target.files?.[0]
                        if (file) handleFileUpload(file)
                      }}
                    />
                  </label>
                )}
              </div>
            </div>
          ) : (
            <div className="flex flex-col space-y-6">
              {/* Waveform Visualization Card */}
              <div className="bg-card/30 border border-border/50 rounded-xl p-5 shadow-sm space-y-4">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-[12px] bg-secondary border border-border px-2.5 py-1 rounded text-foreground/80 font-bold">
                      FILE: {filename}
                    </span>
                    <span className="font-mono text-[11.5px] text-muted-foreground">
                      ({formatTime(analysis.duration_ms / 1000.0)})
                    </span>
                    {geminiView && (
                      <span className="font-mono text-[10px] font-bold bg-signal/15 border border-signal/40 text-signal px-2 py-0.5 rounded flex items-center gap-1">
                        <Sparkles className="size-3" /> GEMINI VIEW
                      </span>
                    )}
                  </div>
                  <div className="font-mono text-[13px] font-bold text-signal tabular-nums">
                    {formatTime(currentTime)} / {formatTime(activeDurationMs / 1000.0)}
                  </div>
                </div>

                {/* Timeline Component */}
                <WaveformTimeline
                  peaks={activePeaks}
                  timeline={activeTimeline}
                  durationMs={activeDurationMs}
                  currentTime={currentTime}
                  onSeek={handleSeek}
                  replayEvents={geminiView ? [] : replayEvents}
                />

                {/* Legend / View note + transport */}
                <div className="flex flex-wrap items-center justify-between gap-4 pt-3 border-t border-border/45">
                  {geminiView ? (
                    <div className="flex items-center gap-2 text-[10px] font-mono text-muted-foreground">
                      <div className="size-3 rounded bg-[rgba(20,184,166,0.3)] border border-teal-500" />
                      <span>
                        ONLY AUDIO SENT TO GEMINI — {formatTime(activeDurationMs / 1000.0)} of{" "}
                        {formatTime(analysis.duration_ms / 1000.0)}
                      </span>
                    </div>
                  ) : (
                    <div className="flex items-center gap-4 text-xs font-mono">
                      <div className="flex items-center gap-1.5">
                        <div className="size-3 rounded bg-secondary border border-border/80" />
                        <span className="text-muted-foreground text-[10px]">SILENCE (GATED)</span>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <div className="size-3 rounded bg-[rgba(239,68,68,0.3)] border border-red-500" />
                        <span className="text-muted-foreground text-[10px]">FILTERED BACKCHANNEL</span>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <div className="size-3 rounded bg-[rgba(168,85,247,0.3)] border border-purple-400" />
                        <span className="text-muted-foreground text-[10px]">GATED PREFIX</span>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <div className="size-3 rounded bg-[rgba(20,184,166,0.3)] border border-teal-500" />
                        <span className="text-muted-foreground text-[10px]">SPEECH (STREAMING)</span>
                      </div>
                    </div>
                  )}

                  {/* Transport controls + Gemini-view toggle */}
                  <div className="flex items-center gap-1.5">
                    <button
                      onClick={toggleGeminiView}
                      title="Toggle between the full recording and only the audio sent to Gemini"
                      className={`font-mono text-[10px] font-bold px-3 py-1.5 rounded-full border flex items-center gap-1.5 transition-colors ${
                        geminiView
                          ? "bg-signal text-background border-signal shadow"
                          : "bg-secondary text-muted-foreground border-border hover:text-foreground"
                      }`}
                    >
                      <Sparkles className="size-3.5" />
                      {geminiView ? "GEMINI VIEW: ON" : "GEMINI VIEW"}
                    </button>
                    <span className="mx-1 h-5 w-px bg-border/70" />
                    <Button variant="ghost" size="icon-sm" onClick={handleReset} title="Restart (Home)">
                      <RotateCcw className="size-4 text-muted-foreground hover:text-foreground" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => seekBy(-10)}
                      title="Back 10s (Shift+Left)"
                      className="font-mono text-[10px] text-muted-foreground hover:text-foreground tabular-nums"
                    >
                      −10s
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => seekBy(-5)}
                      title="Back 5s (Left / J)"
                      className="font-mono text-[10px] text-muted-foreground hover:text-foreground tabular-nums"
                    >
                      −5s
                    </Button>
                    <Button
                      onClick={togglePlayback}
                      title="Play/Pause (Space / K)"
                      className="h-8 px-4 rounded-full bg-signal text-background hover:bg-signal/85 flex items-center gap-2 shadow font-mono text-[11px] font-bold"
                    >
                      {isPlaying ? (
                        <>
                          <Pause className="size-3.5" /> PAUSE
                        </>
                      ) : (
                        <>
                          <Play className="size-3.5" /> PLAY
                        </>
                      )}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => seekBy(5)}
                      title="Forward 5s (Right / L)"
                      className="font-mono text-[10px] text-muted-foreground hover:text-foreground tabular-nums"
                    >
                      +5s
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => seekBy(10)}
                      title="Forward 10s (Shift+Right)"
                      className="font-mono text-[10px] text-muted-foreground hover:text-foreground tabular-nums"
                    >
                      +10s
                    </Button>
                  </div>
                </div>
              </div>

              {/* Simulation Transcript & Logs */}
              <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
                <div className="md:col-span-2 bg-card/30 border border-border/50 rounded-xl p-5 flex flex-col h-80 shadow-sm">
                  <h3 className="text-xs font-mono font-bold text-foreground border-b border-border/55 pb-2 mb-3 flex items-center gap-1.5">
                    <MessageSquare className="size-4 text-signal" />
                    SIMULATION TRANSCRIPT LOG
                  </h3>
                  <div className="flex-1 overflow-y-auto space-y-3 pr-2 font-mono text-[11.5px] leading-relaxed">
                    {transcript.length === 0 ? (
                      <div className="h-full flex flex-col items-center justify-center text-center text-muted-foreground text-[11px] space-y-1">
                        <span>No replay simulation active.</span>
                        <span>Click "Simulate Gemini Replay" above to watch turns in real-time.</span>
                      </div>
                    ) : (
                      transcript.map((line, i) => {
                        const isSystem = line.speaker === "System"
                        const isUser = line.speaker === "User"
                        const isInterrupt = line.text.includes("Interruption")

                        return (
                          <div
                            key={i}
                            className={`p-2 rounded-lg border text-left ${
                              isSystem
                                ? isInterrupt
                                  ? "bg-destructive/10 border-destructive/35 text-destructive font-bold"
                                  : "bg-secondary/50 border-border text-muted-foreground"
                                : isUser
                                  ? "bg-teal-500/5 border-teal-500/30 text-teal-400"
                                  : "bg-signal/5 border-signal/25 text-signal"
                            }`}
                          >
                            <div className="flex items-center justify-between text-[10px] opacity-75 font-bold mb-1">
                              <span>{line.speaker.toUpperCase()}</span>
                              <span>{formatTime(line.t_offset_ms / 1000.0)}</span>
                            </div>
                            <div>{line.text}</div>
                          </div>
                        )
                      })
                    )}
                  </div>
                </div>

                {/* Analysis Parameters Sidebar */}
                <div className="bg-card/30 border border-border/50 rounded-xl p-5 flex flex-col h-80 shadow-sm space-y-4">
                  <h3 className="text-xs font-mono font-bold text-foreground border-b border-border/55 pb-2 flex items-center gap-1.5">
                    <Sliders className="size-4 text-signal" />
                    GATING CONTROLS
                  </h3>
                  <div className="space-y-4 text-left">
                    <div className="space-y-2">
                      <div className="flex items-center justify-between font-mono text-[11px]">
                        <span className="text-muted-foreground">MIN TURN DURATION</span>
                        <span className="text-signal font-bold">{minSpeechMs} ms</span>
                      </div>
                      <input
                        type="range"
                        min="100"
                        max="1500"
                        step="50"
                        value={minSpeechMs}
                        onChange={(e) => setMinSpeechMs(Number(e.target.value))}
                        disabled={applyingParams || replaying}
                        className="w-full h-1 bg-secondary rounded-lg appearance-none cursor-pointer accent-signal disabled:opacity-50"
                      />
                      <p className="text-[10px] text-muted-foreground font-mono leading-tight">
                        Discards any speech segment shorter than this threshold to filter backchannels.
                      </p>
                    </div>

                    <div className="space-y-2">
                      <div className="flex items-center justify-between font-mono text-[11px]">
                        <span className="text-muted-foreground">DYNAMIC SNR GATE</span>
                        <span className="text-signal font-bold">{snrThresholdDb} dB</span>
                      </div>
                      <input
                        type="range"
                        min="3"
                        max="30"
                        step="1"
                        value={snrThresholdDb}
                        onChange={(e) => setSnrThresholdDb(Number(e.target.value))}
                        disabled={applyingParams || replaying}
                        className="w-full h-1 bg-secondary rounded-lg appearance-none cursor-pointer accent-signal disabled:opacity-50"
                      />
                      <p className="text-[10px] text-muted-foreground font-mono leading-tight">
                        Filters out any signals less than this many dB louder than the dynamic noise floor estimate.
                      </p>
                    </div>

                    <Button
                      onClick={handleApplyParams}
                      disabled={applyingParams || replaying}
                      className="w-full font-mono font-bold text-[11px] h-9 bg-secondary border border-border text-foreground hover:bg-card flex items-center justify-center shadow"
                    >
                      {applyingParams ? "APPLYING..." : "RECALCULATE TIMELINE"}
                    </Button>
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Hidden audio element to drive playhead */}
      {sessionId && (
        <audio
          ref={audioRef}
          src={audioSrc}
          preload="auto"
          className="hidden"
        />
      )}
    </div>
  )
}
