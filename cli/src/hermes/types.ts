import type { Flavors, PermissionModeOf } from '@hapi/protocol/modes'

export type HermesPermissionMode = PermissionModeOf<typeof Flavors.hermes>

export type HermesImageAttachment = {
    path: string
    mimeType: string
    filename?: string
}

export type HermesMode = {
    permissionMode: HermesPermissionMode
    /**
     * Model preference carried by a queued turn:
     * - undefined: no preference requested (use Hermes default / keep active)
     * - null: explicit "Default" reset (return to the session's initial model)
     * - string: concrete model id (e.g. `openrouter:anthropic/claude-sonnet-4`)
     */
    model?: string | null
    modelRevision?: number
    imageAttachments?: HermesImageAttachment[]
}

export function hermesModeForPreference(
    permissionMode: HermesPermissionMode,
    model: string | null | undefined
): Pick<HermesMode, 'permissionMode' | 'model'> {
    if (model === undefined) {
        return { permissionMode }
    }
    return { permissionMode, model }
}

/**
 * Map HAPI's Hermes permission modes to Hermes ACP `session/set_mode` ids:
 * - `default`     -> `default` (ask before edits & dangerous commands)
 * - `acceptEdits` -> `accept_edits` (auto-allow workspace and /tmp edits)
 * - `yolo`        -> `dont_ask` (auto-allow non-sensitive edits; HAPI also
 *                    auto-approves remaining requests with `allow_once`)
 */
export function hermesAcpModeForPermission(mode: HermesPermissionMode | undefined): string {
    switch (mode) {
        case 'acceptEdits':
            return 'accept_edits'
        case 'yolo':
            return 'dont_ask'
        case 'default':
        case undefined:
            return 'default'
    }
}
