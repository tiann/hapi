import { describe, expect, test } from 'bun:test'
import {
    Flavors,
    getArchivedFork,
    getFlavorForNativeIdField,
    getRewindHistoryRestore,
    getRewindProtocol,
    getRewindStopPreparation,
    getForkChild,
    getForkPreviewCut,
    getForkWhileRunning,
    getSessionListFork,
    getFlavorLabel,
    getLaunchablePermissionModesForFlavor,
    getLegacyNativeIdFieldsInDisplayOrder,
    getNativeChatStore,
    getNativeIdDedupPolicy,
    getNativeIdentityBinding,
    getNativeIdFields,
    getNativeIdRecoverySource,
    getNativeTranscriptImport,
    getNativeSessionId,
    getNativeSessionIdField,
    isMachineScopedNativeId,
    isMachineScopedNativeIdField,
    isSameNativeIdDedupIdentity,
    resolveNativeIdDedupIdentity,
    getPermissionModesForFlavor,
    getPermissionReplyStyle,
    getYoloToggleMigrationMode,
    hasCapability,
    isKnownFlavor,
    isPermissionModeAllowedForFlavor,
    isSteeringSupportedForFlavor,
    resolveNativeIdForDedup,
    isSteeringSupportedForSession,
    resolveHapiYoloPermissionMode,
    supportsEffort,
    supportsModelChange,
    usesNativePermissionSelect,
    usesSharedPermissionModeState,
    withNativeSessionId,
} from './flavors'
import {
    AGENT_FLAVORS,
    getPermissionModeLabel,
    getPermissionModeOptionsForFlavor,
    getPermissionModeTone,
    PERMISSION_MODES
} from './modes'

// Values that are not a registered flavor, including names an object lookup would inherit.
const UNREGISTERED = [null, undefined, '', 'unknown-flavor', 'Claude', 'Pi', '__proto__', 'constructor'] as const

describe('flavor registry', () => {
    // The agent selectors list flavors in this order.
    test('AGENT_FLAVORS keeps its order', () => {
        expect([...AGENT_FLAVORS]).toEqual([
            'agy', 'claude', 'codex', 'dsh', 'copilot', 'cursor', 'gemini', 'grok', 'hermes', 'kimi', 'opencode', 'pi'
        ])
    })

    test.each(AGENT_FLAVORS)('%s is a known flavor', (flavor) => {
        expect(isKnownFlavor(flavor)).toBe(true)
    })

    test.each(UNREGISTERED)('%p is not a known flavor', (value) => {
        expect(isKnownFlavor(value)).toBe(false)
    })
})

describe('capability queries', () => {
    test.each(AGENT_FLAVORS)('%s: the convenience queries agree with hasCapability', (flavor) => {
        expect(supportsModelChange(flavor)).toBe(hasCapability(flavor, 'model-change'))
        expect(supportsEffort(flavor)).toBe(hasCapability(flavor, 'effort-change'))
    })
})

describe('rewind queries', () => {
    test.each(UNREGISTERED)('%p declares no stop preparation and dispatches rewind natively', (flavor) => {
        expect(getRewindProtocol(flavor)).toBe('native-rpc')
        expect(getRewindStopPreparation(flavor)).toBeNull()
    })

    test.each(UNREGISTERED.filter((flavor) => flavor !== undefined))(
        '%p declares no rewind history restore', (flavor) => {
            expect(getRewindHistoryRestore(flavor)).toBeNull()
        }
    )

    test('an absent flavor uses the Claude declaration for rewind history restore', () => {
        expect(getRewindHistoryRestore(undefined)).toBe(getRewindHistoryRestore('claude'))
    })
})

describe('auto-approve mode', () => {
    test.each([
        ['agy', 'always-proceed'],
        ['claude', 'bypassPermissions'],
        ['codex', 'yolo'],
        ['hermes', 'yolo'],
    ] as const)('%s uses %s, the only auto-approve mode in its list', (flavor, mode) => {
        expect(resolveHapiYoloPermissionMode(flavor)).toBe(mode)
    })

    test('a flavor with modes but no auto-approve mode has none, and a flavor without modes has none', () => {
        expect(getPermissionModesForFlavor('claude')).not.toContain('yolo')
        expect(resolveHapiYoloPermissionMode('dsh')).toBeNull()
        expect(resolveHapiYoloPermissionMode('pi')).toBeNull()
    })

    test.each(AGENT_FLAVORS)('%s: the auto-approve mode is one of its own modes', (flavor) => {
        const mode = resolveHapiYoloPermissionMode(flavor)
        if (mode !== null) expect(getPermissionModesForFlavor(flavor)).toContain(mode)
    })
})

describe('new-session form mode source', () => {
    test('a flavor without modes is managed: no native select and no shared state', () => {
        for (const flavor of ['dsh', 'pi'] as const) {
            expect(usesNativePermissionSelect(flavor)).toBe(false)
            expect(usesSharedPermissionModeState(flavor)).toBe(false)
        }
    })

    test('a flavor with its own form state has a native select outside the shared state', () => {
        expect(usesNativePermissionSelect('grok')).toBe(true)
        expect(usesSharedPermissionModeState('grok')).toBe(false)
    })

    test('other flavors with modes use the native select and the shared state', () => {
        expect(usesNativePermissionSelect('codex')).toBe(true)
        expect(usesSharedPermissionModeState('codex')).toBe(true)
    })
})

describe('launch permission catalog', () => {
    test('agy auto is a session mode only: the launch catalog excludes it', () => {
        expect(getPermissionModesForFlavor('agy')).toContain('auto')
        expect(Flavors.agy.launchPermissionModes).toEqual(
            ['request-review', 'acceptEdits', 'plan', 'always-proceed']
        )
        expect(getLaunchablePermissionModesForFlavor('agy')).toEqual(
            ['request-review', 'acceptEdits', 'plan', 'always-proceed']
        )
        expect(Flavors.agy.allowsLaunchPermissionMode('auto')).toBe(false)
    })

    test('every launchable mode is offered; launch equals offer except where a flavor narrows it', () => {
        for (const flavor of AGENT_FLAVORS) {
            const launchable = getLaunchablePermissionModesForFlavor(flavor)
            for (const mode of launchable) {
                expect(getPermissionModesForFlavor(flavor)).toContain(mode)
            }
            if (flavor === 'agy' || flavor === 'dsh') continue
            expect(launchable).toEqual([...getPermissionModesForFlavor(flavor)])
        }
        // DSH's spawn presets are launcher-only; nothing is offered, so nothing
        // is launchable through the shared default resolution.
        expect(getLaunchablePermissionModesForFlavor('dsh')).toEqual([])
    })
})

describe('YOLO toggle migration', () => {
    test('a flavor that migrates the saved toggle maps it to its auto-approve mode', () => {
        for (const flavor of ['agy', 'claude', 'codex', 'cursor'] as const) {
            expect(getYoloToggleMigrationMode(flavor)).toBe(resolveHapiYoloPermissionMode(flavor))
        }
    })

    test('a flavor that does not migrate has no migration mode even with an auto-approve mode', () => {
        expect(resolveHapiYoloPermissionMode('copilot')).not.toBeNull()
        expect(getYoloToggleMigrationMode('copilot')).toBeNull()
    })
})

describe('unregistered flavors', () => {
    test.each(UNREGISTERED)('%p falls back to the neutral record', (flavor) => {
        expect(hasCapability(flavor, 'model-change')).toBe(false)
        expect(supportsModelChange(flavor)).toBe(false)
        expect(supportsEffort(flavor)).toBe(false)
        expect(getFlavorLabel(flavor)).toBe('Unknown')
        expect(getPermissionReplyStyle(flavor)).toBe('generic')
        expect(usesNativePermissionSelect(flavor)).toBe(false)
        expect(usesSharedPermissionModeState(flavor)).toBe(false)
        expect(getYoloToggleMigrationMode(flavor)).toBeNull()
        expect(resolveHapiYoloPermissionMode(flavor)).toBeNull()
        expect(isSteeringSupportedForFlavor(flavor)).toBe(false)
        expect(isSteeringSupportedForSession({ flavor })).toBe(false)
    })

    // Clients pass the raw metadata flavor, so an unregistered value must
    // offer no fork path; the hub resolves the flavor before it forks a child.
    test.each(UNREGISTERED)('%p declares no fork behavior', (flavor) => {
        expect(getArchivedFork(flavor)).toBeNull()
        expect(getForkWhileRunning(flavor)).toBeNull()
        expect(getForkPreviewCut(flavor)).toBeNull()
        expect(getForkChild(flavor)).toBeNull()
        expect(getSessionListFork(flavor)).toBeNull()
    })

    test.each(UNREGISTERED)('%p keeps the Claude permission mode list', (flavor) => {
        expect(getPermissionModesForFlavor(flavor)).toEqual(getPermissionModesForFlavor('claude'))
        expect(getPermissionModeOptionsForFlavor(flavor)).toEqual(getPermissionModeOptionsForFlavor('claude'))
        for (const mode of PERMISSION_MODES) {
            expect(isPermissionModeAllowedForFlavor(mode, flavor)).toBe(isPermissionModeAllowedForFlavor(mode, 'claude'))
        }
    })
})

describe('fork child traits', () => {
    test('agy is the only flavor whose fork RPC needs a stable transcript tail', () => {
        expect(getForkChild('agy')).toMatchObject({ stableTranscriptTail: true })
        for (const flavor of AGENT_FLAVORS.filter((candidate) => candidate !== 'agy')) {
            expect(getForkChild(flavor)?.stableTranscriptTail ?? false).toBe(false)
        }
    })
})

describe('getPermissionReplyStyle with a tool name', () => {
    test.each(['CodexSearch', 'GeminiAsk', 'OpenCodeRead', 'CopilotChat', 'CursorList'])(
        'a %s tool is answered with decisions in any flavor',
        (toolName) => {
            for (const flavor of [...AGENT_FLAVORS, null, 'unknown-flavor']) {
                expect(getPermissionReplyStyle(flavor, toolName)).toBe('decision')
            }
        }
    )

    test('Cursor plan proposals always use one-shot replies', () => {
        expect(getPermissionReplyStyle('cursor', 'CursorCreatePlan')).toBe('generic')
        expect(getPermissionReplyStyle(undefined, 'CursorCreatePlan')).toBe('generic')
    })

    test('other tool names keep the flavor style', () => {
        expect(getPermissionReplyStyle('claude', 'Bash')).toBe(getPermissionReplyStyle('claude'))
        expect(getPermissionReplyStyle('agy', 'Edit')).toBe(getPermissionReplyStyle('agy'))
    })

    test('the prefix match is case-sensitive and anchored at the start', () => {
        expect(getPermissionReplyStyle('claude', 'codexSearch')).toBe(getPermissionReplyStyle('claude'))
        expect(getPermissionReplyStyle('claude', 'MyCodexTool')).toBe(getPermissionReplyStyle('claude'))
    })
})

describe('permission mode membership', () => {
    test.each([...AGENT_FLAVORS, ...UNREGISTERED])('%p: every query agrees on which modes are allowed', (flavor) => {
        const modes: readonly string[] = getPermissionModesForFlavor(flavor)
        for (const mode of PERMISSION_MODES) {
            expect(isPermissionModeAllowedForFlavor(mode, flavor)).toBe(modes.includes(mode))
            if (isKnownFlavor(flavor)) {
                expect(Flavors[flavor].allowsPermissionMode(mode)).toBe(modes.includes(mode))
            }
        }
        if (isKnownFlavor(flavor)) {
            expect(Flavors[flavor].allowsPermissionMode('not-a-mode')).toBe(false)
        }
    })

    test('a flavor without modes allows none', () => {
        for (const mode of PERMISSION_MODES) {
            expect(isPermissionModeAllowedForFlavor(mode, 'pi')).toBe(false)
        }
    })
})

describe('getPermissionModeOptionsForFlavor', () => {
    test('maps each mode to its label and tone', () => {
        expect(getPermissionModeOptionsForFlavor('codex')).toEqual(
            getPermissionModesForFlavor('codex').map((mode) => ({
                mode,
                label: getPermissionModeLabel(mode),
                tone: getPermissionModeTone(mode)
            }))
        )
    })

    test('is empty for a flavor without modes', () => {
        expect(getPermissionModeOptionsForFlavor('pi')).toEqual([])
    })
})

describe('getNativeSessionId', () => {
    test('reads only the requested flavor field when a row carries several ids', () => {
        const metadata = { path: '/p', host: 'h', claudeSessionId: 'cl-1', codexSessionId: 'cx-1', cursorSessionId: 'cu-1' }
        expect(getNativeSessionId(metadata, 'claude')).toBe('cl-1')
        expect(getNativeSessionId(metadata, 'codex')).toBe('cx-1')
        expect(getNativeSessionId(metadata, 'pi')).toBeUndefined()
    })

    test('missing metadata reads no field', () => {
        expect(getNativeSessionId(null, 'claude')).toBeUndefined()
        expect(getNativeSessionId(undefined, 'codex')).toBeUndefined()
    })
})

describe('isMachineScopedNativeId', () => {
    test('unknown, null and missing flavors are not machine-scoped', () => {
        expect(isMachineScopedNativeId('not-a-flavor')).toBe(false)
        expect(isMachineScopedNativeId(null)).toBe(false)
        expect(isMachineScopedNativeId(undefined)).toBe(false)
    })
})

describe('resolveNativeIdForDedup', () => {
    test('reads only the declared field of a known flavor', () => {
        const metadata = {
            flavor: 'codex',
            codexSessionId: 'cx-1',
            claudeSessionId: 'cl-1'
        }
        expect(resolveNativeIdForDedup(metadata)).toEqual({ field: 'codexSessionId', value: 'cx-1' })
    })

    test('ignores a stale field of another flavor', () => {
        const metadata = { flavor: 'claude', claudeSessionId: 'cl-1', codexSessionId: 'cx-stale' }
        expect(resolveNativeIdForDedup(metadata)).toEqual({ field: 'claudeSessionId', value: 'cl-1' })
        expect(resolveNativeIdForDedup({ flavor: 'claude', codexSessionId: 'cx-stale' })).toBeNull()
    })

    test('a known flavor that is not merged by raw id resolves nothing', () => {
        expect(resolveNativeIdForDedup({ flavor: 'kimi', kimiSessionId: 'k-1' })).toBeNull()
        expect(resolveNativeIdForDedup({ flavor: 'dsh', dshSessionId: 'd-1' })).toBeNull()
    })

    test('unknown, null and missing flavors read the hub legacy dedup order', () => {
        const metadata = {
            claudeSessionId: 'cl-legacy',
            codexSessionId: 'cx-legacy',
            cursorSessionId: 'cu-legacy'
        }
        for (const flavor of ['not-a-flavor', null, undefined]) {
            expect(resolveNativeIdForDedup({ ...metadata, flavor }))
                .toEqual({ field: 'codexSessionId', value: 'cx-legacy' })
        }
        expect(resolveNativeIdForDedup({ claudeSessionId: 'cl-legacy', cursorSessionId: 'cu-legacy' }))
            .toEqual({ field: 'claudeSessionId', value: 'cl-legacy' })
        expect(resolveNativeIdForDedup({ cursorSessionId: 'cu-legacy', kimiSessionId: 'k-legacy' }))
            .toEqual({ field: 'cursorSessionId', value: 'cu-legacy' })
    })

    test('a legacy row resolves Cursor before a stale Antigravity id, and Pi before it', () => {
        expect(resolveNativeIdForDedup({ cursorSessionId: 'cu-1', agySessionId: 'agy-stale' }))
            .toEqual({ field: 'cursorSessionId', value: 'cu-1' })
        expect(resolveNativeIdForDedup({ piSessionId: 'pi-1', agySessionId: 'agy-stale' }))
            .toEqual({ field: 'piSessionId', value: 'pi-1' })
        expect(resolveNativeIdForDedup({ piSessionId: 'pi-1' }))
            .toEqual({ field: 'piSessionId', value: 'pi-1' })
    })

    test('a legacy row never resolves a Kimi or DSH id', () => {
        expect(resolveNativeIdForDedup({ kimiSessionId: 'k-legacy' })).toBeNull()
        expect(resolveNativeIdForDedup({ dshSessionId: 'd-legacy' })).toBeNull()
    })

    test('ignores empty ids and missing metadata', () => {
        expect(resolveNativeIdForDedup({ flavor: 'codex', codexSessionId: '' })).toBeNull()
        expect(resolveNativeIdForDedup(null)).toBeNull()
        expect(resolveNativeIdForDedup(undefined)).toBeNull()
    })
})

describe('resolveNativeIdDedupIdentity', () => {
    test('scopes a machine-scoped field by its recorded machine', () => {
        expect(resolveNativeIdDedupIdentity({ flavor: 'cursor', cursorSessionId: 'cu-1', machineId: 'm1' }))
            .toEqual({ field: 'cursorSessionId', value: 'cu-1', machineId: 'm1', bindingId: null })
        expect(resolveNativeIdDedupIdentity({ flavor: 'cursor', cursorSessionId: 'cu-1', machineId: '' }))
            .toEqual({ field: 'cursorSessionId', value: 'cu-1', machineId: null, bindingId: null })
    })

    test('ignores the machine of an unscoped field', () => {
        expect(resolveNativeIdDedupIdentity({ flavor: 'gemini', geminiSessionId: 'g-1', machineId: 'm1' }))
            .toEqual({ field: 'geminiSessionId', value: 'g-1', machineId: null, bindingId: null })
    })

    test('carries the runtime binding only for a field whose flavor declares one', () => {
        const codexRuntime = { bindingId: 'binding-1' }
        expect(resolveNativeIdDedupIdentity({ flavor: 'codex', codexSessionId: 'cx-1', machineId: 'm1', codexRuntime }))
            .toEqual({ field: 'codexSessionId', value: 'cx-1', machineId: 'm1', bindingId: 'binding-1' })
        expect(resolveNativeIdDedupIdentity({ flavor: 'claude', claudeSessionId: 'cl-1', machineId: 'm1', codexRuntime }))
            .toEqual({ field: 'claudeSessionId', value: 'cl-1', machineId: 'm1', bindingId: null })
    })

    test('compares every part of the identity', () => {
        const identity = { field: 'codexSessionId', value: 'cx-1', machineId: 'm1', bindingId: null } as const
        expect(isSameNativeIdDedupIdentity(identity, { ...identity })).toBe(true)
        expect(isSameNativeIdDedupIdentity(identity, { ...identity, machineId: null })).toBe(false)
        expect(isSameNativeIdDedupIdentity(identity, { ...identity, bindingId: 'binding-1' })).toBe(false)
        expect(isSameNativeIdDedupIdentity(identity, { ...identity, field: 'claudeSessionId' })).toBe(false)
        expect(isSameNativeIdDedupIdentity(identity, null)).toBe(false)
        expect(isSameNativeIdDedupIdentity(null, null)).toBe(true)
    })
})

describe('native id declaration table', () => {
    // The same native id on another machine is a separate conversation for
    // machine-scoped flavors. Only gemini keeps one identity across machines.
    const TABLE = [
        ['agy', 'agySessionId', 'native-id', true, null, null, null, null],
        ['claude', 'claudeSessionId', 'native-id', true, 'claude', null, null, null],
        ['codex', 'codexSessionId', 'native-id', true, 'codex', 'codex', null, 'codex-runtime'],
        ['dsh', 'dshSessionId', 'confirmed-dsh', true, null, null, null, null],
        ['copilot', 'copilotSessionId', 'native-id', true, null, null, null, null],
        ['cursor', 'cursorSessionId', 'native-id', true, null, null, 'cursor', null],
        ['gemini', 'geminiSessionId', 'native-id', false, null, null, null, null],
        ['grok', 'grokSessionId', 'native-id', true, null, null, null, null],
        ['hermes', 'hermesSessionId', 'native-id', true, null, null, null, null],
        ['kimi', 'kimiSessionId', null, true, null, null, null, null],
        ['opencode', 'opencodeSessionId', 'native-id', true, null, null, null, null],
        ['pi', 'piSessionId', 'native-id', true, null, 'pi', null, null],
    ] as const

    test.each(TABLE)('%s declares %s', (flavor, field, dedup, machineScoped, recovery, transcript, chatStore, binding) => {
        expect(getNativeSessionIdField(flavor)).toBe(field)
        expect(getFlavorForNativeIdField(field)).toBe(flavor)
        expect(getNativeIdDedupPolicy(flavor)).toBe(dedup)
        expect(isMachineScopedNativeId(flavor)).toBe(machineScoped)
        expect(isMachineScopedNativeIdField(field)).toBe(machineScoped)
        expect(getNativeIdRecoverySource(flavor)).toBe(recovery)
        expect(getNativeTranscriptImport(flavor)).toBe(transcript)
        expect(getNativeChatStore(flavor)).toBe(chatStore)
        expect(getNativeIdentityBinding(flavor)).toBe(binding)
        const written: Record<string, unknown> = withNativeSessionId({ path: '/p', host: 'h' }, flavor, 'id-1')
        expect(written[field]).toBe('id-1')
    })

    test('lists every declared field exactly once', () => {
        const fields = getNativeIdFields()
        expect(new Set(fields).size).toBe(fields.length)
        expect([...fields].sort()).toEqual(TABLE.map(([, field]) => field).sort())
    })

    test('legacy rows display fields in a fixed order', () => {
        expect(getLegacyNativeIdFieldsInDisplayOrder()).toEqual([
            'codexSessionId', 'claudeSessionId', 'geminiSessionId', 'opencodeSessionId', 'grokSessionId',
            'agySessionId', 'cursorSessionId', 'kimiSessionId', 'copilotSessionId', 'dshSessionId'
        ])
    })
})
