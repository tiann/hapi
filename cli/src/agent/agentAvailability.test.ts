import { chmod, mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import * as codexExecutable from '@/codex/utils/codexExecutable'
import { executableCandidates, getAgentLaunchCommand, getCursorResolveCwd, isAbsoluteLaunchPath, pinCursorResolveCwdToProcess, resolveCursorLaunchCommand, resolveExecutable } from './agentLaunchCommand'
import { getAgentAvailability } from './agentAvailability'

async function makeExecutable(directory: string, name: string): Promise<string> {
    const windows = process.platform === 'win32'
    const fileName = windows && !name.includes('.') ? `${name}.cmd` : name
    const path = join(directory, fileName)
    await writeFile(path, windows ? '@echo off\r\nexit /b 0\r\n' : '#!/bin/sh\nexit 0\n')
    if (!windows) {
        await chmod(path, 0o755)
    }
    return path
}

describe('agent executable resolution', () => {
    it('resolves commands from PATH and absolute environment overrides', async () => {
        const directory = await mkdtemp(join(tmpdir(), 'hapi-agent-path-'))
        const copilot = await makeExecutable(directory, 'copilot-custom')

        expect(resolveExecutable('copilot-custom', { pathValue: directory })).toBe(copilot)
        expect(getAgentLaunchCommand('copilot', { COPILOT_CLI_PATH: copilot })).toBe(copilot)
        expect(getAgentAvailability('copilot', {
            COPILOT_CLI_PATH: copilot,
            PATH: directory,
        })).toEqual({ agent: 'copilot', available: true })
    })

    it('uses PATHEXT when resolving Windows commands', () => {
        expect(executableCandidates('agent', {
            platform: 'win32',
            pathValue: 'C:\\Tools;D:\\Bin',
            pathExt: '.EXE;.CMD',
            cwd: 'C:\\Work',
        })).toEqual([
            'C:\\Tools\\agent.EXE',
            'C:\\Tools\\agent.CMD',
            'D:\\Bin\\agent.EXE',
            'D:\\Bin\\agent.CMD',
        ])
    })

    it('does not search the Windows current directory for a bare command', () => {
        expect(executableCandidates('agent', {
            platform: 'win32',
            pathValue: 'C:\\Tools',
            pathExt: '.CMD',
            cwd: 'C:\\Work',
        })).toEqual([
            'C:\\Tools\\agent.CMD',
        ])
    })

    it('qualifies a drive-rooted Windows PATH entry against the trusted resolve cwd', () => {
        expect(executableCandidates('agent', {
            platform: 'win32',
            pathValue: '\\Tools',
            pathExt: '.CMD',
            cwd: 'C:\\trusted',
        })).toEqual([
            'C:\\Tools\\agent.CMD',
        ])
    })

    it('resolves a relative PATH entry against the trusted launch cwd', async () => {
        const trusted = await mkdtemp(join(tmpdir(), 'hapi-agent-trusted-'))
        const workspace = await mkdtemp(join(tmpdir(), 'hapi-agent-workspace-'))
        await mkdir(join(trusted, 'bin'), { recursive: true })
        await mkdir(join(workspace, 'bin'), { recursive: true })
        const trustedAgent = await makeExecutable(join(trusted, 'bin'), 'agent')
        await makeExecutable(join(workspace, 'bin'), 'agent')

        const pathExt = process.platform === 'win32' ? '.cmd' : undefined
        expect(resolveExecutable('agent', {
            pathValue: 'bin',
            cwd: trusted,
            pathExt,
        })).toBe(trustedAgent)
        expect(resolveExecutable('agent', {
            pathValue: 'bin',
            cwd: workspace,
            pathExt,
        })).not.toBe(trustedAgent)
    })

    it('selects an absolute HAPI_CURSOR_PATH for Cursor launch and availability', async () => {
        const pathDir = await mkdtemp(join(tmpdir(), 'hapi-cursor-path-'))
        const selectedDir = await mkdtemp(join(tmpdir(), 'hapi-cursor-selected-'))
        const pathAgent = await makeExecutable(pathDir, 'agent')
        const selected = await makeExecutable(selectedDir, 'cursor-selected')

        expect(getAgentLaunchCommand('cursor', { HAPI_CURSOR_PATH: selected, PATH: pathDir })).toBe(selected)
        expect(resolveCursorLaunchCommand({ HAPI_CURSOR_PATH: selected, PATH: pathDir })).toBe(selected)
        expect(resolveCursorLaunchCommand({ PATH: pathDir })).toBe(pathAgent)
        expect(getAgentAvailability('cursor', {
            HAPI_CURSOR_PATH: selected,
            PATH: pathDir,
        })).toEqual({ agent: 'cursor', available: true })
    })

    it('fails closed on a relative HAPI_CURSOR_PATH instead of searching PATH', async () => {
        const workspace = await mkdtemp(join(tmpdir(), 'hapi-cursor-relative-'))
        await mkdir(join(workspace, 'bin'), { recursive: true })
        await makeExecutable(join(workspace, 'bin'), 'agent')

        expect(resolveCursorLaunchCommand({
            HAPI_CURSOR_PATH: 'bin/agent',
            PATH: join(workspace, 'bin'),
        })).toBeNull()
        expect(getAgentAvailability('cursor', {
            HAPI_CURSOR_PATH: 'bin/agent',
            PATH: join(workspace, 'bin'),
        })).toEqual({ agent: 'cursor', available: false, reason: 'invalid_configuration' })
    })

    it('accepts a Windows forward-slash UNC HAPI_CURSOR_PATH', async () => {
        expect(isAbsoluteLaunchPath('//server/share/Cursor/agent.exe', 'win32')).toBe(true)
        expect(isAbsoluteLaunchPath('\\\\server\\share\\Cursor\\agent.exe', 'win32')).toBe(true)
        expect(isAbsoluteLaunchPath('/opt/cursor/agent', 'win32')).toBe(false)
        expect(isAbsoluteLaunchPath('C:/Tools/agent.exe', 'win32')).toBe(true)
    })

    it('pins Cursor lookup to the runner cwd over an inherited resolve directory', () => {
        const previous = process.env.HAPI_CURSOR_RESOLVE_CWD
        process.env.HAPI_CURSOR_RESOLVE_CWD = '/tmp/inherited-session-cwd'
        try {
            expect(pinCursorResolveCwdToProcess()).toBe(process.cwd())
            expect(getCursorResolveCwd()).toBe(process.cwd())
        } finally {
            if (previous === undefined) delete process.env.HAPI_CURSOR_RESOLVE_CWD
            else process.env.HAPI_CURSOR_RESOLVE_CWD = previous
        }
    })

    it('fails closed when HAPI_CURSOR_PATH is absolute only on the other OS', async () => {
        const workspace = await mkdtemp(join(tmpdir(), 'hapi-cursor-cross-abs-'))
        const foreign = process.platform === 'win32' ? '/opt/cursor/agent' : 'C:/Tools/agent'
        const relativeDir = process.platform === 'win32'
            ? join(workspace, 'opt', 'cursor')
            : join(workspace, 'C:', 'Tools')
        await mkdir(relativeDir, { recursive: true })
        await makeExecutable(relativeDir, 'agent')
        const previousResolveCwd = process.env.HAPI_CURSOR_RESOLVE_CWD
        process.env.HAPI_CURSOR_RESOLVE_CWD = workspace
        try {
            expect(resolveCursorLaunchCommand({
                HAPI_CURSOR_PATH: foreign,
                HAPI_CURSOR_RESOLVE_CWD: workspace,
                PATH: '',
            })).toBeNull()
            expect(getAgentAvailability('cursor', {
                HAPI_CURSOR_PATH: foreign,
                HAPI_CURSOR_RESOLVE_CWD: workspace,
                PATH: '',
            })).toEqual({ agent: 'cursor', available: false, reason: 'invalid_configuration' })
        } finally {
            if (previousResolveCwd === undefined) delete process.env.HAPI_CURSOR_RESOLVE_CWD
            else process.env.HAPI_CURSOR_RESOLVE_CWD = previousResolveCwd
        }
    })

    it('does not report Cursor available through a workspace-relative PATH entry the pinned resolver declined', async () => {
        // resolveCursorLaunchCommand resolves a relative PATH entry against
        // the PINNED runner cwd on purpose (the ACCEPTED RESIDUAL in
        // agentLaunchCommand.ts). A null result from it must not fall
        // through to a second, more permissive lookup that resolves against
        // the session's actual process.cwd() instead -- that reintroduces
        // exactly the workspace-relative PATH resolution the pinned lookup
        // exists to decline, and reports available=true for a binary
        // discovery/launch will still fail to find.
        const pinned = await mkdtemp(join(tmpdir(), 'hapi-cursor-pinned-'))
        const workspace = await mkdtemp(join(tmpdir(), 'hapi-cursor-workspace-'))
        await mkdir(join(workspace, 'bin'), { recursive: true })
        await makeExecutable(join(workspace, 'bin'), 'agent')

        const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(workspace)
        try {
            expect(resolveCursorLaunchCommand({
                HAPI_CURSOR_RESOLVE_CWD: pinned,
                PATH: 'bin',
            })).toBeNull()
            expect(getAgentAvailability('cursor', {
                HAPI_CURSOR_RESOLVE_CWD: pinned,
                PATH: 'bin',
            })).toEqual({ agent: 'cursor', available: false, reason: 'not_found' })
        } finally {
            cwdSpy.mockRestore()
        }
    })

    it('reports missing executables without invoking them', () => {
        expect(getAgentAvailability('grok', { PATH: '' })).toEqual({
            agent: 'grok',
            available: false,
            reason: 'not_found',
        })
        expect(getAgentAvailability('claude', { PATH: '' })).toEqual({
            agent: 'claude',
            available: false,
            reason: 'not_found',
        })
        expect(getAgentAvailability('codex', {
            PATH: '',
            HAPI_CODEX_APP_SERVER_BIN: '/missing/codex',
        })).toEqual({
            agent: 'codex',
            available: false,
            reason: 'invalid_configuration',
        })
    })

    it('uses the configured Codex app-server executable for availability', async () => {
        const directory = await mkdtemp(join(tmpdir(), 'hapi-agent-path-'))
        const codex = await makeExecutable(directory, 'codex-app-server')

        expect(getAgentAvailability('codex', {
            PATH: '',
            HAPI_CODEX_APP_SERVER_BIN: codex,
        })).toEqual({ agent: 'codex', available: true })
    })

    it('checks the terminal Codex executable independently of the runner override', async () => {
        const directory = await mkdtemp(join(tmpdir(), 'hapi-agent-path-'))
        const codex = await makeExecutable(directory, 'codex')
        const resolveSpy = vi.spyOn(codexExecutable, 'resolveCodexCommand')
        try {
            resolveSpy.mockReturnValue({ command: codex, args: [] })
            expect(getAgentAvailability('codex', {
                PATH: '', HAPI_CODEX_APP_SERVER_BIN: '/missing/app-server'
            }, 'terminal')).toEqual({ agent: 'codex', available: true })

            resolveSpy.mockReturnValue({ command: join(directory, 'missing-codex'), args: [] })
            expect(getAgentAvailability('codex', {
                PATH: '', HAPI_CODEX_APP_SERVER_BIN: codex
            }, 'terminal')).toEqual({ agent: 'codex', available: false, reason: 'not_found' })
        } finally {
            resolveSpy.mockRestore()
        }
    })

    it('rejects malformed or missing DSH static configuration', async () => {
        const directory = await mkdtemp(join(tmpdir(), 'hapi-agent-path-'))
        await makeExecutable(directory, 'dsh')
        await makeExecutable(directory, 'dsh-acp-demo')
        expect(getAgentAvailability('dsh', {
            PATH: directory,
            HAPI_DSH_ACP_ARGS_JSON: 'not json',
        }).reason).toBe('invalid_configuration')
        expect(getAgentAvailability('dsh', {
            PATH: directory,
            HAPI_DSH_ACP_CONFIG: join(directory, 'missing.yml'),
        }).reason).toBe('invalid_configuration')

        const config = join(directory, 'cordis.yml')
        await writeFile(config, 'agents: []\n')
        expect(getAgentAvailability('dsh', {
            PATH: directory,
            HAPI_DSH_ACP_CONFIG: config,
        })).toEqual({ agent: 'dsh', available: true })
        expect(getAgentAvailability('dsh', {
            PATH: directory,
            HAPI_DSH_ACP_COMMAND: 'dsh-acp-demo',
            HAPI_DSH_ACP_CONFIG: config,
        })).toEqual({ agent: 'dsh', available: true })
    })

    it('accepts a macOS Codex app executable when the CLI is absent', async () => {
        const directory = await mkdtemp(join(tmpdir(), 'hapi-agent-path-'))
        const appCommand = join(directory, 'Codex.app', 'Contents', 'Resources', 'codex')
        await mkdir(join(directory, 'Codex.app', 'Contents', 'Resources'), { recursive: true })
        await writeFile(appCommand, '#!/bin/sh\n')
        await chmod(appCommand, 0o755)

        expect(resolveExecutable(appCommand, { pathValue: '' })).toBe(appCommand)
    })
})
