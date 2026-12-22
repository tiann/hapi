import { afterEach, describe, expect, it, vi } from 'vitest'
import { chmod, mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

vi.mock('@/utils/spawnWithTerminalGuard', () => ({
    spawnWithTerminalGuard: vi.fn(async () => {})
}))

import { spawnWithTerminalGuard } from '@/utils/spawnWithTerminalGuard'
import { cursorLocal } from './cursorLocal'

async function makeExecutable(directory: string, name: string): Promise<string> {
    const path = join(directory, name)
    await writeFile(path, '#!/bin/sh\nexit 0\n')
    await chmod(path, 0o755)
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
})
