import { describe, it, expect, vi } from 'vitest'

vi.mock('@/ui/logger', () => ({
    logger: { debug: vi.fn(), warn: vi.fn(), info: vi.fn() },
}))

const { convertZCodePermissionRequest, resolveZCodePermissionResponse } = await import('./zcodePermissionConverter')

/** Non-null wrapper for the valid-params cases (the malformed case calls directly). */
function convert(params: unknown, serverReqId = 'server-10') {
    const result = convertZCodePermissionRequest(params, serverReqId)
    if (!result) throw new Error('expected a valid conversion')
    return result
}

/** The exact params shape captured from a live ZCode Write-tool permission request. */
const PERM_PARAMS = {
    requestId: 'perm_ae343813',
    sessionId: 'sess_cab3c1d7',
    toolCallId: 'call_5b941dcc',
    toolName: 'Write',
    input: { file_path: '/tmp/hello.txt', content: 'hi' },
    reason: 'Tool has side effects and requires approval',
    riskLevel: 'medium',
    turnId: 'turn_9999f2fb',
    options: [
        {
            kind: 'allow_once',
            name: 'Allow once',
            optionId: 'allow_once',
            response: { decision: 'allow', reason: 'Approved once' },
        },
        {
            kind: 'allow_always',
            name: 'Always allow in this project',
            optionId: 'allow_project',
            description: 'Do not ask again for matching requests in this project',
            response: {
                decision: 'allow',
                reason: 'Approved for this project',
                permissionUpdates: [{
                    type: 'addRules',
                    behavior: 'allow',
                    rules: [{ toolName: 'Write', ruleContent: '/tmp/hello.txt' }],
                }],
            },
        },
        {
            kind: 'deny',
            name: 'Deny',
            optionId: 'deny',
            response: { decision: 'deny', reason: "The user doesn't want to proceed" },
        },
    ],
}

describe('convertZCodePermissionRequest', () => {
    it('maps the ZCode request to a HAPI PermissionRequest', () => {
        const { request } = convert(PERM_PARAMS)
        expect(request.id).toBe('perm_ae343813')
        expect(request.sessionId).toBe('sess_cab3c1d7')
        expect(request.toolCallId).toBe('call_5b941dcc')
        expect(request.title).toBe('Write')
        expect(request.kind).toBe('medium')
        expect(request.rawInput).toEqual({ file_path: '/tmp/hello.txt', content: 'hi' })
    })

    it('maps option kinds (deny → reject_once) and keeps optionIds', () => {
        const { request } = convert(PERM_PARAMS)
        expect(request.options).toEqual([
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'allow_project', name: 'Always allow in this project', kind: 'allow_always' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ])
    })

    it('keeps the server request id + options in the response context', () => {
        const { context } = convert(PERM_PARAMS)
        expect(context.serverReqId).toBe('server-10')
        expect(context.optionsByOptionId.get('allow_once')?.response).toEqual({ decision: 'allow', reason: 'Approved once' })
    })

    it('returns null on malformed params', () => {
        expect(convertZCodePermissionRequest({}, 'server-1')).toBeNull()
        expect(convertZCodePermissionRequest({ requestId: 'x' }, 'server-1')).toBeNull()
    })
})

describe('resolveZCodePermissionResponse', () => {
    it('echoes the allow_once option response verbatim', () => {
        const { context } = convert(PERM_PARAMS)
        const r = resolveZCodePermissionResponse({ outcome: 'selected', optionId: 'allow_once' }, context)
        expect(r).toEqual({ decision: 'allow', reason: 'Approved once' })
    })

    it('echoes the allow_project response including permissionUpdates', () => {
        const { context } = convert(PERM_PARAMS)
        const r = resolveZCodePermissionResponse({ outcome: 'selected', optionId: 'allow_project' }, context) as {
            decision: string
            permissionUpdates?: unknown[]
        }
        expect(r.decision).toBe('allow')
        expect(r.permissionUpdates).toHaveLength(1)
    })

    it('echoes the deny option response', () => {
        const { context } = convert(PERM_PARAMS)
        const r = resolveZCodePermissionResponse({ outcome: 'selected', optionId: 'deny' }, context)
        expect(r).toMatchObject({ decision: 'deny' })
    })

    it('falls back to the deny option on cancelled', () => {
        const { context } = convert(PERM_PARAMS)
        const r = resolveZCodePermissionResponse({ outcome: 'cancelled' }, context)
        expect(r).toMatchObject({ decision: 'deny' })
    })

    it('returns a synthetic deny for an unknown optionId', () => {
        const { context } = convert(PERM_PARAMS)
        const r = resolveZCodePermissionResponse({ outcome: 'selected', optionId: 'nope' }, context)
        expect(r).toMatchObject({ decision: 'deny' })
    })
})