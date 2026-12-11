import { afterEach, describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
    HAPI_MCP_OVERLAY_HOME_ENV,
    HAPI_MCP_OVERLAY_PID_START_ENV,
    isOverlayOwnerAncestor,
    overlayOwnerAllowsDisplayLinks,
    parentPredatesOrEqualsChild,
    parseWindowsProcessIdentity,
    readConfiguredOverlayHome,
    readProcessStartTime,
} from './cursorOverlayOwner'

describe('cursor overlay owner ancestry', () => {
    const previousHome = process.env[HAPI_MCP_OVERLAY_HOME_ENV]
    const previousPid = process.env.HAPI_MCP_OVERLAY_PID
    const previousStart = process.env[HAPI_MCP_OVERLAY_PID_START_ENV]

    afterEach(() => {
        if (previousHome === undefined) delete process.env[HAPI_MCP_OVERLAY_HOME_ENV]
        else process.env[HAPI_MCP_OVERLAY_HOME_ENV] = previousHome
        if (previousPid === undefined) delete process.env.HAPI_MCP_OVERLAY_PID
        else process.env.HAPI_MCP_OVERLAY_PID = previousPid
        if (previousStart === undefined) delete process.env[HAPI_MCP_OVERLAY_PID_START_ENV]
        else process.env[HAPI_MCP_OVERLAY_PID_START_ENV] = previousStart
    })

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

    it('reads the absolute overlay home recorded by the owning CLI', () => {
        const configured = join('/tmp', 'hapi overlay home')
        process.env[HAPI_MCP_OVERLAY_HOME_ENV] = configured
        expect(readConfiguredOverlayHome()).toBe(configured)
    })

    it('keeps spaces in a configured overlay home path', () => {
        const configured = join('/tmp', 'Jane Doe', '.hapi')
        process.env[HAPI_MCP_OVERLAY_HOME_ENV] = configured
        expect(readConfiguredOverlayHome()).toBe(configured)
        expect(readConfiguredOverlayHome()).toContain('Jane Doe')
    })

    it('withholds a missing overlay home instead of inventing the default home', () => {
        delete process.env[HAPI_MCP_OVERLAY_HOME_ENV]
        expect(readConfiguredOverlayHome()).toBeNull()
        expect(readConfiguredOverlayHome()).not.toBe(join(homedir(), '.hapi'))
    })

    it('withholds a relative overlay home', () => {
        process.env[HAPI_MCP_OVERLAY_HOME_ENV] = join('relative', 'hapi-home')
        expect(readConfiguredOverlayHome()).toBeNull()
    })

    it('allows display_links only when ancestry succeeds and the configured home is absolute', () => {
        process.env.HAPI_MCP_OVERLAY_PID = String(process.ppid)
        process.env[HAPI_MCP_OVERLAY_PID_START_ENV] = readProcessStartTime(process.ppid) ?? ''
        process.env[HAPI_MCP_OVERLAY_HOME_ENV] = join('/tmp', 'Jane Doe', '.hapi')
        expect(overlayOwnerAllowsDisplayLinks('2acd2599-525c-4774-825f-09ce7802549d')).toBe(true)

        delete process.env[HAPI_MCP_OVERLAY_HOME_ENV]
        expect(overlayOwnerAllowsDisplayLinks('2acd2599-525c-4774-825f-09ce7802549d')).toBe(false)
    })

    it('parses Windows CIM parent and creation identity', () => {
        expect(parseWindowsProcessIdentity('42\t2026-12-11T05:21:00.0000000Z')).toEqual({
            ppid: 42,
            start: '2026-12-11T05:21:00.0000000Z',
        })
        expect(parseWindowsProcessIdentity('not-an-identity')).toBeNull()
        expect(parseWindowsProcessIdentity('42\t')).toBeNull()
    })

    it('rejects a Windows parent created after the child', () => {
        expect(parentPredatesOrEqualsChild(
            '2026-12-11T05:21:00.0000000Z',
            '2026-12-11T05:22:00.0000000Z',
        )).toBe(true)
        expect(parentPredatesOrEqualsChild(
            '2026-12-11T05:23:00.0000000Z',
            '2026-12-11T05:22:00.0000000Z',
        )).toBe(false)
        expect(parentPredatesOrEqualsChild('10', '12')).toBe(true)
        expect(parentPredatesOrEqualsChild('13', '12')).toBe(false)
    })
})
