import { z } from 'zod'
import { AddAllowRulesSchema, type PermissionRule } from './localPermissionProtocol'

const suggestionsSchema = z.array(z.object({ type: z.string() }).passthrough())

/**
 * The allow rules in Claude's `permission_suggestions`. Empty when Claude also
 * suggests adding a directory: it can then ask again in spite of the rules, for
 * example for a write outside the project or for output redirected to a file.
 */
export function suggestedAllowRules(suggestions: unknown): PermissionRule[] {
    const parsed = suggestionsSchema.safeParse(suggestions)
    if (!parsed.success || parsed.data.some(({ type }) => type === 'addDirectories')) return []
    return parsed.data.flatMap((suggestion) => {
        const update = AddAllowRulesSchema.safeParse({ ...suggestion, destination: 'session' })
        return update.success ? update.data.rules : []
    })
}

/** What the user sees: the command itself for Bash, `Tool(content)` otherwise. */
export function describeRule({ toolName, ruleContent }: PermissionRule): string {
    if (ruleContent === undefined) return toolName
    return toolName === 'Bash' ? ruleContent : `${toolName}(${ruleContent})`
}

/** The string form that Claude's settings use, where backslashes and parentheses in the content are escaped. */
export function serializeRule({ toolName, ruleContent }: PermissionRule): string {
    return ruleContent === undefined ? toolName : `${toolName}(${ruleContent.replace(/[\\()]/g, '\\$&')})`
}
