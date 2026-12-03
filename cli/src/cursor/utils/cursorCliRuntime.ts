import { getAgentLaunchCommand } from '@/agent/agentLaunchCommand'
import { isUnifiedGrokCli } from '@/agent/grokCliRuntime'

export function isUnifiedCursorCli(): Promise<boolean> {
    return isUnifiedGrokCli(getAgentLaunchCommand('cursor'))
}
