import React, { useRef, useEffect, useCallback } from "react"

interface VadSegment {
  start_ms: number
  end_ms: number
  state: "silence" | "filtered_backchannel" | "gated_prefix" | "speech_streaming"
}

interface WaveformTimelineProps {
  peaks: number[]
  timeline: VadSegment[]
  durationMs: number
  currentTime: number // in seconds
  onSeek: (time: number) => void
  replayEvents?: Array<{ t_offset_ms: number; type: string }>
}

const STATE_COLORS: Record<string, { bg: string; wave: string; glow: string }> = {
  silence: {
    bg: "rgba(30, 41, 59, 0.1)", // dark slate, extremely subtle
    wave: "rgba(148, 163, 184, 0.25)", // muted gray peaks
    glow: "rgba(0, 0, 0, 0)",
  },
  filtered_backchannel: {
    bg: "rgba(239, 68, 68, 0.08)", // subtle red background
    wave: "rgb(239, 68, 68)", // bright coral red peaks
    glow: "rgba(239, 68, 68, 0.4)",
  },
  gated_prefix: {
    bg: "rgba(168, 85, 247, 0.06)", // subtle purple background
    wave: "rgb(192, 132, 252)", // lavender purple peaks
    glow: "rgba(168, 85, 247, 0.3)",
  },
  speech_streaming: {
    bg: "rgba(20, 184, 166, 0.08)", // subtle teal background
    wave: "rgb(20, 184, 166)", // glowing teal peaks
    glow: "rgba(20, 184, 166, 0.6)",
  },
}

export function WaveformTimeline({
  peaks,
  timeline,
  durationMs,
  currentTime,
  onSeek,
  replayEvents = [],
}: WaveformTimelineProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null)

  const isScrubbingRef = useRef(false)

  const seekToPosition = useCallback(
    (clientX: number) => {
      const canvas = canvasRef.current
      if (!canvas || durationMs <= 0) return

      const rect = canvas.getBoundingClientRect()
      const x = clientX - rect.left
      const percentage = Math.max(0, Math.min(1, x / rect.width))
      const targetTimeSec = (percentage * durationMs) / 1000.0
      onSeek(targetTimeSec)
    },
    [durationMs, onSeek]
  )

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      const canvas = canvasRef.current
      if (!canvas || durationMs <= 0) return

      canvas.setPointerCapture(e.pointerId)
      isScrubbingRef.current = true
      seekToPosition(e.clientX)
    },
    [durationMs, seekToPosition]
  )

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (!isScrubbingRef.current) return
      seekToPosition(e.clientX)
    },
    [seekToPosition]
  )

  const handlePointerUp = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (isScrubbingRef.current) {
        canvasRef.current?.releasePointerCapture(e.pointerId)
        isScrubbingRef.current = false
      }
    },
    []
  )

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return

    const ctx = canvas.getContext("2d")
    if (!ctx) return

    // Handle high-DPI displays
    const dpr = window.devicePixelRatio || 1
    const rect = canvas.getBoundingClientRect()
    canvas.width = rect.width * dpr
    canvas.height = rect.height * dpr
    ctx.scale(dpr, dpr)

    const width = rect.width
    const height = rect.height
    const centerY = height / 2

    // Clear canvas
    ctx.clearRect(0, 0, width, height)

    if (durationMs <= 0 || peaks.length === 0) {
      // Render placeholder
      ctx.fillStyle = "rgba(148, 163, 184, 0.2)"
      ctx.font = "12px monospace"
      ctx.textAlign = "center"
      ctx.fillText("No audio analysis loaded", width / 2, centerY + 4)
      return
    }

    // 1. Draw segment background colors based on VAD state
    timeline.forEach((seg) => {
      const startX = (seg.start_ms / durationMs) * width
      const endX = (seg.end_ms / durationMs) * width
      const segWidth = endX - startX

      if (segWidth <= 0) return

      const colors = STATE_COLORS[seg.state] || STATE_COLORS.silence
      ctx.fillStyle = colors.bg
      ctx.fillRect(startX, 0, segWidth, height)
    })

    // 2. Draw Waveform Peaks
    const barWidth = Math.max(1.5, width / peaks.length - 1)
    peaks.forEach((peak, i) => {
      const x = i * (width / peaks.length)
      const peakTimeMs = (x / width) * durationMs
      
      // Find matching VAD segment state for this peak's timestamp
      const segment = timeline.find((s) => peakTimeMs >= s.start_ms && peakTimeMs <= s.end_ms)
      const state = segment ? segment.state : "silence"
      const colors = STATE_COLORS[state] || STATE_COLORS.silence

      // Scale height relative to canvas height
      const peakHeight = Math.max(2, peak * (height - 8))
      const topY = centerY - peakHeight / 2

      ctx.fillStyle = colors.wave
      
      // Apply a subtle glow for streaming speech
      if (state === "speech_streaming") {
        ctx.shadowColor = colors.glow
        ctx.shadowBlur = 4
      } else {
        ctx.shadowBlur = 0
      }

      ctx.beginPath()
      ctx.roundRect(x, topY, barWidth, peakHeight, 1)
      ctx.fill()
    })

    // Reset shadow for subsequent drawings
    ctx.shadowBlur = 0

    // 3. Draw Replay Events (e.g. Gemini Interruptions or turns)
    replayEvents.forEach((ev) => {
      const x = (ev.t_offset_ms / durationMs) * width
      if (x < 0 || x > width) return

      if (ev.type === "interrupt") {
        // Draw Interruption line (bright neon red lightning bolt style)
        ctx.strokeStyle = "rgb(239, 68, 68)"
        ctx.lineWidth = 2
        ctx.beginPath()
        ctx.moveTo(x, 0)
        ctx.lineTo(x, height)
        ctx.stroke()

        // Draw small red circle marker at top
        ctx.fillStyle = "rgb(239, 68, 68)"
        ctx.beginPath()
        ctx.arc(x, 6, 4, 0, 2 * Math.PI)
        ctx.fill()
      } else if (ev.type === "turn_complete") {
        // Draw Turn Complete line (neon green)
        ctx.strokeStyle = "rgb(34, 197, 94)"
        ctx.lineWidth = 1.5
        ctx.setLineDash([4, 4])
        ctx.beginPath()
        ctx.moveTo(x, 0)
        ctx.lineTo(x, height)
        ctx.stroke()
        ctx.setLineDash([])
      }
    })

    // 4. Draw Playhead (Sweeping vertical timeline marker)
    const playheadX = ((currentTime * 1000) / durationMs) * width
    if (playheadX >= 0 && playheadX <= width) {
      // Glow effect for the playhead
      ctx.shadowColor = "rgb(20, 184, 166)"
      ctx.shadowBlur = 8

      ctx.strokeStyle = "rgb(255, 255, 255)"
      ctx.lineWidth = 1.5
      ctx.beginPath()
      ctx.moveTo(playheadX, 0)
      ctx.lineTo(playheadX, height)
      ctx.stroke()

      // Handle dot at center
      ctx.fillStyle = "rgb(20, 184, 166)"
      ctx.beginPath()
      ctx.arc(playheadX, centerY, 4, 0, 2 * Math.PI)
      ctx.fill()

      ctx.shadowBlur = 0
    }
  }, [peaks, timeline, durationMs, currentTime, replayEvents])

  return (
    <div className="relative w-full h-32 rounded-xl border border-border/60 bg-card/10 overflow-hidden shadow-inner">
      {/* Waveform Canvas */}
      <canvas
        ref={canvasRef}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        className="w-full h-full cursor-ew-resize touch-none"
        title="Click or drag to scrub playback position"
      />
    </div>
  )
}
