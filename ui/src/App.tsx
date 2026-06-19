import React from "react"
import { VoiceSessionProvider } from "./components/voice/VoiceSessionContext"
import { Layout } from "./components/voice/Layout"

export default function App() {
  return (
    <VoiceSessionProvider>
      <Layout />
    </VoiceSessionProvider>
  )
}
