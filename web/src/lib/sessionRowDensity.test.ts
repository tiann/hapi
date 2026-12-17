import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
    SESSION_ROW_MEMBER_INDENT_REM,
    SESSION_ROW_PARENT_AFFORDANCE_REM,
    SESSION_ROW_TITLE_MIN_REM,
    SESSION_ROW_TITLE_MIN_SHARE,
    sessionRowTimeReferent,
    sessionRowTimeTitle,
    sessionRowVisibleAge,
    shouldShowSessionRowAge,
} from './sessionRowDensity'

describe('sessionRowDensity width budget', () => {
    it('gives the title a guaranteed minimum share and floor', () => {
        expect(SESSION_ROW_TITLE_MIN_SHARE).toBe(0.55)
        expect(SESSION_ROW_TITLE_MIN_REM).toBe(12)
    })

    it('keeps the title line from wrapping when archive actions appear', () => {
        const css = readFileSync(resolve(import.meta.dirname, '../index.css'), 'utf8')
        expect(css).not.toMatch(/\.session-row-header\s*\{[^}]*flex-wrap:\s*wrap/)
    })

    it('keeps the title on the first line', () => {
        const css = readFileSync(resolve(import.meta.dirname, '../index.css'), 'utf8')
        expect(css).toContain('container-name: session-row')
        expect(css).toContain('@container session-row (max-width: 32rem)')
        expect(css).toContain('flex-basis: 55%')
        expect(css).toMatch(/\.session-row-title\s*\{[^}]*min-width:\s*4ch/)
        expect(SESSION_ROW_TITLE_MIN_REM).toBe(12)
    })

    it('reserves grouping indent and a future flat-mode parent affordance', () => {
        expect(SESSION_ROW_MEMBER_INDENT_REM).toBe(2.125)
        expect(SESSION_ROW_PARENT_AFFORDANCE_REM).toBeGreaterThan(0)
    })

    it('places the pull-request chip on the metadata line, above a group summary', () => {
        const css = readFileSync(resolve(import.meta.dirname, '../index.css'), 'utf8')
        expect(css).toContain('.session-row-meta')
        expect(css).toContain('--session-row-parent-affordance: 1.75rem')
        expect(css).not.toContain('var(--session-row-parent-affordance')
        expect(css).toContain('.session-row-refs')
        expect(css).toMatch(/\.session-list-row\s*\{[^}]*display:\s*grid/)
        expect(css).toMatch(/\.session-row-refs[\s\S]*grid-row:\s*1/)
        expect(css).toMatch(/\.session-list-row\s*>\s*\.session-row-refs[\s\S]*top:\s*2\.25rem/)
        const refsBlock = css.match(/\.session-list-row\s*>\s*\.session-row-refs\s*\{[^}]*\}/)?.[0] ?? ''
        expect(refsBlock).toContain('top: 2.25rem')
        expect(refsBlock).toMatch(/z-index:\s*2/)
        expect(refsBlock).toMatch(/max-width:\s*40%/)
        expect(refsBlock).not.toContain('overflow: hidden')
        expect(refsBlock).not.toContain('max-height:')
        expect(css).toMatch(/\.session-row-quick-action[\s\S]*z-index:\s*2/)
        expect(css).toMatch(/session-group-summary[\s\S]*grid-row:\s*2/)
        expect(css).toMatch(/session-group-summary[\s\S]*z-index:\s*0/)
        expect(css).not.toMatch(/\.session-list-row:hover \.session-row-title\s*\{[^}]*padding-right:\s*var\(--session-row-action-span/)
        expect(css).toContain('--session-row-ref-reserve')
    })
})

describe('sessionRowDensity relative time', () => {
    it('names last activity as the default referent', () => {
        expect(sessionRowTimeReferent({
            imported: false,
            showStoppedTime: false,
            active: true,
        })).toBe('lastActivity')
    })

    it('names stop time when Active-first orders a stopped row by it', () => {
        expect(sessionRowTimeReferent({
            imported: false,
            showStoppedTime: true,
            active: false,
            activeAt: 1_000,
            updatedAt: 900,
        })).toBe('stoppedAt')
        expect(sessionRowTimeReferent({
            imported: false,
            showStoppedTime: true,
            active: true,
            activeAt: 1_000,
            updatedAt: 1_100,
        })).toBe('lastActivity')
    })

    it('uses last activity when a post-stop update is later than the stop', () => {
        expect(sessionRowTimeReferent({
            imported: false,
            showStoppedTime: true,
            active: false,
            activeAt: 1_000,
            updatedAt: 2_000,
        })).toBe('lastActivity')
    })

    it('uses bare age when activeAt is still the creation seed (never connected)', () => {
        const createdAt = 5_000
        expect(sessionRowTimeReferent({
            imported: false,
            showStoppedTime: true,
            active: false,
            createdAt,
            activeAt: createdAt,
            updatedAt: createdAt,
        })).toBe('lastActivity')
        // Real stop after a connect: activeAt moved past createdAt.
        expect(sessionRowTimeReferent({
            imported: false,
            showStoppedTime: true,
            active: false,
            createdAt,
            activeAt: createdAt + 60_000,
            updatedAt: createdAt + 60_000,
        })).toBe('stoppedAt')
    })

    it('names Codex import age while the import marker is set', () => {
        expect(sessionRowTimeReferent({
            imported: true,
            showStoppedTime: false,
            active: true,
        })).toBe('importedFromCodex')
    })

    it('keeps last-activity ages bare and names stop and import ages in the visible text', () => {
        const t = (key: string, params?: Record<string, string | number>) => {
            if (key === 'session.time.visible.stopped') return `stop ${params?.time}`
            if (key === 'session.time.visible.imported') return `import ${params?.time}`
            return key
        }
        expect(sessionRowVisibleAge({
            referent: 'lastActivity',
            relativeLabel: '23h',
            importAgeAlreadyNamed: false,
            t,
        })).toBe('23h')
        expect(sessionRowVisibleAge({
            referent: 'stoppedAt',
            relativeLabel: '23h',
            importAgeAlreadyNamed: false,
            t,
        })).toBe('stop 23h')
        expect(sessionRowVisibleAge({
            referent: 'stoppedAt',
            relativeLabel: '12/04',
            importAgeAlreadyNamed: false,
            t,
        })).toBe('stop 12/04')
        expect(sessionRowVisibleAge({
            referent: 'importedFromCodex',
            relativeLabel: 'import 3h',
            importAgeAlreadyNamed: true,
            t,
        })).toBe('import 3h')
        expect(sessionRowVisibleAge({
            referent: 'importedFromCodex',
            relativeLabel: '2w',
            importAgeAlreadyNamed: false,
            t,
        })).toBe('import 2w')
        expect(sessionRowVisibleAge({
            referent: 'importedFromCodex',
            relativeLabel: '11/01',
            importAgeAlreadyNamed: false,
            t,
        })).toBe('import 11/01')
    })

    it('keeps the age visible while a turn is running', () => {
        expect(shouldShowSessionRowAge({ thinking: true, unread: false })).toBe(true)
        expect(shouldShowSessionRowAge({ thinking: true, unread: true })).toBe(true)
        expect(shouldShowSessionRowAge({ thinking: false, unread: false })).toBe(true)
    })

    it('appends blocked-since to the age tooltip when the blocker started earlier', () => {
        const t = (key: string, params?: Record<string, string | number>) => {
            if (key === 'session.time.referent.lastActivity') return `Last activity ${params?.time}`
            if (key === 'session.time.referent.blockedSince') return `Blocked since ${params?.time}`
            return key
        }
        expect(sessionRowTimeTitle('lastActivity', 'Dec 1, 2026, 10:00 AM', t, 'Dec 1, 2026, 9:00 AM'))
            .toBe('Last activity Dec 1, 2026, 10:00 AM · Blocked since Dec 1, 2026, 9:00 AM')
        expect(sessionRowTimeTitle('lastActivity', 'Dec 1, 2026, 10:00 AM', t, null))
            .toBe('Last activity Dec 1, 2026, 10:00 AM')
    })

})
