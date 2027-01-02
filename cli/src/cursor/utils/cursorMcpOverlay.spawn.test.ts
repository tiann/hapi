import { afterEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { pathEnvKey } from '@/agent/agentLaunchCommand'

const spawnSyncCross = vi.hoisted(() => vi.fn(() => ({
    status: 0,
    stdout: '',
    stderr: '',
    pid: 1,
    output: ['', ''],
    signal: null,
})))

vi.mock('cross-spawn', () => ({
    default: Object.assign(vi.fn(), { sync: spawnSyncCross }),
    sync: spawnSyncCross,
}))

import { installCursorMcpOverlay } from './cursorMcpOverlay'

describe('default Cursor MCP enable spawn', () => {
    const roots: string[] = []
    const previousPath = process.env.HAPI_CURSOR_PATH

    afterEach(() => {
        spawnSyncCross.mockClear()
        for (const root of roots.splice(0)) {
            rmSync(root, { recursive: true, force: true })
        }
        if (previousPath === undefined) delete process.env.HAPI_CURSOR_PATH
        else process.env.HAPI_CURSOR_PATH = previousPath
    })

    it('enables MCP through cross-spawn from the session cwd on every platform', () => {
        const cwd = join(tmpdir(), `hapi-cursor-mcp-spawn-${randomUUID()}`)
        mkdirSync(join(cwd, '.cursor'), { recursive: true })
        roots.push(cwd)
        const selectedDir = join(tmpdir(), `hapi-cursor-mcp-bin-${randomUUID()}`)
        mkdirSync(selectedDir, { recursive: true })
        roots.push(selectedDir)
        const selected = join(selectedDir, process.platform === 'win32' ? 'agent.cmd' : 'cursor-agent')
        writeFileSync(selected, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\nexit 0\n')
        if (process.platform !== 'win32') chmodSync(selected, 0o755)
        process.env.HAPI_CURSOR_PATH = selected

        const trustedCwd = mkdtempSync(join(tmpdir(), 'hapi-cursor-mcp-trusted-'))
        roots.push(trustedCwd)
        const previousResolveCwd = process.env.HAPI_CURSOR_RESOLVE_CWD
        process.env.HAPI_CURSOR_RESOLVE_CWD = trustedCwd

        try {
            installCursorMcpOverlay(cwd, { command: 'echo', args: ['bridge'] }, {
                serverId: 'hapi-cross-spawn-enable',
                mcpConfigDir: join(cwd, '.cursor'),
            })

            expect(spawnSyncCross).toHaveBeenCalledWith(
                selected,
                ['mcp', 'enable', 'hapi-cross-spawn-enable'],
                // cwd stays at the session workspace on every platform --
                // helper lookup is closed by cursorSpawnEnv
                // (NoDefaultCurrentDirectoryInExePath on Windows) and
                // absolutizeEnvPath's PATH rewrite, not by moving cwd. Same
                // choice createCursorAcpBackend makes for the identical
                // hazard class.
                expect.objectContaining({
                    cwd,
                })
            )
        } finally {
            if (previousResolveCwd === undefined) delete process.env.HAPI_CURSOR_RESOLVE_CWD
            else process.env.HAPI_CURSOR_RESOLVE_CWD = previousResolveCwd
        }
    })

    it('rewrites a relative PATH entry against the trusted resolve cwd even for a non-batch command that keeps cwd at the workspace', () => {
        const cwd = join(tmpdir(), `hapi-cursor-mcp-spawn-${randomUUID()}`)
        mkdirSync(join(cwd, '.cursor'), { recursive: true })
        roots.push(cwd)
        const selectedDir = join(tmpdir(), `hapi-cursor-mcp-bin-${randomUUID()}`)
        mkdirSync(selectedDir, { recursive: true })
        roots.push(selectedDir)
        // Platform-adaptive, same as the test above: the resolver appends
        // PATHEXT extensions when verifying this override on Windows, so an
        // extensionless fixture never resolves there and the test fails
        // before it can reach the mocked spawn at all.
        const selected = join(selectedDir, process.platform === 'win32' ? 'agent.exe' : 'cursor-agent')
        writeFileSync(selected, process.platform === 'win32' ? '' : '#!/bin/sh\nexit 0\n')
        if (process.platform !== 'win32') chmodSync(selected, 0o755)
        process.env.HAPI_CURSOR_PATH = selected

        const trustedCwd = mkdtempSync(join(tmpdir(), 'hapi-cursor-mcp-trusted-'))
        roots.push(trustedCwd)
        const previousResolveCwd = process.env.HAPI_CURSOR_RESOLVE_CWD
        const previousRawPath = process.env.PATH
        process.env.HAPI_CURSOR_RESOLVE_CWD = trustedCwd
        process.env.PATH = `relative-bin${delimiter}${previousRawPath ?? ''}`

        try {
            installCursorMcpOverlay(cwd, { command: 'echo', args: ['bridge'] }, {
                serverId: 'hapi-cross-spawn-path-rewrite',
                mcpConfigDir: join(cwd, '.cursor'),
            })

            const call = spawnSyncCross.mock.calls[0] as unknown as [string, string[], { cwd?: string; env?: Record<string, string> }]
            const options = call?.[2]
            expect(options?.cwd).toBe(cwd)
            // Case-insensitive: the rewrite preserves whichever casing the
            // ambient env's PATH key was already stored under (`Path` on a
            // real Windows host), not necessarily the literal `PATH`.
            const env = options?.env ?? {}
            const rewrittenPath = env[pathEnvKey(env)]
            expect(rewrittenPath?.split(delimiter)[0]).toBe(join(trustedCwd, 'relative-bin'))
        } finally {
            if (previousResolveCwd === undefined) delete process.env.HAPI_CURSOR_RESOLVE_CWD
            else process.env.HAPI_CURSOR_RESOLVE_CWD = previousResolveCwd
            if (previousRawPath === undefined) delete process.env.PATH
            else process.env.PATH = previousRawPath
        }
    })
})
