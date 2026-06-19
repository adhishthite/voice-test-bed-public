import React, { useEffect, useRef } from "react"
import { AlertTriangle, Gauge } from "lucide-react"
import { ScrollArea } from "@/components/ui/scroll-area"
import { useVoiceSession } from "./VoiceSessionContext"
import type { Message } from "@/hooks/useLiveSession"

function clock(ts: number) {
  const d = new Date(ts)
  return (
    String(d.getHours()).padStart(2, "0") +
    ":" +
    String(d.getMinutes()).padStart(2, "0") +
    ":" +
    String(d.getSeconds()).padStart(2, "0")
  )
}

function Entry({ msg }: { msg: Message }) {
  if (msg.kind === "sys") {
    // Errors/warnings get a prominent red treatment; routine notices stay as a
    // muted centered divider.
    if (msg.who === "error") {
      return (
        <div className="anim-rise my-1 flex justify-center">
          <div className="flex items-center gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-1.5">
            <AlertTriangle className="size-3 shrink-0 text-destructive" />
            <span className="font-mono text-[10px] xl:text-[11px] 3xl:text-[12px] 4xl:text-[13px] 5xl:text-[14px] tracking-wide text-destructive">
              {msg.text}
            </span>
          </div>
        </div>
      )
    }
    return (
      <div className="my-1 flex items-center justify-center gap-2 text-center">
        <span className="h-px w-8 bg-border/60" />
        <span className="font-mono text-[9px] xl:text-[10px] 3xl:text-[11px] 4xl:text-[12px] 5xl:text-[13px] tracking-wide text-muted-foreground/60">
          {msg.text}
        </span>
        <span className="h-px w-8 bg-border/60" />
      </div>
    )
  }

  if (msg.kind === "perf") {
    return (
      <div className="anim-rise my-1 flex justify-center">
        <div className="flex items-center gap-2 rounded-full border border-cyan/25 bg-cyan/[0.05] px-3 py-1">
          <Gauge className="size-3 shrink-0 text-cyan/80" />
          <span className="font-mono text-[9px] xl:text-[10px] 3xl:text-[10.5px] 4xl:text-[11.5px] 5xl:text-[12.5px] tracking-wide text-muted-foreground/60">
            latency
          </span>
          <span className="font-mono text-[10px] xl:text-[11px] 3xl:text-[12px] 4xl:text-[13px] 5xl:text-[14px] tracking-wide text-cyan/90">{msg.text}</span>
          <span className="font-mono text-[9px] xl:text-[10px] 3xl:text-[10.5px] 4xl:text-[11.5px] 5xl:text-[12.5px] text-muted-foreground/50">{clock(msg.ts)}</span>
        </div>
      </div>
    )
  }

  if (msg.kind === "tool") {
    return (
      <div className="anim-rise self-start">
        <div className="flex items-center gap-2 pb-1 pl-1">
          <span className="font-mono text-[9px] xl:text-[10px] 3xl:text-[10.5px] 4xl:text-[11.5px] 5xl:text-[12.5px] tracking-wide text-cyan">{msg.who}</span>
          <span className="font-mono text-[9px] xl:text-[10px] 3xl:text-[10.5px] 4xl:text-[11.5px] 5xl:text-[12.5px] text-muted-foreground/50">{clock(msg.ts)}</span>
        </div>
        <div className="max-w-[92%] rounded-lg border border-cyan/25 bg-cyan/[0.06] px-3.5 py-2.5 font-mono text-[11.5px] xl:text-[12.5px] 3xl:text-[13.5px] 4xl:text-[14.5px] 5xl:text-[16px] leading-relaxed text-cyan/90">
          <span className="mr-1.5 select-none text-cyan/50">ƒ</span>
          {msg.text}
        </div>
      </div>
    )
  }

  const isUser = msg.kind === "user"
  return (
    <div className={`anim-rise flex flex-col ${isUser ? "items-end self-end" : "items-start self-start"}`}>
      <div className="flex items-center gap-2 px-1 pb-1">
        <span
          className={`font-mono text-[9px] xl:text-[10px] 3xl:text-[10.5px] 4xl:text-[11.5px] 5xl:text-[12.5px] tracking-wide ${isUser ? "text-signal" : "text-amber"}`}
        >
          {msg.who}
        </span>
        <span className="font-mono text-[9px] xl:text-[10px] 3xl:text-[10.5px] 4xl:text-[11.5px] 5xl:text-[12.5px] text-muted-foreground/50">{clock(msg.ts)}</span>
      </div>
      <div
        className={`max-w-[85%] rounded-2xl px-4 py-2.5 text-[13.5px] xl:text-[14.5px] 2xl:text-[15px] 3xl:text-[16px] 4xl:text-[17.5px] 5xl:text-[19px] leading-relaxed shadow-sm ${
          isUser
            ? "rounded-tr-sm border border-signal/20 bg-signal/[0.07] text-foreground"
            : "rounded-tl-sm border border-amber/20 bg-amber/[0.06] text-foreground"
        }`}
      >
        <span className="whitespace-pre-wrap break-words">{msg.text}</span>
      </div>
    </div>
  )
}

export const ChatHistory = React.memo(() => {
  const { messages, status } = useVoiceSession()
  const endRef = useRef<HTMLDivElement>(null)
  // Whether the user is pinned to the bottom. Only auto-follow when true, so
  // scrolling up mid-call to read history isn't yanked back down.
  const stickRef = useRef(true)

  useEffect(() => {
    const vp = endRef.current?.closest(
      '[data-slot="scroll-area-viewport"]',
    ) as HTMLElement | null
    if (!vp) return
    const onScroll = () => {
      const dist = vp.scrollHeight - vp.scrollTop - vp.clientHeight
      stickRef.current = dist < 80
    }
    vp.addEventListener("scroll", onScroll, { passive: true })
    onScroll()
    return () => vp.removeEventListener("scroll", onScroll)
  }, [])

  useEffect(() => {
    if (stickRef.current) endRef.current?.scrollIntoView({ block: "end" })
  }, [messages])

  return (
    <ScrollArea className="min-h-0 flex-1 px-4 py-4">
      <div className="mx-auto flex max-w-3xl flex-col gap-4 pb-4">
        {messages.length === 0 && (
          <div className="mt-16 flex flex-col items-center gap-3 xl:gap-4 3xl:gap-5 text-center">
            <div className="flex items-center gap-1 opacity-40">
              {[6, 14, 9, 18, 11, 5].map((h, i) => (
                <span
                  key={i}
                  className="w-1 3xl:w-1.5 rounded-full bg-signal"
                  style={{ height: `${h}px` }}
                />
              ))}
            </div>
            <p className="font-mono text-[11px] xl:text-[12px] 3xl:text-[13px] 4xl:text-[14px] 5xl:text-[15.5px] tracking-wide text-muted-foreground/60">
              {status === "live" ? "channel open · speak now" : "transcript log empty"}
            </p>
            <p className="max-w-xs xl:max-w-sm 3xl:max-w-md 4xl:max-w-lg 5xl:max-w-xl text-[12px] xl:text-[13px] 3xl:text-[14px] 4xl:text-[15px] 5xl:text-[16.5px] text-muted-foreground/50">
              Start a call to open the duplex channel. Transcripts, tool calls and
              system events stream here in real time.
            </p>
          </div>
        )}
        {messages.map((msg) => (
          <Entry key={msg.id} msg={msg} />
        ))}
        <div ref={endRef} />
      </div>
    </ScrollArea>
  )
})

ChatHistory.displayName = "ChatHistory"
