import { describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
    isOverlayOwnerAncestor,
    readOverlayOwnerHome,
    readProcessStartTime,
} from './cursorOverlayOwner'

describe('cursor overlay owner ancestry', () => {
    it('reads a stable start time for the current process', () => {
        const start = readProcessStartTime(process.pid)
        expect(start).toMatch(/^\d+$/)
        expect(readProcessStartTime(process.pid)).toBe(start)
    })

    it('accepts a live ancestor whose recorded start time still matches', () => {
        const ownerPid = process.ppid
        const start = readProcessStartTime(ownerPid)
        expect(start).toBeTruthy()
        expect(isOverlayOwnerAncestor({
            overlayPid: ownerPid,
            recordedStart: start!,
        })).toBe(true)
    })

    it('rejects a live process that is not an ancestor', async () => {
        const child = spawn('sleep', ['30'], { stdio: 'ignore' })
        try {
            expect(child.pid).toBeTypeOf('number')
            const start = readProcessStartTime(child.pid!)
            expect(start).toBeTruthy()
            expect(isOverlayOwnerAncestor({
                overlayPid: child.pid!,
                recordedStart: start!,
            })).toBe(false)
        } finally {
            child.kill('SIGTERM')
        }
    })

    it('rejects a recycled pid whose start time no longer matches the overlay record', () => {
        const ownerPid = process.ppid
        const start = readProcessStartTime(ownerPid)
        expect(start).toBeTruthy()
        expect(isOverlayOwnerAncestor({
            overlayPid: ownerPid,
            recordedStart: String(Number(start) + 1),
        })).toBe(false)
    })

    it('rejects a dead overlay pid', () => {
        expect(isOverlayOwnerAncestor({
            overlayPid: 2_147_483_646,
            recordedStart: '1',
        })).toBe(false)
    })

    it('reads HAPI_HOME from the overlay owner process environment', () => {
        const home = readOverlayOwnerHome(process.pid)
        // /proc/<pid>/environ is the initial environment, which is what a live
        // CLI process actually has. Do not compare against later process.env edits.
        const initial = readFileSync(`/proc/${process.pid}/environ`)
            .toString('utf8')
            .split('\0')
            .find((entry) => entry.startsWith('HAPI_HOME='))
            ?.slice('HAPI_HOME='.length)
        const expected = initial && initial.length > 0 ? initial : join(homedir(), '.hapi')
        expect(home).toBe(expected)
    })

    it('returns null when the overlay owner environment cannot be read', () => {
        expect(readOverlayOwnerHome(2_147_483_646)).toBeNull()
    })

    it('does not invent a home when the owner environ read fails', () => {
        const home = readOverlayOwnerHome(2_147_483_646)
        expect(home).toBeNull()
        expect(home).not.toBe(join(homedir(), '.hapi'))
    })
})
