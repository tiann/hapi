import { fchmodSync, fstatSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mcpServerFilePath, publishMcpServer, readMcpServerToken } from './mcpServerCredential'

vi.mock('node:fs', async (importOriginal) => {
    const fs = await importOriginal<typeof import('node:fs')>()
    return { ...fs, fstatSync: vi.fn(fs.fstatSync), writeFileSync: vi.fn(fs.writeFileSync) }
})

describe.skipIf(process.platform === 'win32')('POSIX MCP credential publication', () => {
    const server = { url: 'http://localhost:1234/mcp', token: 'test-only' }
    let root: string

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'hapi-credential-'))
        vi.stubEnv('HAPI_HOME', join(root, 'home'))
        vi.stubEnv('TMPDIR', root)
        vi.clearAllMocks()
    })

    afterEach(() => {
        vi.resetAllMocks()
        vi.unstubAllEnvs()
        rmSync(root, { recursive: true, force: true })
    })

    it('writes only to the private fallback when the session file grants group access', async () => {
        const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
        vi.mocked(fstatSync).mockImplementationOnce((fd) => {
            fchmodSync(fd, 0o640)
            return fs.fstatSync(fd)
        })
        const path = publishMcpServer('session', server)
        expect(path).not.toBe(mcpServerFilePath('session'))
        expect(readdirSync(dirname(mcpServerFilePath('session')))).toEqual([])
        expect(writeFileSync).toHaveBeenCalledOnce()
        expect(statSync(path).mode & 0o777).toBe(0o600)
        expect(readMcpServerToken(path, server.url)).toBe(server.token)
    })

    it('never writes a credential if neither location is private', async () => {
        const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
        vi.mocked(fstatSync).mockImplementation((fd) => {
            fchmodSync(fd, 0o604)
            return fs.fstatSync(fd)
        })
        expect(() => publishMcpServer('session', server)).toThrow(/permissions/)
        expect(writeFileSync).not.toHaveBeenCalled()
    })
})
