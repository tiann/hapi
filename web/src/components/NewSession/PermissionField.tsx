import {
    getAgentConfigDescriptor,
    getPermissionModeLabel,
    getPermissionModesForFlavor,
    resolveHapiYoloPermissionMode,
    usesNativePermissionSelect,
    type PermissionMode
} from '@hapi/protocol'
import { useTranslation } from '@/lib/use-translation'
import { getDclPermissionModes, type DclPermissionModes } from '@/lib/dclPermissions'
import type { AgentType } from './types'
import { SelectControl } from '@/components/ui/select-control'
import { YoloToggle } from './YoloToggle'

export type PermissionFieldProps = {
    agent: AgentType
    /** Native permission mode for flavors rendered as a native-mode select. */
    nativeValue: PermissionMode
    permissionModes?: DclPermissionModes
    yoloMode: boolean
    isDisabled: boolean
    autoPermissionModeSupported?: boolean | null
    onNativeChange: (value: PermissionMode) => void
    onYoloToggle: (value: boolean) => void
}

/**
 * Renders the Permission section of the create-session form from the agent's
 * configuration descriptor (see shared/src/agentConfig.ts).
 *
 * - `status` fields (Pi) surface a managed note instead of a control so the
 *   HAPI YOLO policy is never silently ignored for agents that cannot apply it.
 * - `select` fields render the agent's native permission modes. Claude and
 *   grok get this native select at create time even though neither shares
 *   the codex-family mode set (see usesNativePermissionSelect).
 * - Remaining flavors whose create surface still carries the persistent HAPI
 *   YOLO preference render the YOLO toggle with the native mode it maps to.
 */
export function PermissionField(props: PermissionFieldProps) {
    const { t } = useTranslation()
    const descriptor = getAgentConfigDescriptor(props.agent)
    const field = descriptor.fields.find((candidate) => candidate.id === 'permission')
    if (!field) {
        return null
    }

    if (field.kind === 'status') {
        return (
            <div className="flex flex-col gap-1.5 px-3 py-3" data-testid="permission-managed">
                <label className="text-xs font-medium text-[var(--app-hint)]">
                    {t('misc.permissionMode')}
                </label>
                <div className="flex flex-col gap-0.5">
                    <span className="text-sm text-[var(--app-fg)]">
                        {t('newSession.permission.managedTitle')}
                    </span>
                    <span className="text-xs text-[var(--app-hint)]">
                        {t('newSession.permission.managedDesc')}
                    </span>
                </div>
            </div>
        )
    }

    if (field.kind === 'select' && usesNativePermissionSelect(props.agent)) {
        const options = props.agent === 'dcl'
            ? getDclPermissionModes(props.permissionModes)
            : getPermissionModesForFlavor(props.agent).map(id => ({ id, displayName: getPermissionModeLabel(id), description: '' }))
        if (!options.length) return null
        return (
            <div className="flex flex-col gap-1.5 px-3 py-3">
                <label className="text-xs font-medium text-[var(--app-hint)]">
                    {t('misc.permissionMode')}
                </label>
                <SelectControl
                    value={props.nativeValue}
                    onChange={(event) => props.onNativeChange(event.target.value as PermissionMode)}
                    disabled={props.isDisabled}
                    className="py-2 pl-3 text-sm rounded-lg border border-[var(--app-divider)] bg-[var(--app-bg)] text-[var(--app-text)] focus:outline-none focus:ring-2 focus:ring-[var(--app-link)] disabled:opacity-50"
                >
                    {props.agent === 'dcl' && !options.some(mode => mode.id === props.nativeValue) ? (
                        <option value="default" disabled>{getPermissionModeLabel('default')}</option>
                    ) : null}
                    {options.map(({ id: mode, displayName, description }) => {
                        const unavailable = mode === 'auto'
                            && props.autoPermissionModeSupported === false
                        return (
                            <option key={mode} value={mode} disabled={unavailable} title={description || undefined}>
                                {displayName}{unavailable ? ` (${t('newSession.grokAutoUnavailable')})` : ''}
                            </option>
                        )
                    })}
                </SelectControl>
                {props.autoPermissionModeSupported === false ? (
                    <span className="text-xs text-[var(--app-hint)]">
                        {t('newSession.grokAutoUnavailableDesc')}
                    </span>
                ) : null}
            </div>
        )
    }

    // Remaining flavors still carry the persistent HAPI YOLO preference at
    // create time. The descriptor advertises the native modes their session
    // surface supports; surface the mapping so the preference is explicit.
    const nativeHint = resolveHapiYoloPermissionMode(props.agent)
    return (
        <YoloToggle
            yoloMode={props.yoloMode}
            isDisabled={props.isDisabled}
            onToggle={props.onYoloToggle}
            nativeHint={nativeHint ? getPermissionModeLabel(nativeHint) : undefined}
        />
    )
}
