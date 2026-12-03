/**
 * Compatibility re-export. The personal-Gmail transport and the AutoSubmit
 * email are gone (V1 D9); agent run summaries now go through the shared email
 * transport in ./agent-summary. Import from there — this file goes once
 * jobs/processors/agent.ts does.
 */
export { sendAgentRunSummaryEmail, type AgentRunSummaryEmailPayload } from "./agent-summary";
