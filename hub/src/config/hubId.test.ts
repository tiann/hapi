import { describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getOrCreateHubId } from './hubId'

describe('getOrCreateHubId', () => {
    it('generates and persists a stable UUID per data directory', async () => {
        const dirA = mkdtempSync(join(tmpdir(), 'hapi-hub-id-a-'))
        const dirB = mkdtempSync(join(tmpdir(), 'hapi-hub-id-b-'))
        try {
            const first = await getOrCreateHubId(dirA)
            expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)

            // Reload from same directory (cached) and via another directory (forces re-read of dirA).
            expect(await getOrCreateHubId(dirA)).toBe(first)
            const second = await getOrCreateHubId(dirB)
            expect(second).not.toBe(first)
            expect(await getOrCreateHubId(dirA)).toBe(first)

            const persisted = JSON.parse(readFileSync(join(dirA, 'hub-id.json'), 'utf8')) as { hubId: string }
            expect(persisted.hubId).toBe(first)
        } finally {
            rmSync(dirA, { recursive: true, force: true })
            rmSync(dirB, { recursive: true, force: true })
        }
    })

    it('reads an existing pre-seeded hub-id.json', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'hapi-hub-id-seed-'))
        try {
            writeFileSync(join(dir, 'hub-id.json'), JSON.stringify({ hubId: 'hub-uuid-custom' }), 'utf8')
            expect(await getOrCreateHubId(dir)).toBe('hub-uuid-custom')
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    })
})
