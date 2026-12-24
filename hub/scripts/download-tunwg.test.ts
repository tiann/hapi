import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TUNWG_ASSETS, TUNWG_VERSION, downloadTunwg, ensureVerifiedFile, tunwgAssetUrl } from './download-tunwg'

const sha256 = (data: string) => createHash('sha256').update(data).digest('hex')

type FetchLog = string[]

function fakeFetch(bodies: Record<string, string>, log: FetchLog): typeof fetch {
    return (async (input: string | URL | Request) => {
        const url = String(input)
        log.push(url)
        const body = bodies[url]
        if (body === undefined) {
            return new Response('not found', { status: 404, statusText: 'Not Found' })
        }
        return new Response(body)
    }) as typeof fetch
}

describe('tunwg download', () => {
    let dir: string

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'hapi-tunwg-'))
    })

    afterEach(() => {
        rmSync(dir, { recursive: true, force: true })
    })

    it('downloads from the pinned release tag, never releases/latest', () => {
        for (const asset of Object.values(TUNWG_ASSETS)) {
            const url = tunwgAssetUrl(asset.asset)
            expect(url).not.toContain('/latest/')
            expect(url).toBe(
                `https://github.com/tiann/tunwg/releases/download/${encodeURIComponent(TUNWG_VERSION)}/${asset.asset}`
            )
            expect(asset.sha256).toMatch(/^[0-9a-f]{64}$/)
        }
    })

    it('writes a download whose digest matches', async () => {
        const log: FetchLog = []
        const dest = join(dir, 'tunwg-x64-linux')
        await ensureVerifiedFile({
            url: 'https://example.test/tunwg',
            destPath: dest,
            sha256: sha256('good binary'),
            fetchImpl: fakeFetch({ 'https://example.test/tunwg': 'good binary' }, log)
        })

        expect(readFileSync(dest, 'utf8')).toBe('good binary')
        expect(log).toEqual(['https://example.test/tunwg'])
    })

    it('fails on a digest mismatch and leaves nothing behind', async () => {
        const dest = join(dir, 'tunwg-x64-linux')
        await expect(ensureVerifiedFile({
            url: 'https://example.test/tunwg',
            destPath: dest,
            sha256: sha256('good binary'),
            fetchImpl: fakeFetch({ 'https://example.test/tunwg': 'tampered binary' }, [])
        })).rejects.toThrow(/sha256 mismatch/)

        expect(readdirSync(dir)).toEqual([])
    })

    it('keeps an existing file whose digest matches without downloading', async () => {
        const log: FetchLog = []
        const dest = join(dir, 'tunwg-x64-linux')
        writeFileSync(dest, 'good binary')

        await ensureVerifiedFile({
            url: 'https://example.test/tunwg',
            destPath: dest,
            sha256: sha256('good binary'),
            fetchImpl: fakeFetch({}, log)
        })

        expect(log).toEqual([])
        expect(readFileSync(dest, 'utf8')).toBe('good binary')
    })

    it('replaces an existing file whose digest does not match', async () => {
        const dest = join(dir, 'tunwg-x64-linux')
        writeFileSync(dest, 'stale binary from an older release')

        await ensureVerifiedFile({
            url: 'https://example.test/tunwg',
            destPath: dest,
            sha256: sha256('good binary'),
            fetchImpl: fakeFetch({ 'https://example.test/tunwg': 'good binary' }, [])
        })

        expect(readFileSync(dest, 'utf8')).toBe('good binary')
    })

    it('keeps a mismatched existing file when the replacement also mismatches', async () => {
        const dest = join(dir, 'tunwg-x64-linux')
        writeFileSync(dest, 'stale binary')

        await expect(ensureVerifiedFile({
            url: 'https://example.test/tunwg',
            destPath: dest,
            sha256: sha256('good binary'),
            fetchImpl: fakeFetch({ 'https://example.test/tunwg': 'tampered binary' }, [])
        })).rejects.toThrow(/sha256 mismatch/)

        expect(readFileSync(dest, 'utf8')).toBe('stale binary')
        expect(readdirSync(dir)).toEqual(['tunwg-x64-linux'])
    })

    it('downloads every platform binary and the license to their embedded file names', async () => {
        const bodies: Record<string, string> = {}
        const assets = Object.fromEntries(Object.entries(TUNWG_ASSETS).map(([platform, asset]) => {
            const body = `binary for ${platform}`
            bodies[tunwgAssetUrl(asset.asset)] = body
            return [platform, { ...asset, sha256: sha256(body) }]
        }))
        const license = { url: 'https://example.test/LICENSE', sha256: sha256('MIT') }
        bodies[license.url] = 'MIT'

        await downloadTunwg({ toolsDir: dir, assets, license, fetchImpl: fakeFetch(bodies, []) })

        expect(readdirSync(dir).sort()).toEqual([
            'LICENSE',
            'tunwg-arm64-darwin',
            'tunwg-arm64-linux',
            'tunwg-x64-darwin',
            'tunwg-x64-linux',
            'tunwg-x64-win32.exe'
        ])
        expect(existsSync(join(dir, 'LICENSE'))).toBe(true)
    })
})
