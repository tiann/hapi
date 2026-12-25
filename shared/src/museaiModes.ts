export const MUSEAI_MODES = [
    'cloud_muse',
    'local_coding',
] as const

export type MuseaiOperatingMode = typeof MUSEAI_MODES[number]

export const MUSEAI_MODE_LABELS: Record<MuseaiOperatingMode, string> = {
    cloud_muse: 'Cloud Muse',
    local_coding: 'Local coding',
}

export type MuseaiOperatingModeOption = {
    mode: MuseaiOperatingMode
    label: string
}

export function getMuseaiOperatingModeLabel(mode: MuseaiOperatingMode): string {
    return MUSEAI_MODE_LABELS[mode]
}

export function getMuseaiOperatingModeOptions(): MuseaiOperatingModeOption[] {
    return MUSEAI_MODES.map((mode) => ({
        mode,
        label: getMuseaiOperatingModeLabel(mode)
    }))
}

export function isMuseaiOperatingMode(value: unknown): value is MuseaiOperatingMode {
    return typeof value === 'string'
        && (MUSEAI_MODES as readonly string[]).includes(value)
}

export function normalizeMuseaiOperatingMode(value: unknown): MuseaiOperatingMode {
    return isMuseaiOperatingMode(value) ? value : 'cloud_muse'
}
