import { logger } from '@/ui/logger'
import type { PermissionOption, PermissionRequest, PermissionResponse } from '@/agent/types'
import {
    ZCodePermissionRequestParamsSchema,
    type ZCodePermissionOption,
} from './types'

/**
 * Maps a ZCode permission option kind to HAPI's `PermissionOption.kind`.
 *
 * ZCode sends `allow_once` / `allow_always` / `deny`; HAPI's
 * `PermissionAdapter.mapDecisionToOutcome` picks options by kind
 * (`allow_once`, `allow_always`, `reject_once`, `reject_always`), so `deny`
 * becomes `reject_once`. Unknown kinds pass through.
 */
function mapOptionKind(zcodeKind: string): PermissionOption['kind'] {
    switch (zcodeKind) {
        case 'allow_once':
            return 'allow_once'
        case 'allow_always':
            return 'allow_always'
        case 'deny':
        case 'reject_once':
            return 'reject_once'
        case 'reject_always':
            return 'reject_always'
        default:
            return zcodeKind
    }
}

/**
 * Backend-side context kept alongside the converted request so the approval
 * can be answered: the server→client request id to respond to, and the original
 * options (each carrying its embedded `response` body).
 */
export interface ZCodePermissionContext {
    serverReqId: string
    optionsByOptionId: Map<string, ZCodePermissionOption>
}

export interface ZCodePermissionConversion {
    request: PermissionRequest
    context: ZCodePermissionContext
}

/**
 * Converts a ZCode `interaction/requestPermission` params object into a HAPI
 * `PermissionRequest` (for the hub approval UI) plus the response context.
 * Returns null when the params fail schema validation.
 */
export function convertZCodePermissionRequest(
    params: unknown,
    serverReqId: string,
): ZCodePermissionConversion | null {
    const parsed = ZCodePermissionRequestParamsSchema.safeParse(params)
    if (!parsed.success) {
        logger.debug('[zcode] Malformed interaction/requestPermission params, ignoring')
        return null
    }
    const p = parsed.data
    const optionsByOptionId = new Map<string, ZCodePermissionOption>()
    const options: PermissionOption[] = p.options.map((o) => {
        optionsByOptionId.set(o.optionId, o)
        return {
            optionId: o.optionId,
            name: o.name,
            kind: mapOptionKind(o.kind),
        }
    })

    const request: PermissionRequest = {
        id: p.requestId,
        sessionId: p.sessionId,
        toolCallId: p.toolCallId,
        title: p.toolName,
        kind: p.riskLevel,
        rawInput: p.input,
        options,
    }
    return { request, context: { serverReqId, optionsByOptionId } }
}

/**
 * Resolves the ZCode response body to echo back for a HAPI permission response.
 *
 * The server expects the option's embedded `response` object verbatim — NOT
 * `{ optionId }` (verified by probe: `{optionId}` → "Permission request
 * failed" → deny). `cancelled` falls back to the deny option's response.
 */
export function resolveZCodePermissionResponse(
    response: PermissionResponse,
    context: ZCodePermissionContext,
): unknown {
    if (response.outcome === 'cancelled') {
        const deny = [...context.optionsByOptionId.values()]
            .find((o) => mapOptionKind(o.kind) === 'reject_once')
        return deny?.response ?? { decision: 'deny', reason: 'Cancelled' }
    }
    const opt = context.optionsByOptionId.get(response.optionId)
    if (!opt) {
        logger.debug(`[zcode] Permission response for unknown optionId ${response.optionId}`)
        return { decision: 'deny', reason: 'Unknown option' }
    }
    return opt.response
}