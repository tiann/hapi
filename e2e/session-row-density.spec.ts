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
        // Import lead stays visible so the stamp is not mistaken for last activity.
        await expect(importedAge).toHaveText(/^import /)
        const lead = importedAge.locator('.shrink-0')
        await expect(lead).toHaveText(/^import /)
        const leadOverflow = await measureOverflow(lead)
        expect(leadOverflow.scrollWidth).toBeLessThanOrEqual(leadOverflow.clientWidth + 1)
        const importedTitle = members.locator('[data-session-row-id="density-imported-member"] [data-testid="session-row-title"]')
        const importedTitleBox = await importedTitle.boundingBox()
        expect(importedTitleBox).toBeTruthy()
        expect(importedTitleBox!.width).toBeGreaterThan(40)
        // Age stays on one line (no wrap into the PR chip band).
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
        // Measure the count itself, not .session-row-meta: the meta box includes
        // the right-side ref reserve under the absolute chip by design.
        const todoCount = row.getByText('12/120', { exact: true })
        await expect(todoCount).toBeVisible()
        const chip = row.getByTestId('session-pr-chip')
        await expect(chip).toBeVisible()
        const todoBox = await todoCount.boundingBox()
        const chipBox = await chip.boundingBox()
        expect(todoBox && chipBox).toBeTruthy()
        expect(todoBox!.width).toBeGreaterThan(24)
        expect(boxesOverlap(todoBox!, chipBox!)).toBe(false)
    })

    test('a running read session still shows its age', async ({ page }) => {
        await open(page)
        const row = page.locator('[data-session-row-id="density-thinking-read"]')
        await expect(row.getByTestId('session-activity')).toBeVisible()
        await expect(row.getByTestId('session-row-age')).toBeVisible()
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
        await chip.focus()
        // HoverTooltip stays inside refs; the bubble must paint above the fold label.
        const tip = page.locator('[role="tooltip"]').filter({ hasText: /#123456|PR/i }).first()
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
        const layers = await page.evaluate(() => {
            const tipEl = document.querySelector('[role="tooltip"]')
            const refs = tipEl?.closest('.session-row-refs')
            const summaryEl = document.querySelector('[data-testid="session-group-summary"]')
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
