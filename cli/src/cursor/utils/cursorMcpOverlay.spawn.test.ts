import { afterEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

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

import { cursorMcpEnableCwd, installCursorMcpOverlay } from './cursorMcpOverlay'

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

    it('enables MCP through cross-spawn so a Windows batch shim can start', () => {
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

        installCursorMcpOverlay(cwd, { command: 'echo', args: ['bridge'] }, {
            serverId: 'hapi-cross-spawn-enable',
            mcpConfigDir: join(cwd, '.cursor'),
        })

        expect(spawnSyncCross).toHaveBeenCalledWith(
            selected,
            ['mcp', 'enable', 'hapi-cross-spawn-enable'],
            expect.objectContaining({ cwd })
        )
    })

    it('runs a Windows batch MCP enable from the trusted resolve directory', () => {
        expect(cursorMcpEnableCwd('/opt/cursor/agent.cmd', '/tmp/session-workspace', 'win32', '/tmp/trusted-runner')).toBe('/tmp/trusted-runner')
        expect(cursorMcpEnableCwd('/opt/cursor/agent', '/tmp/session-workspace', 'linux', '/tmp/trusted-runner')).toBe('/tmp/session-workspace')
    })
})
