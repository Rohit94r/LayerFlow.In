import { getToolSpecs } from "./tools";
import { isServerAgentTool } from "./spec";
import { UNTRUSTED_CONTENT_RULES } from "./templates";

/**
 * The tools a run may call: the agent's own allowlist, cut to what cloud
 * agents may run (D1) and to what is actually registered. Order follows the
 * agent's list so the prompt is stable.
 */
export function enabledRunTools(agentTools: readonly string[] | null | undefined): string[] {
  const registered = new Set(getToolSpecs().map((t) => t.name));
  return [...new Set(agentTools ?? [])].filter((name) => isServerAgentTool(name) && registered.has(name));
}

/**
 * The system prompt a cloud run actually sends: the agent's own prompt, then
 * how to call its tools, then the untrusted-content rules.
 *
 * Added by the worker on every run, not stored on the agent, so an edited or
 * older prompt still tells the model which tools exist and how to call them,
 * and can never drop the rule that tool output is data, not instructions.
 */
export function buildRunSystemPrompt(basePrompt: string, tools: readonly string[]): string {
  const specs = new Map(getToolSpecs().map((t) => [t.name, t.description]));
  const lines: string[] = [basePrompt.trim(), "", "## Tools"];
  if (tools.length === 0) {
    lines.push(
      "This agent has no tools enabled for this run. Answer from the brief alone and say plainly what you could not check.",
    );
  } else {
    lines.push(
      "You can call these tools. To call one, put a line exactly like this in your reply:",
      'TOOL_CALL: tool_name({"argument": "value"})',
      "The arguments are one JSON object on one line. You may make several calls in one reply; their results come back to you, then you continue.",
      "When you have what you need, reply with the final report and no TOOL_CALL lines.",
      "",
      ...tools.map((name) => `- ${name}: ${specs.get(name) ?? ""}`),
    );
  }
  // Last, so it is the final word; skipped only when the prompt already ends
  // with the exact same rules (a template prompt does).
  if (!basePrompt.trimEnd().endsWith(UNTRUSTED_CONTENT_RULES)) lines.push("", UNTRUSTED_CONTENT_RULES);
  return lines.join("\n");
}
