import type { McpServerStdio } from '@/agent/types';

export function toAcpMcpServers(config: Record<string, { command: string; args: string[]; env?: Record<string, string> }>): McpServerStdio[] {
    return Object.entries(config).map(([name, entry]) => ({
        name,
        command: entry.command,
        args: entry.args,
        env: Object.entries(entry.env ?? {}).map(([name, value]) => ({ name, value }))
    }));
}
