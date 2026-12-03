import { execFile } from 'node:child_process'
import { getAgentLaunchCommand } from '@/agent/agentLaunchCommand'

export function isUnifiedCursorCli(): Promise<boolean> {
    return new Promise(resolve => {
        execFile(getAgentLaunchCommand('cursor'), ['--version'], {
            encoding: 'utf8',
            shell: process.platform === 'win32',
            windowsHide: true,
            timeout: 2_000,
            killSignal: 'SIGKILL',
            maxBuffer: 16 * 1024,
        }, (error, stdout) => {
            // The unified build reports its own version before the public legacy version.
            resolve(!error && /^grok\s+2\.\d+\.\d+(?=[\s+-]|$)/i.test(stdout.trimStart()))
        })
    })
}
