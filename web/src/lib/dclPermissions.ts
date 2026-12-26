import { getPermissionModeLabel, type PermissionMode } from '@hapi/protocol'
import { DCL_NATIVE_PERMISSION_MODES } from '@hapi/protocol/modes'
import type { CodexModelsResponse } from '@/types/api'

export type DclPermissionModes = NonNullable<CodexModelsResponse['permissionModes']>

// Only older runners omit the catalog. An empty catalog offers no switches.
const legacyModes: DclPermissionModes = (['default', 'read-only', 'yolo'] as const).map(id => ({
    id, displayName: getPermissionModeLabel(id), description: '', isDefault: id === 'default'
}))

export function getDclPermissionModes(modes?: DclPermissionModes) {
    if (modes === undefined) return legacyModes
    return modes.filter(({ id }) => DCL_NATIVE_PERMISSION_MODES.some(mode => mode === id))
}

export function resolveDclPermissionMode(modes: DclPermissionModes, selection?: PermissionMode) {
    return modes.find(mode => mode.id === selection)?.id
        ?? modes.find(mode => mode.isDefault)?.id
        ?? modes.find(mode => mode.id === 'ask')?.id
        ?? modes.find(mode => mode.id !== 'bypass' && mode.id !== 'yolo')?.id
}
