import React from "react"
import { useVoiceSession } from "./VoiceSessionContext"

const SEGMENTS = 16

export const MicLevelIndicator = React.memo(() => {
  const { micLevel, status, muted } = useVoiceSession()
  const active = status === "live" && !muted
  const lit = Math.round(micLevel * SEGMENTS)

  return (
    <div className="flex items-center gap-2.5">
      <span className="font-mono text-[9px] font-medium tracking-wide text-muted-foreground">
        Mic
      </span>
      <div className="flex h-4 items-end gap-[2px]">
        {Array.from({ length: SEGMENTS }).map((_, i) => {
          const on = active && i < lit
          // green → amber → red across the meter (peak warning zone).
          // text color matches the segment so the currentColor glow tints correctly.
          const tone =
            i >= SEGMENTS - 3
              ? "bg-destructive text-destructive"
              : i >= SEGMENTS - 7
                ? "bg-amber text-amber"
                : "bg-signal text-signal"
          return (
            <span
              key={i}
              className={`w-[3px] rounded-[1px] transition-all duration-75 ${
                on ? tone : "bg-border/70"
              }`}
              style={{ height: `${30 + (i / SEGMENTS) * 70}%` }}
            />
          )
        })}
      </div>
    </div>
  )
})

MicLevelIndicator.displayName = "MicLevelIndicator"
