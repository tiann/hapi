import { beforeEach, describe, expect, it, vi } from 'vitest'

const { execFileMock } = vi.hoisted(() => ({ execFileMock: vi.fn() }))
vi.mock('node:child_process', () => ({ execFile: execFileMock }))

import { isUnifiedCursorCli } from './cursorCliRuntime'

const unifiedVersion = 'grok 2.0.9 (a43f92cc35ed, public 1.0.100) [unified]\n'

describe('isUnifiedCursorCli', () => {
    beforeEach(() => { execFileMock.mockReset() })

    it('probes the Cursor launcher and recognizes the unified version', async () => {
        execFileMock.mockImplementation((_command, _args, _options, callback) => {
            callback(null, unifiedVersion, '')
        })

        await expect(isUnifiedCursorCli()).resolves.toBe(true)
        expect(execFileMock).toHaveBeenCalledExactlyOnceWith('agent', ['--version'], expect.objectContaining({
            shell: process.platform === 'win32',
            timeout: 2_000,
            killSignal: 'SIGKILL',
        }), expect.any(Function))
    })

    it.each(['2026.11.22-e9042b2', 'grok 1.0.100', 'unknown version'])('retains the legacy path for %s', async version => {
        execFileMock.mockImplementation((_command, _args, _options, callback) => {
            callback(null, version, '')
        })

        await expect(isUnifiedCursorCli()).resolves.toBe(false)
    })

    it.each(['ENOENT', 'ETIMEDOUT'])('retains the legacy path on %s', async code => {
        execFileMock.mockImplementation((_command, _args, _options, callback) => {
            callback(Object.assign(new Error(code), { code }), unifiedVersion, '')
        })

        await expect(isUnifiedCursorCli()).resolves.toBe(false)
    })
})
