import { afterEach, describe, expect, it, vi } from 'vitest'
import { chmod, mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'

vi.mock('@/utils/spawnWithTerminalGuard', () => ({
    spawnWithTerminalGuard: vi.fn(async () => {})
}))

import { spawnWithTerminalGuard } from '@/utils/spawnWithTerminalGuard'
import { cursorLocal } from './cursorLocal'

function cursorAgentFixtureName(base: string): string {
    if (process.platform !== 'win32') {
        return base
    }
    const match = (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
        .split(';')
        .map((entry) => entry.trim())
        .find((entry) => entry.toLowerCase() === '.cmd')
    return `${base}${match ?? '.cmd'}`
}

async function makeExecutable(directory: string, base: string): Promise<string> {
    const name = cursorAgentFixtureName(base)
    const path = join(directory, name)
    const windows = process.platform === 'win32'
    await writeFile(path, windows ? '@echo off\r\nexit /b 0\r\n' : '#!/bin/sh\nexit 0\n')
    if (!windows) {
        await chmod(path, 0o755)
    }
    return path
}

describe('cursorLocal launch command', () => {
    const previousPath = process.env.HAPI_CURSOR_PATH
    const previousResolveCwd = process.env.HAPI_CURSOR_RESOLVE_CWD

    afterEach(() => {
        if (previousPath === undefined) delete process.env.HAPI_CURSOR_PATH
        else process.env.HAPI_CURSOR_PATH = previousPath
        if (previousResolveCwd === undefined) delete process.env.HAPI_CURSOR_RESOLVE_CWD
        else process.env.HAPI_CURSOR_RESOLVE_CWD = previousResolveCwd
        vi.mocked(spawnWithTerminalGuard).mockClear()
    })

    it('rejects a relative HAPI_CURSOR_PATH instead of spawning it from the workspace', async () => {
        const workspace = await mkdtemp(join(tmpdir(), 'hapi-cursor-local-rel-'))
        await mkdir(join(workspace, 'bin'), { recursive: true })
        await makeExecutable(join(workspace, 'bin'), 'agent')
        process.env.HAPI_CURSOR_PATH = 'bin/agent'
        process.env.HAPI_CURSOR_RESOLVE_CWD = workspace

        await expect(cursorLocal({
            abort: new AbortController().signal,
            chatId: null,
            path: workspace
        })).rejects.toThrow(/HAPI_CURSOR_PATH|could not be resolved|absolute/)

        expect(spawnWithTerminalGuard).not.toHaveBeenCalled()
    })

    it('spawns the absolute selected Cursor executable', async () => {
        const directory = await mkdtemp(join(tmpdir(), 'hapi-cursor-local-abs-'))
        const selected = await makeExecutable(directory, 'cursor-agent')
        process.env.HAPI_CURSOR_PATH = selected

        await cursorLocal({
            abort: new AbortController().signal,
            chatId: null,
            path: directory
        })

        expect(spawnWithTerminalGuard).toHaveBeenCalledWith(expect.objectContaining({
            command: selected
        }))
    })

    it('spawns the selected executable without a Windows shell so spaced paths stay intact', async () => {
        const directory = await mkdtemp(join(tmpdir(), 'hapi-cursor local spaced-'))
        const selected = await makeExecutable(directory, 'cursor-agent')
        process.env.HAPI_CURSOR_PATH = selected

        await cursorLocal({
            abort: new AbortController().signal,
            chatId: null,
            path: directory
        })

        expect(spawnWithTerminalGuard).toHaveBeenCalledWith(expect.objectContaining({
            command: selected,
            shell: false
        }))
    })

    it('keeps spawn cwd at the session workspace so native --worktree resolves the right repo', async () => {
        const directory = await mkdtemp(join(tmpdir(), 'hapi-cursor-local-cwd-'))
        const selected = await makeExecutable(directory, 'cursor-agent')
        process.env.HAPI_CURSOR_PATH = selected

        await cursorLocal({
            abort: new AbortController().signal,
            chatId: null,
            path: directory,
            worktree: true
        })

        expect(spawnWithTerminalGuard).toHaveBeenCalledWith(expect.objectContaining({
            cwd: directory
        }))
    })

    it('rewrites relative PATH entries against the trusted resolve cwd instead of the workspace', async () => {
        const trusted = await mkdtemp(join(tmpdir(), 'hapi-cursor-local-trusted-'))
        const workspace = await mkdtemp(join(tmpdir(), 'hapi-cursor-local-workspace-'))
        const selected = await makeExecutable(trusted, 'cursor-agent')
        const previousRawPath = process.env.PATH
        process.env.HAPI_CURSOR_PATH = selected
        process.env.HAPI_CURSOR_RESOLVE_CWD = trusted
        process.env.PATH = `relative-bin${delimiter}${previousRawPath ?? ''}`

        try {
            await cursorLocal({
                abort: new AbortController().signal,
                chatId: null,
                path: workspace
            })

            const call = vi.mocked(spawnWithTerminalGuard).mock.calls[0]?.[0]
            expect(call?.env?.PATH?.split(delimiter)[0]).toBe(join(trusted, 'relative-bin'))
        } finally {
            if (previousRawPath === undefined) delete process.env.PATH
            else process.env.PATH = previousRawPath
        }
    })
})
