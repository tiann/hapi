import { z } from 'zod'

/**
 * MCP contract for `ai_search_sessions`, shared by the HTTP MCP server, the
 * stdio bridge, and the bundled Pi extension so every transport advertises the
 * same tool.
 */
export const AI_SEARCH_SESSIONS_TOOL_NAME = 'ai_search_sessions' as const

export const AI_SEARCH_SESSIONS_TOOL_TITLE = 'AI Search Sessions'

export const AI_SEARCH_SESSIONS_TOOL_DESCRIPTION = "Find historical HAPI sessions matching a natural-language query with single-turn AI ranking. Sends titles, summaries, and message snippets of candidate sessions to the hub's ranking model. Returns ranked session IDs with short match reasons and message snippets."

export const AI_SEARCH_SESSIONS_QUERY_DESCRIPTION = 'Natural-language description or keywords for finding historical HAPI sessions across metadata and indexed message content.'

export const AI_SEARCH_SESSIONS_LIMIT_DESCRIPTION = 'Max sessions to return (default 15, max 50).'

export const aiSearchSessionsInputSchema: z.ZodTypeAny = z.object({
    query: z.string().trim().min(1).max(500).describe(AI_SEARCH_SESSIONS_QUERY_DESCRIPTION),
    limit: z.number().int().min(1).max(50).optional().describe(AI_SEARCH_SESSIONS_LIMIT_DESCRIPTION),
})
