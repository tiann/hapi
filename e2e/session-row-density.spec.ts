import { expect, test, type Locator, type Page } from '@playwright/test'

const FIXTURE = '/e2e-fixtures/session-row-density-fixture.html'

async function open(page: Page, lang = 'en') {
    await page.setViewportSize({ width: 360, height: 900 })
    await page.goto(`${FIXTURE}?lang=${lang}`)
    await expect(page.getByTestId('density-shell')).toBeVisible()
}

async function measureOverflow(locator: Locator) {
    return locator.evaluate((el) => {
        const style = getComputedStyle(el)
        return {
            text: (el.textContent ?? '').trim(),
            scrollWidth: el.scrollWidth,
            clientWidth: el.clientWidth,
            overflowX: style.overflowX,
            whiteSpace: style.whiteSpace,
        }
    })
}

function boxesOverlap(a: { x: number; y: number; width: number; height: number }, b: {
    x: number
    y: number
    width: number
    height: number
}) {
    return a.x < b.x + b.width
        && a.x + a.width > b.x
        && a.y < b.y + b.height
        && a.y + a.height > b.y
}

/** True when every client rect of the node's text sits inside overflow clip ancestors. */
async function tooltipTextPaintsInsideClip(locator: Locator) {
    return locator.evaluate((el) => {
        if (!(el as HTMLElement).offsetHeight) return false
        const range = document.createRange()
        range.selectNodeContents(el)
        const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0)
        if (rects.length === 0) return false
        let node: Element | null = el.parentElement
        while (node) {
            const style = getComputedStyle(node)
            const clips = /(auto|scroll|hidden|clip)/.test(style.overflowX)
                || /(auto|scroll|hidden|clip)/.test(style.overflowY)
                || /(auto|scroll|hidden|clip)/.test(style.overflow)
            if (clips) {
                const box = node.getBoundingClientRect()
                return rects.every((r) =>
                    r.left >= box.left - 1
                    && r.right <= box.right + 1
                    && r.top >= box.top - 1
                    && r.bottom <= box.bottom + 1
                )
            }
            node = node.parentElement
        }
        return true
    })
}

test.describe('session row density geometry (#2891)', () => {
    test('compact ages stay unclipped on a 280px indented member row', async ({ page }) => {
        await open(page)
        await page.getByRole('button', { name: /2 members|members/i }).click()
        const members = page.getByTestId('session-group-members')
        await expect(members).toBeVisible()

        const stoppedAge = members.locator('[data-session-row-id="density-stopped-member"] [data-testid="session-row-age"]')
        const importedAge = members.locator('[data-session-row-id="density-imported-member"] [data-testid="session-row-age"]')
        await expect(stoppedAge).toBeVisible()
        await expect(importedAge).toBeVisible()

        expect((await stoppedAge.textContent())?.length ?? 0).toBeGreaterThan(0)
        expect((await importedAge.textContent())?.length ?? 0).toBeGreaterThan(0)
        await expect(stoppedAge).toHaveText(/^stop /)
        // Prior-year imports keep a two-digit year so years stay distinct without YYYY width.
        await expect(importedAge).toHaveText(/^import \d{2}\/\d{2}\/\d{2}$/)

        const stoppedTitle = members.locator('[data-session-row-id="density-stopped-member"] [data-testid="session-row-title"]')
        const titleBox = await stoppedTitle.boundingBox()
        const ageBox = await stoppedAge.boundingBox()
        expect(titleBox && ageBox).toBeTruthy()
        expect(titleBox!.width).toBeGreaterThan(32)
        expect(titleBox!.x + titleBox!.width).toBeLessThanOrEqual(ageBox!.x + 1)

        await page.evaluate(() => { document.documentElement.style.fontSize = '130%' })
        await expect(importedAge).toBeVisible()
        // Full import + MM/DD/YY stays measurable; title yields first.
        await expect(importedAge).toHaveText(/^import \d{2}\/\d{2}\/\d{2}$/)
        const ageOverflow = await measureOverflow(importedAge)
        expect(ageOverflow.scrollWidth).toBeLessThanOrEqual(ageOverflow.clientWidth + 1)
        const importedTitle = members.locator('[data-session-row-id="density-imported-member"] [data-testid="session-row-title"]')
        const importedTitleBox = await importedTitle.boundingBox()
        expect(importedTitleBox).toBeTruthy()
        expect(importedTitleBox!.width).toBeGreaterThan(24)
        const importedAgeBox = await importedAge.boundingBox()
        expect(importedAgeBox).toBeTruthy()
        expect(importedAgeBox!.height).toBeLessThan(28)
    })

    test('mention preview keeps title and Codex age from overlapping at 320px', async ({ page }) => {
        await open(page)
        const preview = page.getByTestId('density-mention-preview')
        const title = preview.getByTestId('session-row-title')
        const age = preview.getByTestId('session-row-age')
        await expect(age).toBeVisible()
        const titleBox = await title.boundingBox()
        const ageBox = await age.boundingBox()
        expect(titleBox && ageBox).toBeTruthy()
        expect(titleBox!.x + titleBox!.width).toBeLessThanOrEqual(ageBox!.x + 1)
        const overflow = await measureOverflow(age)
        expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth + 1)
    })

    test('todo count stays measurable beside a wide PR chip', async ({ page }) => {
        await open(page)
        const row = page.locator('[data-session-row-id="density-leader"]')
        const trail = row.locator('.session-row-meta .ml-auto')
        const chip = row.getByTestId('session-pr-chip')
        await expect(chip).toBeVisible()
        await expect(trail).toContainText(/\d/)
        // Trail is laid out inside the PR reserve; its box must end left of the chip.
        // (Todo text nodes can report unclipped scroll width — compare trail vs chip.)
        const trailBox = await trail.boundingBox()
        const chipBox = await chip.boundingBox()
        expect(trailBox && chipBox).toBeTruthy()
        expect(trailBox!.x + trailBox!.width).toBeLessThanOrEqual(chipBox!.x + 1)
        expect(trailBox!.width).toBeGreaterThan(24)
    })

    test('indented member todos truncate instead of painting under the PR chip', async ({ page }) => {
        await open(page)
        await page.evaluate(() => { document.documentElement.style.fontSize = '130%' })
        await page.getByRole('button', { name: /2 members|members/i }).click()
        const row = page.locator('[data-session-row-id="density-stopped-member"]')
        const trail = row.locator('.session-row-meta .ml-auto')
        const chip = row.getByTestId('session-pr-chip')
        await expect(chip).toBeVisible()
        await expect(trail).toContainText(/\d/)
        const trailBox = await trail.boundingBox()
        const chipBox = await chip.boundingBox()
        expect(trailBox && chipBox).toBeTruthy()
        expect(trailBox!.x + trailBox!.width).toBeLessThanOrEqual(chipBox!.x + 1)
    })

    test('keyboard focus: one combined bubble paints permission and firing time; Archive clears the PR chip', async ({ page }) => {
        await open(page)
        const row = page.locator('[data-session-row-id="density-leader"]')
        const rowButton = row.locator('.session-row-control')
        await rowButton.focus()
        const combined = row.locator('[id$="-combined"]')
        await expect(combined).toBeVisible()
        await expect(combined.getByText(/Bash/)).toBeVisible()
        await expect(combined.getByText(/Fires /)).toBeVisible()
        const cls = await combined.getAttribute('class')
        expect(cls ?? '').toMatch(/left-1/)
        expect(cls ?? '').toMatch(/right-1/)
        expect(cls ?? '').toContain('top-full')
        await expect(combined.getByText(/Scheduled message pending/i)).toHaveCount(0)
        await expect(combined.getByText(/^Approve:/)).toHaveCount(0)
        expect(await tooltipTextPaintsInsideClip(combined)).toBe(true)
        // Individual hover bubbles stay hidden on row keyboard focus.
        const permissionOnly = row.locator('[id$="-attention"]')
        const scheduleOnly = row.locator('[id$="-schedule"]')
        await expect(permissionOnly).toBeHidden()
        await expect(scheduleOnly).toBeHidden()
        // Archive is reachable on keyboard focus without covering the PR chip.
        const archive = row.getByRole('button', { name: /archive/i })
        await expect(archive).toBeVisible()
        const chip = row.getByTestId('session-pr-chip')
        const archiveBox = await archive.boundingBox()
        const chipBox = await chip.boundingBox()
        expect(archiveBox && chipBox).toBeTruthy()
        expect(boxesOverlap(archiveBox!, chipBox!)).toBe(false)
    })

    test('blocked-since stays on the blocked chip when Archive hover hides the trail', async ({ page }) => {
        await open(page)
        const row = page.locator('[data-session-row-id="density-leader"]')
        const blocked = row.getByTestId('session-blocked-chip')
        await expect(blocked).toBeVisible()
        const title = await blocked.getAttribute('title')
        expect(title ?? '').toMatch(/Blocked since/i)
        await row.hover()
        await expect(row.getByRole('button', { name: /archive/i })).toBeVisible()
        expect(await blocked.getAttribute('title')).toBe(title)
    })

    test('schedule-only row: firing time paints inside the list viewport', async ({ page }) => {
        await open(page)
        const row = page.locator('[data-session-row-id="density-schedule-only"]')
        await expect(row).toBeVisible()
        const clock = row.locator('[data-hover-tooltip-anchor]').last()
        await clock.hover()
        const scheduleTip = row.locator('[role="tooltip"]').filter({ hasText: /Fires /i })
        await expect(scheduleTip).toBeVisible()
        await expect(scheduleTip.getByText(/Scheduled message pending/i)).toHaveCount(0)
        const cls = await scheduleTip.getAttribute('class')
        expect(cls ?? '').toContain('right-0')
        expect(await tooltipTextPaintsInsideClip(scheduleTip)).toBe(true)
        await row.locator('.session-row-control').focus()
        await expect(scheduleTip.getByText(/Fires /)).toBeVisible()
        expect(await tooltipTextPaintsInsideClip(scheduleTip)).toBe(true)
    })

    test('Russian compact ages are day-first with a dot separator', async ({ page }) => {
        await open(page, 'ru')
        await page.getByRole('button', { name: /Участников/i }).click()
        const age = page.locator('[data-session-row-id="density-stopped-member"] [data-testid="session-row-age"]')
        await expect(age).toBeVisible()
        // Stopped 10 days ago: compact stamp, not MM/DD. Russian Intl uses DD.MM.
        await expect(age).toHaveText(/\d{2}\.\d{2}/)
        await expect(age).not.toHaveText(/\d{2}\/\d{2}/)
    })

    test('keyboard focus: member PR chip keeps full detail in title when panel may clip the bubble', async ({ page }) => {
        // Accepted trade (#2891 contract): member-panel overflow can clip the
        // focused chip tooltip; the native title still carries the full string.
        await open(page)
        await page.getByRole('button', { name: /2 members|members/i }).click()
        const chip = page.locator('[data-session-row-id="density-stopped-member"]').getByTestId('session-pr-chip')
        await chip.focus()
        const title = await chip.getAttribute('title')
        expect(title ?? '').toMatch(/#123456/)
    })

    test('a running read session still shows its age', async ({ page }) => {
        await open(page)
        const row = page.locator('[data-session-row-id="density-thinking-read"]')
        await expect(row.getByTestId('session-activity')).toBeVisible()
        await expect(row.getByTestId('session-row-age')).toBeVisible()
    })

    test('a row with nothing on the metadata line has no blank line, at rest or on hover', async ({ page }) => {
        await open(page)
        const plain = page.locator('[data-session-row-id="density-thinking-read"]')
        const withClock = page.locator('[data-session-row-id="density-schedule-only"]')
        const plainBox = await plain.boundingBox()
        const withClockBox = await withClock.boundingBox()
        expect(plainBox).not.toBeNull()
        expect(withClockBox).not.toBeNull()
        // The metadata line is at least 1.25rem; without it the 1.5rem agent
        // icon sets the row height, so the difference is a bit under that.
        expect(withClockBox!.height - plainBox!.height).toBeGreaterThan(12)

        await plain.hover()
        const archive = plain.locator('.session-row-quick-action').first()
        await expect(archive).toBeVisible()
        const hoveredBox = await plain.boundingBox()
        const archiveBox = await archive.boundingBox()
        expect(hoveredBox!.height).toBeCloseTo(plainBox!.height, 0)
        expect(archiveBox!.y + archiveBox!.height).toBeLessThanOrEqual(hoveredBox!.y + hoveredBox!.height)
    })

    test('Archive and PR chip hit boxes do not overlap on hover', async ({ page }) => {
        await open(page)
        const row = page.locator('[data-session-row-id="density-leader"]')
        await row.hover()
        const archive = row.getByRole('button', { name: /archive/i })
        const chip = row.getByTestId('session-pr-chip')
        await expect(archive).toBeVisible()
        await expect(chip).toBeVisible()
        const archiveBox = await archive.boundingBox()
        const chipBox = await chip.boundingBox()
        expect(archiveBox && chipBox).toBeTruthy()
        expect(boxesOverlap(archiveBox!, chipBox!)).toBe(false)
        const title = row.getByTestId('session-row-title')
        const titleBox = await title.boundingBox()
        expect(titleBox).toBeTruthy()
        // Single action-width reserve (trailing): title must stay readable.
        expect(titleBox!.width).toBeGreaterThan(48)
    })

    test('fresh import ages stay compact and leave title space at 130% font', async ({ page }) => {
        await open(page)
        await page.evaluate(() => { document.documentElement.style.fontSize = '130%' })
        const row = page.locator('[data-session-row-id="density-fresh-import"]')
        const age = row.getByTestId('session-row-age')
        const title = row.getByTestId('session-row-title')
        await expect(age).toHaveText(/^import /i)
        const titleBox = await title.boundingBox()
        const ageBox = await age.boundingBox()
        expect(titleBox && ageBox).toBeTruthy()
        expect(titleBox!.width).toBeGreaterThan(40)
        expect(titleBox!.x + titleBox!.width).toBeLessThanOrEqual(ageBox!.x + 1)
    })

    test('absolute stop dates leave title space with indicators at 130% font', async ({ page }) => {
        await open(page)
        await page.evaluate(() => { document.documentElement.style.fontSize = '130%' })
        await page.getByRole('button', { name: /2 members|members/i }).click()
        const row = page.locator('[data-session-row-id="density-stopped-member"]')
        const age = row.getByTestId('session-row-age')
        const title = row.getByTestId('session-row-title')
        await expect(age).toHaveText(/^stop /)
        const titleBox = await title.boundingBox()
        expect(titleBox).toBeTruthy()
        expect(titleBox!.width).toBeGreaterThan(32)
        // Tooltip keeps the full absolute stamp when the short label truncates.
        expect(await age.getAttribute('title')).toMatch(/Stopped/i)
    })

    test('PR chip tooltips are not clipped by the refs wrapper', async ({ page }) => {
        await open(page)
        const row = page.locator('[data-session-row-id="density-leader"]')
        const chip = row.getByTestId('session-pr-chip')
        const summary = row.getByTestId('session-group-summary')
        // Chip uses hoverGroup=help (not row focus). Hover the chip; scope tip to refs
        // so Extended-status attention bubbles do not steal the first match.
        await chip.hover()
        const tip = row.locator('.session-row-refs [role="tooltip"]')
        await expect(tip).toBeVisible({ timeout: 3000 })
        const tipBox = await tip.boundingBox()
        const summaryBox = await summary.boundingBox()
        expect(tipBox && summaryBox).toBeTruthy()
        // Bubble is pointer-events:none, so hit-test via a temporary enable.
        const hit = await tip.evaluate((el, point) => {
            const prev = (el as HTMLElement).style.pointerEvents
            ;(el as HTMLElement).style.pointerEvents = 'auto'
            const top = document.elementFromPoint(point.x, point.y)
            ;(el as HTMLElement).style.pointerEvents = prev
            return Boolean(top?.closest('[role="tooltip"]'))
        }, { x: tipBox!.x + tipBox!.width / 2, y: tipBox!.y + tipBox!.height / 2 })
        expect(hit).toBe(true)
        const layers = await row.evaluate((rowEl) => {
            const tipEl = rowEl.querySelector('.session-row-refs [role="tooltip"]')
            const refs = tipEl?.closest('.session-row-refs')
            const summaryEl = rowEl.querySelector('[data-testid="session-group-summary"]')
            return {
                refsZ: Number(refs ? getComputedStyle(refs).zIndex : NaN),
                summaryZ: Number(summaryEl ? getComputedStyle(summaryEl).zIndex : NaN),
            }
        })
        expect(layers.refsZ).toBeGreaterThan(layers.summaryZ)
    })

    test('PR chip does not cover the group fold control', async ({ page }) => {
        await open(page)
        const row = page.locator('[data-session-row-id="density-leader"]')
        const chip = row.getByTestId('session-pr-chip')
        const summary = row.getByTestId('session-group-summary')
        await expect(chip).toBeVisible()
        await expect(summary).toBeVisible()
        const chipBox = await chip.boundingBox()
        const summaryBox = await summary.boundingBox()
        expect(chipBox && summaryBox).toBeTruthy()
        expect(boxesOverlap(chipBox!, summaryBox!)).toBe(false)
        await summary.getByRole('button').click()
        await expect(page.getByTestId('session-group-members')).toBeVisible()
    })
})
