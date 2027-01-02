/**
 * Callback Query Handlers for Telegram
 *
 * Handles InlineKeyboard button interactions for permission notifications.
 * Simplified to only support APPROVE and DENY actions.
 */

import { createHash } from 'node:crypto'
import { InlineKeyboard } from 'grammy'
import type { Session, SyncEngine } from '../sync/syncEngine'
import { parseCallbackData, findSessionByPrefix } from './renderer'

// Callback action types (simplified - only permission actions)
export const ACTIONS = {
    APPROVE: 'ap',
    DENY: 'dn',
} as const

/**
 * Callback handler context
 */
export interface CallbackContext {
    syncEngine: SyncEngine
    namespace: string
    answerCallback: (text?: string) => Promise<void>
    editMessage: (text: string, keyboard?: InlineKeyboard) => Promise<void>
}

async function getSessionOrAnswer(
    ctx: CallbackContext,
    syncEngine: SyncEngine,
    sessionPrefix: string,
    options?: { requireActive?: boolean }
): Promise<Session | null> {
    const session = findSessionByPrefix(syncEngine.getSessionsByNamespace(ctx.namespace), sessionPrefix)
    if (!session) {
        await ctx.answerCallback('Session not found')
        return null
    }
    if (options?.requireActive && !session.active) {
        await ctx.answerCallback('Session is inactive')
        return null
    }
    return session
}

/**
 * Handle callback query
 */
export async function handleCallback(
    data: string,
    ctx: CallbackContext
): Promise<void> {
    const { action, sessionPrefix, extra } = parseCallbackData(data)
    const { syncEngine } = ctx

    try {
        switch (action) {
            case ACTIONS.APPROVE: {
                const session = await getSessionOrAnswer(ctx, syncEngine, sessionPrefix, { requireActive: true })
                if (!session) {
                    return
                }

                const requestId = findRequestByToken(session, extra || '')
                if (!requestId) {
                    await ctx.answerCallback('Request not found or already processed')
                    return
                }

                await syncEngine.approvePermission(session.id, requestId)
                await ctx.answerCallback('Approved!')

                // Update the notification message
                await ctx.editMessage('Permission approved.', new InlineKeyboard())
                break
            }

            case ACTIONS.DENY: {
                const session = await getSessionOrAnswer(ctx, syncEngine, sessionPrefix, { requireActive: true })
                if (!session) {
                    return
                }

                const requestId = findRequestByToken(session, extra || '')
                if (!requestId) {
                    await ctx.answerCallback('Request not found or already processed')
                    return
                }

                await syncEngine.denyPermission(session.id, requestId)
                await ctx.answerCallback('Denied')

                // Update the notification message
                await ctx.editMessage('Permission denied.', new InlineKeyboard())
                break
            }

            default:
                await ctx.answerCallback('Unknown action')
        }
    } catch (error) {
        console.error('[Callback] Error:', error)
        await ctx.answerCallback('An error occurred')
    }
}

/**
 * Short token that identifies one permission request in callback data.
 *
 * Request IDs can share a long prefix (Shared Codex puts the host generation
 * first), so a truncated ID cannot tell two requests of one session apart.
 * A digest of the full ID fits Telegram's 64-byte callback limit and still
 * names exactly one request.
 */
export function requestCallbackToken(requestId: string): string {
    return createHash('sha256').update(requestId).digest('base64url').slice(0, 16)
}

/**
 * Find the pending request a button was made for
 */
function findRequestByToken(session: Session, token: string): string | undefined {
    const requests = session.agentState?.requests
    if (!requests || !token) return undefined

    // No match means the button's request was already answered. Never fall
    // back to another pending request: the user has not seen that one.
    return Object.keys(requests).find((reqId) => requestCallbackToken(reqId) === token)
}
