/**
 * Reply receipts: what `ping_peer` and `spawn_peer` ask the hub for when the
 * reply is to be awaited there (`replyVia: 'hub'`, `--receipt hub`). Instead
 * of this session's hapi process watching the peer, the hub posts the reply
 * back into this session when the peer's turn ends. That outlives a runner
 * restart and works for every agent that reports `thinking`.
 *
 *   POST /api/sessions/:childId/receipts
 */

import { z } from 'zod'
import axios, { type AxiosInstance } from 'axios'
import { RegisterSessionReceiptRequestSchema, SessionReceiptSchema, type SessionReceipt } from '@hapi/protocol'
import { buildHubRequestHeaders } from '@/api/hubExtraHeaders'
import { isPeerToolsDisabled } from '@/modules/common/peerTools'
import { exchangeJwt, resolveAccessToken, resolveApiUrl } from './pingPeer'

export type SessionReceiptErrorCode =
    | 'bad_args'
    | 'disabled'
    | 'auth_failed'
    /** The hub answered 4xx: the receipt was not registered, and will not be by asking again. */
    | 'rejected'
    /** The hub did not answer, answered 5xx, or answered something unreadable: the outcome is unknown. */
    | 'failed'

export class SessionReceiptError extends Error {
    readonly code: SessionReceiptErrorCode
    /** Present when the failure came from an HTTP response. */
    readonly httpStatus?: number

    constructor(code: SessionReceiptErrorCode, message: string, httpStatus?: number) {
        super(message)
        this.name = 'SessionReceiptError'
        this.code = code
        if (httpStatus !== undefined) this.httpStatus = httpStatus
    }
}

export type RegisterReceiptOptions = {
    /** The session the reply is posted back into. */
    parentSessionId: string
    /** `PingPeerResult.localId` of the message this receipt is the answer to. */
    taskLocalId: string
    signal?: AbortSignal
    apiUrl?: string
    accessToken?: string
    /** Injectable so every call is testable without a hub. */
    http?: AxiosInstance
}

const ReceiptResponseSchema = z.object({ receipt: SessionReceiptSchema })

/**
 * True when the hub definitely refused the receipt: a 4xx answer, or a
 * refusal that never left this process (bad arguments, auth, the peer-tools
 * switch). False for timeouts, network errors, 5xx and unreadable answers:
 * the outcome of those is unknown, and the receipt may have been registered.
 */
export function isReceiptRejection(error: unknown): boolean {
    if (!(error instanceof SessionReceiptError)) return false
    if (error.code === 'bad_args' || error.code === 'disabled' || error.code === 'auth_failed' || error.code === 'rejected') return true
    return false
}

function hubErrorMessage(status: number, data: unknown): string {
    if (typeof data === 'object' && data !== null) {
        const record = data as { error?: unknown; message?: unknown; code?: unknown }
        if (typeof record.error === 'string' && record.error) return record.error
        if (typeof record.message === 'string' && record.message) return record.message
        if (typeof record.code === 'string' && record.code) return record.code
    }
    return `HTTP ${status}`
}

/**
 * Register a `turn_end` receipt for a message already delivered to
 * `childSessionId`. The hub is idempotent for the same (child, parent,
 * message): asking again returns the first receipt, so a call whose outcome
 * is unknown can be repeated.
 */
export async function registerSessionReceipt(childSessionId: string, options: RegisterReceiptOptions): Promise<SessionReceipt> {
    // Same defense-in-depth gate as pingPeer / spawnPeer: a receipt is a peer
    // message's shadow and must not outlive the switch that forbids the message.
    if (isPeerToolsDisabled()) {
        throw new SessionReceiptError('disabled', 'peer session tools are disabled (disabled by your hub administrator, or HAPI_DISABLE_PEER_TOOLS is set)')
    }
    const child = (childSessionId ?? '').trim()
    const body = RegisterSessionReceiptRequestSchema.safeParse({ parentSessionId: options.parentSessionId, taskLocalId: options.taskLocalId, kind: 'turn_end' })
    if (!child) {
        throw new SessionReceiptError('bad_args', 'child session id is required to register a receipt')
    }
    if (!body.success) {
        throw new SessionReceiptError('bad_args', `invalid receipt: ${body.error.issues.map((issue) => issue.message).join('; ')}`)
    }
    const http = options.http ?? axios
    const apiUrl = resolveApiUrl(options.apiUrl)
    options.signal?.throwIfAborted()
    let jwt: string
    try {
        jwt = await exchangeJwt(apiUrl, resolveAccessToken(options.accessToken), http, options.signal)
    } catch (error) {
        options.signal?.throwIfAborted()
        throw new SessionReceiptError('auth_failed', error instanceof Error ? error.message : String(error))
    }
    let status = 0
    let data: unknown
    options.signal?.throwIfAborted()
    try {
        const response = await http.post(
            `${apiUrl}/api/sessions/${encodeURIComponent(child)}/receipts`,
            body.data,
            {
                headers: buildHubRequestHeaders({ Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' }),
                signal: options.signal,
                timeout: 15_000,
                validateStatus: () => true
            }
        )
        status = response.status
        data = response.data
    } catch (error) {
        throw new SessionReceiptError('failed', `register reply receipt failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (status < 200 || status >= 300) {
        const code = status >= 400 && status < 500 ? 'rejected' : 'failed'
        throw new SessionReceiptError(code, `register reply receipt failed: ${hubErrorMessage(status, data)}`, status)
    }
    const parsed = ReceiptResponseSchema.safeParse(data)
    if (!parsed.success) {
        throw new SessionReceiptError('failed', 'register reply receipt failed: the hub\'s answer was not a receipt')
    }
    return parsed.data.receipt
}
