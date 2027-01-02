import type { PermissionOption } from '@hapi/protocol/schemas'
import type { PermissionRequest, PermissionResponse } from '@/agent/types'
import type { PermissionCompletion } from './BasePermissionHandler'
import { hapiPermissionOption, orderPermissionOptions } from './permissionOptions'

export type AcpOptionTraits = {
    /** How long this agent keeps its "always" answers. */
    lastingScope?: 'session' | 'permanent'
    /** Add HAPI's Abort, which also cancels the turn. */
    abort?: boolean
}

export type ChosenAcpOption = {
    decision: NonNullable<PermissionCompletion['decision']>
    outcome: PermissionResponse
}

const ABORT = hapiPermissionOption('abort')

/** The agent's own options for a request that waits for the user, in display order. */
export function acpPermissionOptions(request: PermissionRequest, traits: AcpOptionTraits = {}): PermissionOption[] {
    if (request.options.length === 0) return []
    const options = request.options.map(({ optionId, name, kind }): PermissionOption => {
        const scope = kind.endsWith('_always') ? traits.lastingScope : 'once'
        return {
            id: optionId,
            kind: kind.startsWith('reject') ? 'deny' : 'allow',
            label: name,
            ...(scope ? { scope } : {})
        }
    })
    return orderPermissionOptions(traits.abort ? [...options, ABORT] : options)
}

/**
 * Several one-time options of one kind are different answers, not one approval:
 * Kimi sends questions and plan reviews this way. Only the user can answer them.
 */
export function isAcpChoiceRequest(request: PermissionRequest): boolean {
    return ['allow_once', 'reject_once'].some((kind) =>
        request.options.filter((option) => option.kind === kind).length > 1
    )
}

/** What a reply's `optionId` selects; null when the reply names no option of this request. */
export function chosenAcpOption(request: PermissionRequest, optionId: string | undefined): ChosenAcpOption | null {
    if (optionId === ABORT.id) return { decision: 'abort', outcome: { outcome: 'cancelled' } }
    const option = request.options.find((candidate) => candidate.optionId === optionId)
    if (!option) return null
    return {
        // Not 'approved_for_session' for a lasting option: some agents keep it longer.
        decision: option.kind.startsWith('reject') ? 'denied' : 'approved',
        outcome: { outcome: 'selected', optionId: option.optionId }
    }
}
