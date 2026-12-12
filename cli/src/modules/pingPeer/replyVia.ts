/**
 * Where a peer's reply is awaited once a message has reached it.
 *
 * - `'caller'`: this session's hapi process watches the peer and posts the
 *   reply when its turn ends. What `waitForReply` has always done; it needs a
 *   process that stays up, and only some agents report a turn's end that way.
 * - `'hub'`: the hub posts the reply into this session when the peer's turn
 *   ends. The wait is the hub's, so it outlives this process, and it works
 *   for a peer of any agent.
 */

import { isReceiptRejection } from './sessionReceipt'

export type PeerReplyVia = 'caller' | 'hub'

export const PEER_REPLY_VIA_VALUES: readonly PeerReplyVia[] = ['caller', 'hub']

/** Help text for the shell `--receipt` flag (ping-peer / spawn-peer). */
export const PEER_RECEIPT_FLAG_HELP =
    '--receipt hub|caller   Where the peer\'s reply is awaited. hub: the hub posts it into this session when the ' +
    'peer\'s turn ends (any agent flavor; survives restarts; needs HAPI_SESSION_ID). caller: this process waits for the ' +
    'peer and posts the reply itself (may block for hours; only for agents that report a turn\'s end). ' +
    'Without it no reply is posted.'

export function parseReplyVia(value: string | undefined): PeerReplyVia | undefined {
    const trimmed = (value ?? '').trim().toLowerCase()
    if (!trimmed) return undefined
    if (trimmed === 'hub' || trimmed === 'caller') return trimmed
    throw new Error('--receipt must be hub or caller')
}

/**
 * An explicit `replyVia` wins over `waitForReply`. With neither, no reply is
 * awaited: the behaviour every session had before.
 */
export function resolveReplyVia(options: { replyVia?: PeerReplyVia | null; waitForReply?: boolean }): PeerReplyVia | undefined {
    if (options.replyVia === 'hub' || options.replyVia === 'caller') {
        return options.replyVia
    }
    if (options.waitForReply) {
        return 'caller'
    }
    return undefined
}

export type PeerReplyTask = {
    sessionId: string
    localId?: string
    flavor?: string | null
}

export type SettlePeerReplyOptions = {
    via: PeerReplyVia
    task: PeerReplyTask
    /** The session the reply is posted into; required for both modes. */
    callerSessionId?: string
    /**
     * What happens after the hub *definitely refused* a receipt: `'forward'`
     * keeps watching from this process (the MCP server, as `waitForReply`
     * does); `'report'` only explains (a shell command would block for
     * hours). An unknown outcome (timeout, network error, 5xx) is tried once
     * more; if that retry fails for any reason the outcome stays unknown and
     * is reported, without ever watching from here as well: the first request
     * may have been registered, and a second delivery path would post the
     * reply twice.
     */
    onHubRefusal: 'forward' | 'report'
    /** Whether `'caller'` can watch at all: the peer's agent reports a turn's end. */
    flavorSupported: boolean
    /** Perform the in-process watch. Resolve when it has *started* (MCP) or *finished* (shell). */
    forward: (task: { peerSessionId: string; taskLocalId: string; callerSessionId: string }) => Promise<void>
    registerReceipt: (childSessionId: string, receipt: { parentSessionId: string; taskLocalId: string; signal?: AbortSignal }) => Promise<unknown>
    signal?: AbortSignal
}

export type SettlePeerReplyResult = {
    /** Suffix for the tool result or command line; empty when nothing is awaited. */
    note: string
    mode: 'none' | 'hub' | 'caller' | 'unsupported' | 'unavailable'
    /** True when `forward` was invoked. */
    forwarded: boolean
}

/** The hub returns the first receipt for a message that was registered before: one already delivered means the reply is in this session. */
function registered(result: unknown): SettlePeerReplyResult {
    const state = (result as { state?: unknown } | null)?.state
    return state === 'delivered'
        ? { mode: 'hub', forwarded: false, note: '; this message was registered before and its reply was already posted here' }
        : { mode: 'hub', forwarded: false, note: '; the hub will post its reply here when its turn ends' }
}

export async function settlePeerReply(options: SettlePeerReplyOptions): Promise<SettlePeerReplyResult> {
    const { task } = options
    const cancelled: SettlePeerReplyResult = {
        mode: 'unavailable', forwarded: false,
        note: '; reply registration was cancelled; check the peer with inspect_peer'
    }
    if (options.signal?.aborted) return cancelled
    if (!task.localId) {
        return { mode: 'unavailable', forwarded: false, note: '; the delivered message could not be identified, so check the reply with inspect_peer' }
    }
    const callerSessionId = (options.callerSessionId ?? '').trim()
    if (!callerSessionId) {
        return { mode: 'unavailable', forwarded: false, note: '; the calling session id is unknown (HAPI_SESSION_ID), so the reply cannot be posted back; check it with inspect_peer' }
    }

    if (options.via === 'hub') {
        const receipt = { parentSessionId: callerSessionId, taskLocalId: task.localId, signal: options.signal }
        let refusal: unknown
        try {
            return registered(await options.registerReceipt(task.sessionId, receipt))
        } catch (error) {
            if (options.signal?.aborted) {
                return error === options.signal.reason || isReceiptRejection(error) ? cancelled : {
                    mode: 'unavailable', forwarded: false,
                    note: '; whether the hub will post its reply is unknown; check the peer with inspect_peer'
                }
            }
            // A timeout, network error or 5xx leaves the outcome unknown: the
            // first request may have been registered. Ask once more (the hub
            // answers a repeated registration with the first receipt). If
            // that fails too, the outcome is still unknown, whatever it failed
            // with: a refusal now says nothing about the first request, so
            // this process must not start watching as well.
            if (!isReceiptRejection(error)) {
                try {
                    return registered(await options.registerReceipt(task.sessionId, receipt))
                } catch (again) {
                    const reason = again instanceof Error ? again.message : String(again)
                    return {
                        mode: 'unavailable',
                        forwarded: false,
                        note: `; whether the hub will post its reply is unknown (${reason}), so check the peer with inspect_peer before asking again`
                    }
                }
            }
            refusal = error
        }
        // The hub definitely refused (a hub without the route, a caller not
        // allowed there, …): fall back to the in-process watch where one can
        // be kept, and only explain where it cannot.
        const reason = refusal instanceof Error ? refusal.message : String(refusal)
        if (options.onHubRefusal === 'report') {
            return {
                mode: 'unavailable',
                forwarded: false,
                note: `; the hub would not take the receipt (${reason}), so the reply will NOT be posted back — check the peer later with inspect_peer`
            }
        }
        const fallback = await settlePeerReply({ ...options, via: 'caller' })
        return {
            ...fallback,
            note: `; the hub would not take the receipt (${reason}) — this session's hapi process watches instead${fallback.note.replace(/^; /, ': ')}`
        }
    }

    if (!options.flavorSupported) {
        return {
            mode: 'unsupported',
            forwarded: false,
            note: `; ${task.flavor ?? 'unknown'} peers do not report turn ends, so check the reply with inspect_peer`
        }
    }
    if (options.signal?.aborted) return cancelled
    await options.forward({ peerSessionId: task.sessionId, taskLocalId: task.localId, callerSessionId })
    return { mode: 'caller', forwarded: true, note: '; its reply will be posted here' }
}
