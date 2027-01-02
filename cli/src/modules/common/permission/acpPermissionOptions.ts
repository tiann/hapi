import type { PermissionOption } from '@hapi/protocol/schemas'
import type { PermissionRequest, PermissionResponse } from '@/agent/types'
import type { AcpSessionGrants } from './acpSessionGrants'
import type { PermissionCompletion } from './BasePermissionHandler'
import { hapiPermissionOption, orderPermissionOptions } from './permissionOptions'

export type AcpOptionTraits = {
    /** How long this agent keeps its "always" answers. */
    lastingScope?: 'session' | 'permanent'
    /** Add HAPI's Abort, which also cancels the turn. */
    abort?: boolean
}

export type ChosenAcpOption = {
    reason?: string
    decision: NonNullable<PermissionCompletion['decision']>
    outcome: PermissionResponse
}

const ABORT = hapiPermissionOption('abort')

/**
 * The options for a request that waits for the user, in display order: the
 * agent's own, plus HAPI's session option when `grants` can cover the request.
 */
export function acpPermissionOptions(
    request: PermissionRequest,
    traits: AcpOptionTraits = {},
    grants?: AcpSessionGrants
): PermissionOption[] {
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
    const sessionOption = grants?.option(request)
    if (sessionOption) options.push(sessionOption)
    if (traits.abort) options.push(ABORT)
    return orderPermissionOptions(options)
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

/**
 * What a reply's `optionId` selects; null when the reply names none. The hub
 * accepts only options of the request, so one that is not found here is a session
 * option that no longer applies, because the target or the mode changed since.
 * That is a denial: the user did not choose a plain approval.
 */
export function chosenAcpOption(
    request: PermissionRequest,
    optionId: string | undefined,
    grants?: AcpSessionGrants,
    lastingScope?: AcpOptionTraits['lastingScope']
): ChosenAcpOption | null {
    if (optionId === undefined) return null
    const option = request.options.find((candidate) => candidate.optionId === optionId)
    if (option) {
        return {
            // Only the history shows this. Some agents keep a lasting approval longer than the session.
            decision: option.kind.startsWith('reject') ? 'denied'
                : option.kind === 'allow_always' && lastingScope === 'session' ? 'approved_for_session' : 'approved',
            outcome: { outcome: 'selected', optionId }
        }
    }
    if (optionId === ABORT.id) return { decision: 'abort', outcome: { outcome: 'cancelled' } }
    const answerWith = (kind: string): PermissionResponse => {
        const answer = request.options.find((candidate) => candidate.kind === kind)
        return answer ? { outcome: 'selected', optionId: answer.optionId } : { outcome: 'cancelled' }
    }
    return grants?.accept(request, optionId)
        ? { decision: 'approved_for_session', outcome: answerWith('allow_once') }
        : { decision: 'denied', outcome: answerWith('reject_once'), reason: 'This session approval no longer applies to the request.' }
}
