// The app's own prompt builders and parsers, re-exported so the research scripts measure exactly
// what ships instead of a copy that could drift. Bundled to CommonJS by build.mjs.
export { buildReportPrompt, parseReport } from "../../electron/services/reports"
export { composeSystemPrompt, buildMessages } from "../../electron/services/chat"
export { maxTokensFor } from "../../electron/services/llm"
export { reasoningFor } from "../../electron/services/ownKey"
export { buildProfilePrompt, selectSamples, voiceBlock, normalizeProfile, normalizeSpokenLine, VOICE_BLOCK_HEADER } from "../../shared/voice"
export { DEFAULT_SYSTEM_PROMPT, getLanguage } from "../../shared/types"
export { formatTranscript } from "../../electron/services/session"
