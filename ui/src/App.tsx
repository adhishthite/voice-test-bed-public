import React from "react";
import { Layout } from "./components/voice/Layout";
import { VoiceSessionProvider } from "./components/voice/VoiceSessionContext";

export default function App() {
	return (
		<VoiceSessionProvider>
			<Layout />
		</VoiceSessionProvider>
	);
}
