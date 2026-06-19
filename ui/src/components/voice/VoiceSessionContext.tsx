import React, { createContext, useContext, type ReactNode } from "react"
import {
  useLiveSession,
  DEFAULT_VAD,
  DEFAULT_DENOISE,
  type VadConfig,
  type DenoiseConfig,
} from "@/hooks/useLiveSession"

type UseLiveSessionReturn = ReturnType<typeof useLiveSession> & {
  systemPrompt: string;
  setSystemPrompt: React.Dispatch<React.SetStateAction<string>>;
  vadConfig: VadConfig;
  setVadConfig: React.Dispatch<React.SetStateAction<VadConfig>>;
  denoiseConfig: DenoiseConfig;
  setDenoiseConfig: React.Dispatch<React.SetStateAction<DenoiseConfig>>;
  customTools: any[];
  setCustomTools: React.Dispatch<React.SetStateAction<any[]>>;
  isFunctionCallingModalOpen: boolean;
  setIsFunctionCallingModalOpen: React.Dispatch<React.SetStateAction<boolean>>;
  activeView: "console" | "analysis";
  setActiveView: React.Dispatch<React.SetStateAction<"console" | "analysis">>;
}

const VoiceSessionContext = createContext<UseLiveSessionReturn | null>(null)

export function VoiceSessionProvider({ children }: { children: ReactNode }) {
  const session = useLiveSession()
  const [systemPrompt, setSystemPrompt] = React.useState("")
  const [vadConfig, setVadConfig] = React.useState<VadConfig>(DEFAULT_VAD)
  const [denoiseConfig, setDenoiseConfig] = React.useState<DenoiseConfig>(DEFAULT_DENOISE)
  
  const [customTools, setCustomTools] = React.useState<any[]>(() => {
    try {
      const stored = localStorage.getItem("vtb:customTools");
      return stored ? JSON.parse(stored) : [];
    } catch {
      return [];
    }
  });

  const [isFunctionCallingModalOpen, setIsFunctionCallingModalOpen] = React.useState(false)
  const [activeView, setActiveView] = React.useState<"console" | "analysis">("console")

  React.useEffect(() => {
    localStorage.setItem("vtb:customTools", JSON.stringify(customTools));
  }, [customTools]);

  React.useEffect(() => {
    fetch("/api/config/default-prompt")
      .then(r => r.json())
      .then(d => setSystemPrompt(d.system_prompt))
      .catch(e => console.error("Failed to fetch default prompt", e))

    // Seed VAD params from config.yaml/env so the panel reflects the
    // server-side defaults (operators can still override per session).
    fetch("/api/config")
      .then(r => r.json())
      .then(d => {
        if (d?.vad) {
          setVadConfig({
            enabled: !!d.vad.enabled,
            threshold: Number(d.vad.threshold),
            minSilenceMs: Number(d.vad.minSilenceMs),
            speechPadMs: Number(d.vad.speechPadMs),
          })
        }
        if (d?.denoise) {
          setDenoiseConfig({
            enabled: !!d.denoise.enabled,
            attenLimitDb: Number(d.denoise.attenLimitDb),
            postFilter: !!d.denoise.postFilter,
          })
        }
      })
      .catch(e => console.error("Failed to fetch config", e))
  }, [])

  const value = React.useMemo(() => ({
    ...session,
    systemPrompt,
    setSystemPrompt,
    vadConfig,
    setVadConfig,
    denoiseConfig,
    setDenoiseConfig,
    customTools,
    setCustomTools,
    isFunctionCallingModalOpen,
    setIsFunctionCallingModalOpen,
    activeView,
    setActiveView
  }), [session, systemPrompt, vadConfig, denoiseConfig, customTools, isFunctionCallingModalOpen, activeView])

  return (
    <VoiceSessionContext.Provider value={value}>
      {children}
    </VoiceSessionContext.Provider>
  )
}

export function useVoiceSession() {
  const ctx = useContext(VoiceSessionContext)
  if (!ctx) throw new Error("useVoiceSession must be used within VoiceSessionProvider")
  return ctx
}
