import {
    getSettingsFile,
    readSettingsOrThrowCached,
    type Settings
} from './settings'

/**
 * Hub-wide switch for background agent-quota probes. On (the default) the
 * usage routes may ask a runner for fresh quotas on any poll; off keeps
 * passive polls out of the runners and leaves probing to an explicit
 * `refresh`, so no CLI runs unattended just because a page is open.
 */
export function isAgentQuotaAutoRefreshEnabled(settings: Settings): boolean {
    return settings.agentQuotaAutoRefresh !== false
}

export async function readAgentQuotaAutoRefreshEnabled(dataDir: string): Promise<boolean> {
    const settings = await readSettingsOrThrowCached(getSettingsFile(dataDir))
    return isAgentQuotaAutoRefreshEnabled(settings)
}
