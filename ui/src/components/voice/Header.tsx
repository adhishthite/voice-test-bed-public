import React, { useEffect, useState } from "react"
import { Moon, Sun, PanelLeftClose, PanelLeftOpen, Radio } from "lucide-react"
import { Button } from "@/components/ui/button"
import { useVoiceSession } from "./VoiceSessionContext"

const STATUS_TONE: Record<string, string> = {
  live: "text-signal",
  connecting: "text-amber",
  error: "text-destructive",
  disconnected: "text-muted-foreground",
}

function Clock() {
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 1000)
    return () => clearInterval(id)
  }, [])
  const hh = String(now.getUTCHours()).padStart(2, "0")
  const mm = String(now.getUTCMinutes()).padStart(2, "0")
  const ss = String(now.getUTCSeconds()).padStart(2, "0")
  return (
    <span className="font-mono text-[11px] xl:text-[12px] 2xl:text-[12.5px] 3xl:text-[13.5px] 4xl:text-[14.5px] 5xl:text-[16px] tabular-nums text-muted-foreground">
      {hh}:{mm}:<span className="text-foreground/70">{ss}</span>
      <span className="ml-1 text-[9px] xl:text-[10px] 3xl:text-[10.5px] 4xl:text-[11px] 5xl:text-[12px] text-muted-foreground/60">UTC</span>
    </span>
  )
}

function Stat({ label, value, tone }: { label: string; value: string; tone?: string }) {
  return (
    <div className="hidden items-baseline gap-1.5 md:flex">
      <span className="label-mono xl:text-[10.5px] 3xl:text-[11px] 4xl:text-[12px] 5xl:text-[13px]">{label}</span>
      <span className={`font-mono text-[11px] xl:text-[12px] 2xl:text-[12.5px] 3xl:text-[13.5px] 4xl:text-[14.5px] 5xl:text-[16px] ${tone ?? "text-foreground/80"}`}>{value}</span>
    </div>
  )
}

export function Header({
  isSidebarOpen,
  setIsSidebarOpen,
}: {
  isSidebarOpen: boolean
  setIsSidebarOpen: (v: boolean) => void
}) {
  const [isDark, setIsDark] = useState(false)
  const { sessionId, status, statusText, modelLabel, voiceLabel, activeView, setActiveView } = useVoiceSession()

  useEffect(() => {
    document.documentElement.classList.toggle("dark", isDark)
  }, [isDark])

  return (
    <header className="relative z-20 flex flex-none items-center justify-between gap-4 border-b border-border bg-card/70 px-4 xl:px-6 2xl:px-8 3xl:px-10 4xl:px-12 5xl:px-16 py-2.5 xl:py-3 3xl:py-4 4xl:py-4.5 5xl:py-5.5 backdrop-blur-xl">
      {/* hairline accent along the bottom edge */}
      <div className="pointer-events-none absolute inset-x-0 bottom-0 h-px bg-gradient-to-r from-transparent via-border to-transparent" />

      <div className="flex items-center gap-3 3xl:gap-4 4xl:gap-5 5xl:gap-6">
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={() => setIsSidebarOpen(!isSidebarOpen)}
          className="text-muted-foreground hover:text-foreground size-8 3xl:size-9 4xl:size-10 5xl:size-12"
          title={isSidebarOpen ? "Collapse control panel" : "Expand control panel"}
        >
          {isSidebarOpen ? <PanelLeftClose className="size-4 3xl:size-4.5 4xl:size-5 5xl:size-6" /> : <PanelLeftOpen className="size-4 3xl:size-4.5 4xl:size-5 5xl:size-6" />}
        </Button>

        <div className="flex items-center gap-2.5 3xl:gap-3 4xl:gap-4">
          <span className="grid size-8 3xl:size-9 4xl:size-10 5xl:size-12 place-items-center rounded-md border border-border bg-secondary text-signal">
            <Radio className="size-4 3xl:size-4.5 4xl:size-5 5xl:size-6" />
          </span>
          <div className="flex flex-col leading-none">
            <h1 className="font-display text-[15px] xl:text-[16px] 2xl:text-[17px] 3xl:text-[18px] 4xl:text-[19px] 5xl:text-[21px] font-bold tracking-tight text-foreground">
              VoiceTestBed
            </h1>
            <span className="mt-0.5 text-[11px] xl:text-[11.5px] 3xl:text-[12px] 4xl:text-[13px] 5xl:text-[14px] font-medium tracking-tight text-muted-foreground">
              Voice Agent Console
            </span>
          </div>
        </div>
      </div>

      {/* Navigation Tabs */}
      <div className="hidden sm:flex items-center gap-1 bg-background/50 border border-border/40 rounded-lg p-0.5 shadow-inner">
        <button
          onClick={() => setActiveView("console")}
          className={`px-4 py-1.5 rounded-md text-[11px] xl:text-[12px] font-mono font-bold tracking-tight transition-all duration-250 ${
            activeView === "console"
              ? "bg-signal text-background shadow-md"
              : "text-muted-foreground hover:text-foreground"
          }`}
        >
          LIVE CONSOLE
        </button>
        <button
          onClick={() => setActiveView("analysis")}
          className={`px-4 py-1.5 rounded-md text-[11px] xl:text-[12px] font-mono font-bold tracking-tight transition-all duration-250 ${
            activeView === "analysis"
              ? "bg-signal text-background shadow-md"
              : "text-muted-foreground hover:text-foreground"
          }`}
        >
          AUDIO ANALYSIS
        </button>
      </div>

      

      <div className="flex items-center gap-5 3xl:gap-6 4xl:gap-8 5xl:gap-10">
        <Stat label="ID" value={sessionId ? sessionId.slice(0, 8) : "—"} />
        <Stat label="MDL" value={modelLabel || "—"} />
        <Stat label="VOC" value={voiceLabel || "—"} />
        <Clock />

        <div className="flex items-center gap-2 rounded-full border border-border/70 bg-background/40 px-2.5 py-1 xl:px-3 xl:py-1.5 3xl:px-3.5 3xl:py-2 4xl:px-4 4xl:py-2.5 5xl:px-5 5xl:py-3.5">
          <span
            className={`size-1.5 3xl:size-2 rounded-full ${
              status === "live"
                ? "bg-signal animate-pulse-ring"
                : status === "connecting"
                  ? "bg-amber"
                  : status === "error"
                    ? "bg-destructive"
                    : "bg-muted-foreground/50"
            }`}
          />
          <span className={`font-mono text-[10px] xl:text-[11px] 3xl:text-[12px] 4xl:text-[13px] 5xl:text-[14px] tracking-tight ${STATUS_TONE[status] ?? "text-muted-foreground"}`}>
            {statusText}
          </span>
        </div>

        <div className="h-4 3xl:h-5 4xl:h-6 w-px bg-border" />

        <Button
          variant="ghost"
          size="icon-sm"
          className="text-muted-foreground hover:text-foreground size-8 3xl:size-9 4xl:size-10 5xl:size-12"
          onClick={() => setIsDark(!isDark)}
          title="Toggle theme"
        >
          {isDark ? <Sun className="size-4 3xl:size-4.5 4xl:size-5 5xl:size-6" /> : <Moon className="size-4 3xl:size-4.5 4xl:size-5 5xl:size-6" />}
        </Button>
      </div>
    </header>
  )
}
