import React, { useState } from "react"
import { RotateCcw, Tag, SlidersHorizontal, Wrench, Check, AudioLines, Lock, Waves } from "lucide-react"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Textarea } from "@/components/ui/textarea"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { Button } from "@/components/ui/button"
import { useVoiceSession } from "./VoiceSessionContext"
import type { VadConfig, DenoiseConfig } from "@/hooks/useLiveSession"

function SectionHeader({ icon, children }: { icon: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-2 text-signal/90">
      <span className="grid size-5 3xl:size-6 4xl:size-7 5xl:size-8 place-items-center rounded border border-signal/25 bg-signal/10">
        {icon}
      </span>
      <span className="label-mono !text-[10px] xl:!text-[10.5px] 3xl:!text-[11.5px] 4xl:!text-[12.5px] 5xl:!text-[14px] !tracking-[0.22em] text-foreground/90">{children}</span>
    </div>
  )
}

// Reflects the toolset wired into the backend's banking agent.
const ARMED_TOOLS = ["get_account_balance", "get_recent_transactions"]

export function ConfigSidebar({ onClose: _onClose }: { onClose: () => void }) {
  const { status, saveLabel, systemPrompt, setSystemPrompt, vadConfig, setVadConfig, denoiseConfig, setDenoiseConfig, customTools, setIsFunctionCallingModalOpen } = useVoiceSession()
  const [labelInput, setLabelInput] = useState("")
  const live = status === "live"

  const resetPrompt = () => {
    fetch("/api/config/default-prompt")
      .then((r) => r.json())
      .then((d) => setSystemPrompt(d.system_prompt))
      .catch((e) => console.error("Failed to reset prompt", e))
  }

  const setVad = <K extends keyof VadConfig>(key: K, value: VadConfig[K]) =>
    setVadConfig((c) => ({ ...c, [key]: value }))

  const setDenoise = <K extends keyof DenoiseConfig>(key: K, value: DenoiseConfig[K]) =>
    setDenoiseConfig((c) => ({ ...c, [key]: value }))

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-none items-center justify-between border-b border-border/60 px-4 xl:px-6 py-3 xl:py-3.5 3xl:py-4 4xl:py-4.5 5xl:py-5.5">
        <span className="label-mono xl:text-[11px] 3xl:text-[12px] 4xl:text-[13px] 5xl:text-[14.5px] !tracking-[0.24em] text-foreground/80">Control</span>
        <span className="font-mono text-[10px] xl:text-[11px] 3xl:text-[12px] 4xl:text-[13px] 5xl:text-[14px] tracking-tight text-muted-foreground">
          {live ? <span className="text-amber">applies next call</span> : "editable"}
        </span>
      </div>

      <ScrollArea className="min-h-0 flex-1">
        <div className="flex flex-col gap-7 xl:gap-8 3xl:gap-9 4xl:gap-10 5xl:gap-12 p-4 xl:p-5 3xl:p-6 4xl:p-8 5xl:p-10">
          {/* System Instructions */}
          <section className="flex flex-col gap-3 3xl:gap-4">
            <div className="flex items-center justify-between">
              <SectionHeader icon={<SlidersHorizontal className="size-3 3xl:size-3.5 4xl:size-4 5xl:size-5" />}>System Instructions</SectionHeader>
              <Button
                variant="ghost"
                size="icon-xs"
                onClick={resetPrompt}
                title="Reset to backend default"
                className="text-muted-foreground hover:text-signal size-6 3xl:size-7 4xl:size-8 5xl:size-9"
              >
                <RotateCcw className="size-3 3xl:size-3.5 4xl:size-4 5xl:size-5" />
              </Button>
            </div>

            <div className="relative">
              <Textarea
                value={systemPrompt}
                onChange={(e) => setSystemPrompt(e.target.value)}
                spellCheck={false}
                className="min-h-[200px] xl:min-h-[240px] 3xl:min-h-[280px] 4xl:min-h-[340px] 5xl:min-h-[440px] resize-y rounded-lg border-border/70 bg-background/70 px-3 py-3 font-mono text-[11.5px] xl:text-[12.5px] 3xl:text-[13.5px] 4xl:text-[14.5px] 5xl:text-[16px] leading-relaxed text-foreground/90 shadow-inner focus-visible:border-signal/40 focus-visible:ring-signal/20"
                placeholder="Define the agent's behaviour…"
              />
              <span className="pointer-events-none absolute bottom-2 right-2.5 font-mono text-[9px] xl:text-[10px] 3xl:text-[10.5px] 4xl:text-[11.5px] 5xl:text-[13px] text-muted-foreground/60">
                {systemPrompt.length} ch
              </span>
            </div>
            <p className="font-mono text-[9.5px] xl:text-[10px] 3xl:text-[10.5px] 4xl:text-[11.5px] 5xl:text-[13px] tracking-wide text-muted-foreground/70">
              ▸ applied on next connection
            </p>
          </section>

          <div className="h-px bg-border/50" />

          {/* Silero VAD */}
          <section className="flex flex-col gap-4 3xl:gap-5">
            <div className="flex items-center justify-between">
              <SectionHeader icon={<AudioLines className="size-3 3xl:size-3.5 4xl:size-4 5xl:size-5" />}>Silero VAD</SectionHeader>
              <Switch
                checked={vadConfig.enabled}
                onCheckedChange={(v) => setVad("enabled", v)}
                aria-label="Enable Silero VAD"
                className="scale-90 xl:scale-100 3xl:scale-105 4xl:scale-110 5xl:scale-125"
              />
            </div>

            <div
              className={`flex flex-col gap-4 3xl:gap-5 transition-opacity ${
                vadConfig.enabled ? "opacity-100" : "pointer-events-none opacity-40"
              }`}
            >
              <Slider
                label="Threshold"
                hint="speech probability cutoff"
                value={vadConfig.threshold}
                min={0}
                max={1}
                step={0.05}
                format={(v) => v.toFixed(2)}
                onChange={(v) => setVad("threshold", v)}
              />
              <Slider
                label="Min silence"
                hint="hold before speech-end"
                value={vadConfig.minSilenceMs}
                min={0}
                max={2000}
                step={50}
                format={(v) => `${v} ms`}
                onChange={(v) => setVad("minSilenceMs", v)}
              />
              <Slider
                label="Speech pad"
                hint="padding around segments"
                value={vadConfig.speechPadMs}
                min={0}
                max={500}
                step={10}
                format={(v) => `${v} ms`}
                onChange={(v) => setVad("speechPadMs", v)}
              />

              {/* Fixed, model-mandated values */}
              <div className="flex gap-2 3xl:gap-3">
                <LockedStat label="Sample rate" value="16 kHz" />
                <LockedStat label="Chunk" value="512 smp" />
              </div>
            </div>
          </section>

          <div className="h-px bg-border/50" />

          {/* DeepFilterNet 3 — speech enhancement / denoise */}
          <section className="flex flex-col gap-4 3xl:gap-5">
            <div className="flex items-center justify-between">
              <SectionHeader icon={<Waves className="size-3 3xl:size-3.5 4xl:size-4 5xl:size-5" />}>DeepFilterNet 3</SectionHeader>
              <Switch
                checked={denoiseConfig.enabled}
                onCheckedChange={(v) => setDenoise("enabled", v)}
                aria-label="Enable DeepFilterNet denoise"
                className="scale-90 xl:scale-100 3xl:scale-105 4xl:scale-110 5xl:scale-125"
              />
            </div>

            <p className="-mt-1 font-mono text-[9.5px] xl:text-[10px] 3xl:text-[10.5px] 4xl:text-[11.5px] 5xl:text-[13px] leading-relaxed text-muted-foreground/70">
              Cleans caller audio before VAD + Gemini. Runs at 48 kHz (resampled),
              adds latency — A/B it against raw.
            </p>

            <div
              className={`flex flex-col gap-4 3xl:gap-5 transition-opacity ${
                denoiseConfig.enabled ? "opacity-100" : "pointer-events-none opacity-40"
              }`}
            >
              <Slider
                label="Attenuation limit"
                hint="0 = unlimited (strongest); higher caps removal"
                value={denoiseConfig.attenLimitDb}
                min={0}
                max={100}
                step={1}
                format={(v) => (v <= 0 ? "max" : `${v} dB`)}
                onChange={(v) => setDenoise("attenLimitDb", v)}
              />

              <div className="flex items-center justify-between">
                <div className="flex flex-col">
                  <span className="text-[12px] xl:text-[13px] 3xl:text-[14px] 4xl:text-[15px] 5xl:text-[17px] font-medium text-foreground/90">Post-filter</span>
                  <span className="font-mono text-[9px] xl:text-[9.5px] 3xl:text-[10px] 4xl:text-[11px] 5xl:text-[12.5px] tracking-wide text-muted-foreground/60">
                    trims residual musical noise
                  </span>
                </div>
                <Switch
                  checked={denoiseConfig.postFilter}
                  onCheckedChange={(v) => setDenoise("postFilter", v)}
                  aria-label="Enable comb post-filter"
                  className="scale-90 xl:scale-100 3xl:scale-105 4xl:scale-110 5xl:scale-125"
                />
              </div>

              <div className="flex gap-2 3xl:gap-3">
                <LockedStat label="Native rate" value="48 kHz" />
                <LockedStat label="Model" value="DFN3" />
              </div>
            </div>
          </section>

          <div className="h-px bg-border/50" />

          {/* Armed tools */}
          <section className="flex flex-col gap-3 3xl:gap-4">
            <div className="flex items-center justify-between">
              <SectionHeader icon={<Wrench className="size-3 3xl:size-3.5 4xl:size-4 5xl:size-5" />}>Armed Tools</SectionHeader>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setIsFunctionCallingModalOpen(true)}
                className="h-6 xl:h-7 3xl:h-8 px-2 text-[10px] xl:text-[11px] 3xl:text-[12px] font-mono text-signal border border-signal/30 hover:bg-signal/10 hover:text-signal"
              >
                Configure
              </Button>
            </div>
            <div className="flex flex-col gap-1.5 3xl:gap-2">
              {ARMED_TOOLS.map((t) => (
                <div
                  key={t}
                  className="flex items-center gap-2 rounded-md border border-border/60 bg-background/40 px-2.5 py-1.5 xl:px-3 xl:py-2 3xl:px-3.5 3xl:py-2.5 4xl:px-4 4xl:py-3 5xl:px-5 5xl:py-4"
                >
                  <Check className="size-3 3xl:size-3.5 4xl:size-4 5xl:size-5 text-signal" />
                  <span className="font-mono text-[11px] xl:text-[12px] 3xl:text-[13px] 4xl:text-[14px] 5xl:text-[16px] text-foreground/80">{t}</span>
                  <span className="ml-auto font-mono text-[8px] xl:text-[9px] 3xl:text-[9.5px] 4xl:text-[10.5px] 5xl:text-[12px] tracking-wide text-muted-foreground/60">sys</span>
                </div>
              ))}
              {customTools.map((t) => (
                <div
                  key={t.name}
                  className="flex items-center gap-2 rounded-md border border-cyan/40 bg-cyan/5 px-2.5 py-1.5 xl:px-3 xl:py-2 3xl:px-3.5 3xl:py-2.5 4xl:px-4 4xl:py-3 5xl:px-5 5xl:py-4"
                >
                  <Check className="size-3 3xl:size-3.5 4xl:size-4 5xl:size-5 text-cyan" />
                  <span className="font-mono text-[11px] xl:text-[12px] 3xl:text-[13px] 4xl:text-[14px] 5xl:text-[16px] text-foreground/80">{t.name}</span>
                  <span className="ml-auto font-mono text-[8px] xl:text-[9px] 3xl:text-[9.5px] 4xl:text-[10.5px] 5xl:text-[12px] tracking-wide text-cyan/70">custom</span>
                </div>
              ))}
            </div>
          </section>

          <div className="h-px bg-border/50" />

          {/* Session metadata */}
          <section className="flex flex-col gap-3 3xl:gap-4">
            <SectionHeader icon={<Tag className="size-3 3xl:size-3.5 4xl:size-4 5xl:size-5" />}>Session Label</SectionHeader>
            <div className="flex flex-col gap-2 3xl:gap-2.5">
              <Input
                value={labelInput}
                onChange={(e) => setLabelInput(e.target.value)}
                placeholder="tag this run for replay…"
                disabled={!live}
                className="h-9 xl:h-10 3xl:h-11 4xl:h-12 5xl:h-14 rounded-md border-border/70 bg-background/60 font-mono text-[12px] xl:text-[13px] 3xl:text-[14px] 4xl:text-[15px] 5xl:text-[17px] focus-visible:border-signal/40 focus-visible:ring-signal/20"
              />
              <Button
                onClick={() => {
                  saveLabel(labelInput)
                  setLabelInput("")
                }}
                disabled={!live || !labelInput.trim()}
                variant="secondary"
                size="sm"
                className="w-full h-9 xl:h-10 3xl:h-11 4xl:h-12 5xl:h-14 text-[12px] xl:text-[13px] 3xl:text-[14px] 4xl:text-[15px] 5xl:text-[17px] font-medium"
              >
                Commit Label
              </Button>
            </div>
          </section>
        </div>
      </ScrollArea>
    </div>
  )
}

function Slider({
  label,
  hint,
  value,
  min,
  max,
  step,
  format,
  onChange,
}: {
  label: string
  hint: string
  value: number
  min: number
  max: number
  step: number
  format: (v: number) => string
  onChange: (v: number) => void
}) {
  return (
    <div className="flex flex-col gap-1.5 xl:gap-2">
      <div className="flex items-baseline justify-between">
        <span className="text-[12px] xl:text-[13px] 3xl:text-[14px] 4xl:text-[15px] 5xl:text-[17px] font-medium text-foreground/90">{label}</span>
        <span className="font-mono text-[11px] xl:text-[12px] 3xl:text-[13px] 4xl:text-[14px] 5xl:text-[16px] text-signal">{format(value)}</span>
      </div>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="vad-range"
      />
      <span className="font-mono text-[9px] xl:text-[9.5px] 3xl:text-[10px] 4xl:text-[11px] 5xl:text-[12.5px] tracking-wide text-muted-foreground/60">{hint}</span>
    </div>
  )
}

function LockedStat({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-1 items-center gap-2 rounded-md border border-border/50 bg-background/30 px-2.5 py-1.5 xl:px-3 xl:py-2 3xl:px-3.5 3xl:py-2.5 4xl:px-4 4xl:py-3 5xl:px-5 5xl:py-4">
      <Lock className="size-2.5 3xl:size-3 4xl:size-3.5 5xl:size-4 text-muted-foreground/50" />
      <div className="flex flex-col leading-tight">
        <span className="font-mono text-[8px] xl:text-[9px] 3xl:text-[10px] 4xl:text-[11px] 5xl:text-[12px] tracking-wide text-muted-foreground/60">{label}</span>
        <span className="font-mono text-[11px] xl:text-[12px] 3xl:text-[13px] 4xl:text-[14px] 5xl:text-[16px] text-foreground/80">{value}</span>
      </div>
    </div>
  )
}
