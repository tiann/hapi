/**
 * Strip the known `functions.` wrapper some agents put on tool names — Codex
 * exposes MCP tools as `functions.<name>` (cli/src/codex/utils/systemPrompt.ts).
 * Only this wrapper is stripped, never arbitrary prefixes or suffixes.
 */
export function stripFunctionsPrefix(tool: string): string {
    return tool.startsWith('functions.') ? tool.slice('functions.'.length) : tool
}