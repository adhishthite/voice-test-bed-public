import React, { useState } from "react"
import { Play, Square, Mic, MicOff, CornerDownLeft } from "lucide-react"
import { Button } from "@/components/ui/button"
import { useVoiceSession } from "./VoiceSessionContext"
import { ChatHistory } from "./ChatHistory"
import { MicLevelIndicator } from "./MicLevelIndicator"
import { Oscilloscope } from "./Oscilloscope"

export function ChatArea() {
  const [textInput, setTextInput] = useState("")
  const { status, muted, start, end, sendMessage, toggleMute, systemPrompt, vadConfig, vadActive, vadState, denoiseConfig, denoiseActive, denoiseMs, vadMs, customTools } =
    useVoiceSession()

  const idle = status === "disconnected"
  const live = status === "live"
  const handleStart = () => start(systemPrompt, vadConfig, denoiseConfig, customTools)

  const submit = () => {
    if (textInput.trim()) {
      sendMessage(textInput)
      setTextInput("")
    }
  }

  return (
    <div className="flex h-full flex-col">
      {/* Transport rail */}
      <div className="flex flex-none border-b border-border/50 bg-card/40 backdrop-blur-sm">
        <div className="mx-auto flex w-full max-w-5xl items-center gap-3 px-4 py-3 xl:py-3.5 3xl:py-4 4xl:py-4.5 5xl:py-6">
          <Button
            onClick={handleStart}
            disabled={!idle}
            className="h-9 xl:h-10 3xl:h-11 4xl:h-12 5xl:h-14 gap-2 rounded-md bg-signal px-4 text-[13px] xl:text-[13.5px] 2xl:text-[14px] 3xl:text-[14.5px] 4xl:text-[15.5px] 5xl:text-[17px] font-semibold text-primary-foreground shadow-sm hover:bg-signal hover:brightness-105 disabled:shadow-none"
          >
            <Play className="size-3.5 xl:size-4 3xl:size-4.5 4xl:size-5 5xl:size-6 fill-current" /> Start Call
          </Button>
          <Button
            onClick={end}
            disabled={idle}
            variant="destructive"
            className="h-9 xl:h-10 3xl:h-11 4xl:h-12 5xl:h-14 gap-2 rounded-md px-4 text-[13px] xl:text-[13.5px] 2xl:text-[14px] 3xl:text-[14.5px] 4xl:text-[15.5px] 5xl:text-[17px] font-semibold"
          >
            <Square className="size-3 xl:size-3.5 3xl:size-4 4xl:size-4.5 5xl:size-5.5 fill-current" /> End
          </Button>
          <Button
            onClick={toggleMute}
            disabled={idle}
            variant="outline"
            className={`h-9 xl:h-10 3xl:h-11 4xl:h-12 5xl:h-14 gap-2 rounded-md px-4 text-[13px] xl:text-[13.5px] 2xl:text-[14px] 3xl:text-[14.5px] 4xl:text-[15.5px] 5xl:text-[17px] font-medium ${
              muted ? "border-amber/40 text-amber" : "text-muted-foreground hover:text-foreground"
            }`}
          >
            {muted ? <MicOff className="size-3.5 xl:size-4 3xl:size-4.5 4xl:size-5 5xl:size-6" /> : <Mic className="size-3.5 xl:size-4 3xl:size-4.5 4xl:size-5 5xl:size-6" />}
            {muted ? "Muted" : "Mute"}
          </Button>

          {live && vadActive && (
            <div className="flex items-center gap-1.5 rounded-full border border-border/60 bg-background/40 px-2.5 py-1 xl:px-3 xl:py-1.5 3xl:px-3.5 3xl:py-2 4xl:px-4 4xl:py-2.5 5xl:px-5 5xl:py-3.5">
              <span
                className={`size-1.5 3xl:size-2 rounded-full transition-colors ${
                  vadState === "speech"
                    ? "bg-signal animate-pulse-ring"
                    : "bg-muted-foreground/40"
                }`}
              />
              <span className="font-mono text-[10px] xl:text-[10.5px] 3xl:text-[11px] 4xl:text-[12px] 5xl:text-[13px] tracking-tight text-muted-foreground">
                vad {vadState === "speech" ? <span className="text-signal">speech</span> : "silence"}
                {vadMs != null && (
                  <span className="ml-1 text-foreground/80">· {Math.round(vadMs)} ms</span>
                )}
              </span>
            </div>
          )}

          {live && denoiseActive && (
            <div className="flex items-center gap-1.5 rounded-full border border-cyan/25 bg-cyan/[0.05] px-2.5 py-1 xl:px-3 xl:py-1.5 3xl:px-3.5 3xl:py-2 4xl:px-4 4xl:py-2.5 5xl:px-5 5xl:py-3.5">
              <span className="size-1.5 3xl:size-2 rounded-full bg-cyan" />
              <span className="font-mono text-[10px] xl:text-[10.5px] 3xl:text-[11px] 4xl:text-[12px] 5xl:text-[13px] tracking-tight text-cyan/90">
                dfn {denoiseMs != null ? `${Math.round(denoiseMs)} ms` : "denoise"}
              </span>
            </div>
          )}

          <div className="ml-auto">
            <MicLevelIndicator />
          </div>
        </div>
      </div>

      {/* Scope */}
      <div className="mx-auto w-full max-w-5xl flex-none px-4 pb-1 pt-4 xl:pt-6 3xl:pt-8 4xl:pt-10 5xl:pt-14">
        <Oscilloscope />
      </div>

      {/* Session log */}
      <ChatHistory />

      {/* Command line */}
      <div className="flex-none border-t border-border/50 bg-card/40 p-4 xl:p-5 3xl:p-6 4xl:p-8 5xl:p-11 backdrop-blur-sm">
        <div className="mx-auto flex max-w-3xl items-center gap-2 rounded-lg border border-border/70 bg-background/70 px-3 py-2 xl:py-2.5 3xl:py-3 4xl:py-3.5 5xl:py-4.5 transition-colors focus-within:border-signal/40">
          <span className={`font-mono text-sm xl:text-base 3xl:text-lg 4xl:text-xl 5xl:text-2xl ${live ? "text-signal" : "text-muted-foreground/50"}`}>›</span>
          <input
            value={textInput}
            onChange={(e) => setTextInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") submit()
            }}
            placeholder={live ? "inject a text turn…" : "start a call to transmit"}
            disabled={!live}
            className="flex-1 bg-transparent font-mono text-[13px] xl:text-[14px] 3xl:text-[15px] 4xl:text-[16px] 5xl:text-[18px] text-foreground placeholder:text-muted-foreground/50 focus:outline-none disabled:cursor-not-allowed"
          />
          <button
            onClick={submit}
            disabled={!live || !textInput.trim()}
            className="flex items-center gap-1 rounded border border-border/60 px-1.5 py-0.5 font-mono text-[10px] xl:text-[11px] 3xl:text-[11.5px] 4xl:text-[12.5px] 5xl:text-[14px] tracking-tight text-muted-foreground transition-colors enabled:hover:border-signal/40 enabled:hover:text-signal disabled:opacity-40"
          >
            <CornerDownLeft className="size-3 3xl:size-3.5 4xl:size-4 5xl:size-5" /> send
          </button>
        </div>
      </div>
    </div>
  )
}
