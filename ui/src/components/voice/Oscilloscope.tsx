import React, { useEffect, useRef } from "react"
import { useVoiceSession } from "./VoiceSessionContext"

/**
 * Live dual-trace oscilloscope.
 *
 * Renders two time-domain waveforms on a single CRT-style canvas:
 *   - signal green = caller (mic input)
 *   - warm amber   = agent  (model output)
 *
 * It pulls AnalyserNodes lazily via `getAnalysers()` every frame, so it
 * tolerates the output AudioContext being created after playback begins.
 * When disconnected it draws a softly drifting baseline ("no signal").
 */

type Palette = {
  signal: string
  amber: string
  grid: string
  axis: string
  idle: string
}

function readPalette(): Palette {
  const css = getComputedStyle(document.documentElement)
  const hsl = (name: string, alpha = 1) => {
    const v = css.getPropertyValue(name).trim()
    return v ? `hsl(${v} / ${alpha})` : "#7dd34f"
  }
  return {
    signal: hsl("--signal"),
    amber: hsl("--amber"),
    grid: hsl("--grid-line", 0.07),
    axis: hsl("--grid-line", 0.16),
    idle: hsl("--grid-line", 0.35),
  }
}

export const Oscilloscope = React.memo(() => {
  const { getAnalysers, status, speaking } = useVoiceSession()
  const canvasRef = useRef<HTMLCanvasElement>(null)

  // Keep the latest reactive values in refs so the rAF loop reads fresh data
  // without being torn down and rebuilt on every render.
  const statusRef = useRef(status)
  const speakingRef = useRef(speaking)
  statusRef.current = status
  speakingRef.current = speaking

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext("2d")
    if (!ctx) return

    let palette = readPalette()
    const themeObserver = new MutationObserver(() => {
      palette = readPalette()
    })
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class"],
    })

    let width = 0
    let height = 0
    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      const rect = canvas.getBoundingClientRect()
      width = rect.width
      height = rect.height
      canvas.width = Math.max(1, Math.floor(width * dpr))
      canvas.height = Math.max(1, Math.floor(height * dpr))
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    }
    resize()
    const ro = new ResizeObserver(resize)
    ro.observe(canvas)

    const inBuf = new Uint8Array(2048)
    const outBuf = new Uint8Array(2048)
    let raf = 0
    let t = 0

    const NUM_BARS = 42
    const inSmooth = new Float32Array(NUM_BARS)
    const outSmooth = new Float32Array(NUM_BARS)

    const drawSymmetricBars = (
      analyser: AnalyserNode | null,
      buf: Uint8Array<ArrayBuffer>,
      color: string,
      smoothArr: Float32Array
    ): number => {
      if (!analyser) return 0
      analyser.getByteFrequencyData(buf)
      
      const mid = height / 2
      let peak = 0

      ctx.lineWidth = 4
      ctx.lineCap = "round"
      ctx.strokeStyle = color
      ctx.shadowColor = color
      ctx.shadowBlur = 12
      
      const barWidth = 4
      const gap = 6
      const totalWidth = NUM_BARS * barWidth + (NUM_BARS - 1) * gap
      const startX = (width - totalWidth) / 2

      ctx.beginPath()
      // Center the frequencies to look like a typical symmetric waveform 
      // (low frequencies in center, tapering off to the edges).
      for (let i = 0; i < NUM_BARS; i++) {
        // Distance from center (0 to 1)
        const distFromCenter = Math.abs(i - (NUM_BARS - 1) / 2) / ((NUM_BARS - 1) / 2)
        // Map center to low freq (bin 0), edges to higher freq (e.g. bin 150)
        const binIndex = Math.floor(distFromCenter * 150)
        
        const val = buf[binIndex] / 255.0
        if (val > peak) peak = val
        
        // Exponential moving average for smooth bar dropping
        smoothArr[i] = Math.max(val, smoothArr[i] * 0.8)
        
        // Scale height so it looks nice
        const h = Math.max(3, smoothArr[i] * (height * 0.35))
        const x = startX + i * (barWidth + gap)
        
        ctx.moveTo(x, mid - h)
        ctx.lineTo(x, mid + h)
      }
      ctx.stroke()
      ctx.shadowBlur = 0
      ctx.lineCap = "butt"
      return peak
    }

    const drawIdleBars = () => {
      const mid = height / 2
      ctx.lineWidth = 4
      ctx.lineCap = "round"
      ctx.strokeStyle = palette.idle
      
      const barWidth = 4
      const gap = 6
      const totalWidth = NUM_BARS * barWidth + (NUM_BARS - 1) * gap
      const startX = (width - totalWidth) / 2

      ctx.beginPath()
      for (let i = 0; i < NUM_BARS; i++) {
        // A slow, gentle sine wave pulsing across the bars
        const phase = i * 0.2 + t * 0.03
        const wobble = (Math.sin(phase) * 0.5 + 0.5) * 6
        const h = Math.max(3, wobble)
        const x = startX + i * (barWidth + gap)
        
        ctx.moveTo(x, mid - h)
        ctx.lineTo(x, mid + h)
      }
      ctx.stroke()
      ctx.lineCap = "butt"
    }

    const render = () => {
      t += 1
      ctx.clearRect(0, 0, width, height)

      const { input, output } = getANALYSERS()

      if (statusRef.current === "live") {
        // If agent is speaking, draw it. Draw caller slightly faded if speaking over.
        if (speakingRef.current) {
          drawSymmetricBars(output, outBuf, palette.amber, outSmooth)
        } else {
          drawSymmetricBars(input, inBuf, palette.signal, inSmooth)
        }
      } else {
        drawIdleBars()
      }

      raf = requestAnimationFrame(render)
    }

    // tiny indirection so the closure always hits the latest accessor
    const getANALYSERS = () => getAnalysers()

    raf = requestAnimationFrame(render)
    return () => {
      cancelAnimationFrame(raf)
      ro.disconnect()
      themeObserver.disconnect()
    }
  }, [getAnalysers])

  const live = status === "live"

  return (
    <div className="relative w-full flex flex-col items-center justify-center">
      <div className="pointer-events-none absolute right-4 top-0 z-10 flex items-center gap-3 font-mono text-[9px] tracking-wide">
        <span className="flex items-center gap-1.5 text-signal">
          <span className="size-1.5 rounded-full bg-signal" />
          caller
        </span>
        <span
          className={`flex items-center gap-1.5 text-amber transition-opacity duration-300 ${
            speaking ? "opacity-100" : "opacity-35"
          }`}
        >
          <span className="size-1.5 rounded-full bg-amber" />
          agent
        </span>
      </div>

      <canvas ref={canvasRef} className="block h-[150px] xl:h-[180px] 3xl:h-[220px] 4xl:h-[260px] 5xl:h-[320px] w-full" />

      {!live && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <span className="font-mono text-[10px] tracking-[0.2em] text-muted-foreground/60">
            awaiting connection
          </span>
        </div>
      )}
    </div>
  )
})

Oscilloscope.displayName = "Oscilloscope"
