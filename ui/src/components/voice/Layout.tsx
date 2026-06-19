import React, { useCallback, useEffect, useRef, useState } from "react"
import { GripVertical } from "lucide-react"
import { Header } from "./Header"
import { ConfigSidebar } from "./ConfigSidebar"
import { ChatArea } from "./ChatArea"
import { useVoiceSession } from "./VoiceSessionContext"
import { AnalysisDashboard } from "./AnalysisDashboard"
import { FunctionCallingModal } from "./FunctionCallingModal"

// Control panel is resizable between these fractions of the container width.
const MIN_FRAC = 0.3
const MAX_FRAC = 0.6
const DEFAULT_FRAC = 0.34
const STORE_KEY = "vtb:sidebarFrac"

export function Layout() {
  const [isSidebarOpen, setIsSidebarOpen] = useState(true)
  const [isDragging, setIsDragging] = useState(false)
  const { isFunctionCallingModalOpen, setIsFunctionCallingModalOpen, customTools, setCustomTools, activeView } = useVoiceSession()
  const containerRef = useRef<HTMLDivElement>(null)

  // Width is tracked in pixels (so the open/close transition and the inner
  // fixed-width content stay stable). It uses a clean pixel range on desktop
  // to prevent excessive stretching on high-resolution screens.
  const [widthPx, setWidthPx] = useState<number>(() => {
    const stored = parseFloat(localStorage.getItem(STORE_KEY) || "")
    const cw = window.innerWidth
    if (Number.isFinite(stored)) {
      const px = stored * cw
      if (cw >= 1024) {
        return Math.min(480, Math.max(280, px))
      }
      return Math.min(cw * 0.5, Math.max(240, px))
    }
    return cw >= 1024 ? 340 : Math.min(cw * 0.5, Math.max(240, cw * DEFAULT_FRAC))
  })

  const clamp = useCallback((px: number) => {
    const cw = containerRef.current?.clientWidth || window.innerWidth
    if (cw >= 1024) {
      return Math.min(480, Math.max(280, px))
    }
    return Math.min(cw * 0.5, Math.max(240, px))
  }, [])

  // Re-clamp against the real container on mount and whenever the window resizes
  // so the panel keeps its bounds at any screen size.
  useEffect(() => {
    const onResize = () => setWidthPx((px) => clamp(px))
    onResize()
    window.addEventListener("resize", onResize)
    return () => window.removeEventListener("resize", onResize)
  }, [clamp])

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault()
    setIsDragging(true)
    e.currentTarget.setPointerCapture(e.pointerId)
  }

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isDragging) return
    const rect = containerRef.current?.getBoundingClientRect()
    if (!rect) return
    setWidthPx(clamp(e.clientX - rect.left))
  }

  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isDragging) return
    setIsDragging(false)
    e.currentTarget.releasePointerCapture?.(e.pointerId)
    const cw = containerRef.current?.clientWidth || window.innerWidth
    localStorage.setItem(STORE_KEY, String(widthPx / cw))
  }

  return (
    <div className="relative flex h-screen flex-col overflow-hidden bg-background text-foreground">
      {/* film grain over the whole instrument */}
      <div className="grain pointer-events-none fixed inset-0 z-50 opacity-[0.015] mix-blend-overlay" />

      <Header isSidebarOpen={isSidebarOpen} setIsSidebarOpen={setIsSidebarOpen} />

      <div
        ref={containerRef}
        className={`flex flex-1 overflow-hidden ${isDragging ? "select-none" : ""}`}
      >
        {/* Control panel */}
        <aside
          style={{ width: isSidebarOpen ? widthPx : 0 }}
          className={`flex-shrink-0 overflow-hidden bg-card/30 backdrop-blur-sm ${
            isDragging ? "" : "transition-[width,opacity] duration-300 ease-in-out"
          } ${isSidebarOpen ? "opacity-100" : "opacity-0"}`}
        >
          {/* Fixed-width inner so content doesn't reflow/squish while collapsing. */}
          <div className="anim-rise h-full" style={{ width: widthPx }}>
            <ConfigSidebar onClose={() => setIsSidebarOpen(false)} />
          </div>
        </aside>

        {/* Drag handle (only when the panel is open) */}
        {isSidebarOpen && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize control panel"
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            className={`group relative z-10 flex w-1.5 shrink-0 cursor-col-resize items-center justify-center border-r border-border transition-colors ${
              isDragging ? "bg-signal/60" : "bg-border/40 hover:bg-signal/40"
            }`}
          >
            <span
              className={`pointer-events-none absolute grid h-9 w-3.5 place-items-center rounded border border-border/70 bg-card shadow-sm transition-opacity ${
                isDragging ? "opacity-100" : "opacity-0 group-hover:opacity-100"
              }`}
            >
              <GripVertical className="size-3 text-muted-foreground group-hover:text-signal" />
            </span>
          </div>
        )}

        {/* Operations deck */}
        <main className="relative flex min-w-0 flex-1 flex-col text-center">
          {activeView === "console" ? <ChatArea /> : <AnalysisDashboard />}
        </main>
      </div>

      {isFunctionCallingModalOpen && (
        <FunctionCallingModal
          isOpen={isFunctionCallingModalOpen}
          onClose={() => setIsFunctionCallingModalOpen(false)}
          customTools={customTools}
          setCustomTools={setCustomTools}
        />
      )}
    </div>
  )
}
