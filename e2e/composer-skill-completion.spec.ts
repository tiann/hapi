import { expect, test } from '@playwright/test'

test.describe('New Session model dropdown on touch screens', () => {
    test.use({ hasTouch: true, viewport: { width: 390, height: 420 } })

    test('can scroll past search and tap a filtered result with 40px available', async ({ page }) => {
        await page.goto('/e2e-fixtures/composer-skill-completion-fixture.html?new-session')
        const trigger = page.getByRole('combobox')
        await trigger.tap()
        const menu = page.getByRole('dialog')
        const input = menu.getByRole('searchbox')
        const header = input.locator('..')
        await expect(header).toHaveCSS('position', 'sticky')
        await input.fill('sample-2')
        // Simulate the available height Radix reports after the software keyboard opens.
        await page.addStyleTag({ content: '[role="dialog"] { --radix-popover-content-available-height: 40px !important }' })
        await expect.poll(() => menu.evaluate(el => el.offsetHeight)).toBe(40)
        await expect(header).toHaveCSS('position', 'static')
        await menu.evaluate(el => { el.scrollTop = el.scrollHeight })
        await menu.getByRole('button', { name: 'Sample 23', exact: true }).tap()
        await expect(trigger).toHaveText('Sample 23')
        await expect(menu).toBeHidden()
    })
})

test('Shift+Tab reveals the focused composer model under the sticky search field', async ({ page }) => {
    await page.setViewportSize({ width: 540, height: 720 })
    await page.addInitScript(() => localStorage.setItem('hapi.fue.v1.rich-composer-mentions', '1'))
    await page.route('**/api/sessions/fixture/skills', route => route.fulfill({ json: { success: true, skills: [] } }))
    await page.goto('/e2e-fixtures/composer-skill-completion-fixture.html?models')
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    const search = page.getByRole('searchbox')
    await search.fill('sample')
    const previous = page.getByRole('button', { name: 'Sample 8', exact: true })
    await page.getByRole('button', { name: 'Sample 9', exact: true }).focus()
    // Leave the preceding row inside the scrollport but covered by the sticky header.
    await previous.evaluate(row => {
        const scroller = row.closest('.overflow-y-auto')!
        const header = scroller.querySelector('input[type="search"]')!.parentElement!
        scroller.scrollTop += row.getBoundingClientRect().bottom - header.getBoundingClientRect().bottom
    })
    const gap = () => previous.evaluate(row => {
        const header = row.closest('.overflow-y-auto')!.querySelector('input[type="search"]')!.parentElement!
        return row.getBoundingClientRect().top - header.getBoundingClientRect().bottom
    })
    expect(await gap()).toBeLessThan(0)
    await page.keyboard.press('Shift+Tab')
    await expect(previous).toBeFocused()
    await expect.poll(gap).toBeGreaterThanOrEqual(0)
    await expect(previous).toBeInViewport({ ratio: 1 })
    await page.keyboard.press('Enter')
    await expect(search).toBeHidden()
})

for (const rich of [true, false]) {
    test(`completes two skills without overwriting draft prose (${rich ? 'rich' : 'textarea'})`, async ({ page }) => {
        await page.addInitScript(enabled => localStorage.setItem('hapi.composer.richMentions', enabled ? '1' : '0'), rich)
        await page.route('**/api/sessions/fixture/skills', route => route.fulfill({
            json: { success: true, skills: [
                'review', 'list', 'review.docs', 'review.next', 'review.nextjs', 'review.text', 'review—docs', 'review—docs—v2', 'review—docs.next',
                'review(quick)', 'review<quick>', 'review，继续修复', 'release candidate',
            ].map(name => ({ name })) },
        }))
        await page.goto('/e2e-fixtures/composer-skill-completion-fixture.html')

        const input = page.getByRole('textbox')
        const menu = page.locator('[data-suggestion-index]')
        const skill = (name: string) => page.getByRole('button', { name: `$${name}`, exact: true })
        const readDraft = () => input.evaluate(editor => (
            editor instanceof HTMLTextAreaElement ? editor.value : editor.textContent ?? ''
        ).replaceAll('\u00a0', ' '))
        const readCaret = () => input.evaluate(editor => (
            editor instanceof HTMLTextAreaElement ? editor.selectionStart : window.getSelection()?.anchorOffset
        ))
        const placeCaret = async (draft: string, caret: number) => {
            await input.fill(draft)
            await expect.poll(readDraft).toBe(draft)
            await input.evaluate(async (editor, position) => {
                await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
                if (editor instanceof HTMLTextAreaElement) {
                    editor.setSelectionRange(position, position)
                } else {
                    window.getSelection()?.collapse(editor.firstChild, position)
                }
            }, caret)
            await input.dispatchEvent('mouseup')
            await expect.poll(readCaret).toBe(caret)
        }

        await placeCaret('Use $rev then keep this text', 'Use $rev'.length)
        await skill('review').click()
        await expect.poll(readDraft).toBe('Use $review  then keep this text')
        await expect.poll(readCaret).toBe('Use $review '.length)

        await page.keyboard.insertText('it')
        await expect.poll(readDraft).toBe('Use $review it then keep this text')
        await expect.poll(readCaret).toBe('Use $review it'.length)
        await expect(menu).toHaveCount(0)

        await page.keyboard.insertText(' $li')
        await skill('list').click()
        await expect.poll(readDraft).toBe('Use $review it $list  then keep this text')
        await expect(menu).toHaveCount(0)

        await placeCaret('$rev，继续修复', '$rev'.length)
        await expect(skill('review')).toBeVisible()
        await input.press('Tab')
        await expect.poll(readDraft).toBe('$review ，继续修复')
        await expect(menu).toHaveCount(0)

        await input.fill('$rev$li')
        await skill('list').click()
        await expect.poll(readDraft).toBe('$rev$list ')
        await expect.poll(readCaret).toBe('$rev$list '.length)

        await placeCaret('$review—docs，继续修复', '$review'.length)
        await skill('review—docs').click()
        await expect.poll(readDraft).toBe('$review—docs ，继续修复')
        await expect(menu).toHaveCount(0)

        await placeCaret('$review—doc，继续修复', '$review'.length)
        await skill('review—docs').click()
        await expect.poll(readDraft).toBe('$review—docs ，继续修复')

        await input.fill('$review—d')
        await expect(skill('review—docs')).toBeVisible()
        await input.press('Tab')
        await expect.poll(readDraft).toBe('$review—docs ')
        await expect(menu).toHaveCount(0)

        await input.fill('$review—dcos')
        await skill('review—docs').click()
        await expect.poll(readDraft).toBe('$review—docs ')
        await expect.poll(readCaret).toBe('$review—docs '.length)

        await input.fill('$release can')
        await skill('release candidate').click()
        await expect.poll(readDraft).toBe('$release candidate ')
        await expect.poll(readCaret).toBe('$release candidate '.length)
        await expect(menu).toHaveCount(0)

        await placeCaret('Use $review(quick check)', 'Use $review'.length)
        await skill('review(quick)').click()
        await expect.poll(readDraft).toBe('Use $review(quick) (quick check)')
        await expect(menu).toHaveCount(0)

        await placeCaret('Use $review<quick check>', 'Use $review'.length)
        await skill('review<quick>').click()
        await expect.poll(readDraft).toBe('Use $review<quick> <quick check>')
        await expect.poll(readCaret).toBe('Use $review<quick> '.length)
        await expect(menu).toHaveCount(0)

        await placeCaret('Use $review.unrelated prose', 'Use $review.'.length)
        await skill('review.docs').click()
        await expect.poll(readDraft).toBe('Use $review.docs unrelated prose')
        await expect(menu).toHaveCount(0)

        await input.fill('$review—dcos—v2')
        await skill('review—docs—v2').click()
        await expect.poll(readDraft).toBe('$review—docs—v2 ')
        await expect(menu).toHaveCount(0)

        await placeCaret('Use $review.Next step', 'Use $review'.length)
        await skill('review.nextjs').click()
        await expect.poll(readDraft).toBe('Use $review.nextjs .Next step')
        await expect.poll(readCaret).toBe('Use $review.nextjs '.length)

        await placeCaret('Use $review.Next, check the logs', 'Use $review'.length)
        await skill('review.nextjs').click()
        await expect.poll(readDraft).toBe('Use $review.nextjs .Next, check the logs')
        await expect.poll(readCaret).toBe('Use $review.nextjs '.length)

        await placeCaret('Use $review—dcos before deploy', 'Use $review—d'.length)
        await skill('review—docs').click()
        await expect.poll(readDraft).toBe('Use $review—docs  before deploy')
        await expect.poll(readCaret).toBe('Use $review—docs '.length)

        await input.fill('$reveiw—doc')
        await skill('review—docs').click()
        await expect.poll(readDraft).toBe('$review—docs ')

        await input.fill('$review—docs$li')
        await skill('list').click()
        await expect.poll(readDraft).toBe('$review—docs$list ')
        await expect(menu).toHaveCount(0)

        await expect.poll(readCaret).toBe('$review—docs$list '.length)
        await placeCaret('Use $review—docs—v2 before deploy', 'Use $review'.length)
        await skill('review—docs').click()
        await expect.poll(readDraft).toBe('Use $review—docs  before deploy')
        await expect.poll(readCaret).toBe('Use $review—docs '.length)

        await placeCaret('Use $review，继续。', 'Use $review'.length)
        await skill('review，继续修复').click()
        await expect.poll(readDraft).toBe('Use $review，继续修复 ，继续。')
        await expect.poll(readCaret).toBe('Use $review，继续修复 '.length)

        await placeCaret('Use $review(quick) before deploy', 'Use $review'.length)
        await skill('review').click()
        await expect.poll(readDraft).toBe('Use $review (quick) before deploy')
        await expect.poll(readCaret).toBe('Use $review '.length)

        await placeCaret('Use $review—d0cs before deploy', 'Use $review—d'.length)
        await skill('review—docs').click()
        await expect.poll(readDraft).toBe('Use $review—docs  before deploy')
        await expect.poll(readCaret).toBe('Use $review—docs '.length)

        await placeCaret('Use $review—doocs before deploy', 'Use $review—do'.length)
        await skill('review—docs').click()
        await expect.poll(readDraft).toBe('Use $review—docs  before deploy')
        await expect.poll(readCaret).toBe('Use $review—docs '.length)

        await placeCaret('Use $review.Next step', 'Use $rev'.length)
        await skill('review').click()
        await expect.poll(readDraft).toBe('Use $review .Next step')
        await expect.poll(readCaret).toBe('Use $review '.length)

        await placeCaret('Use $review—docs.Next step', 'Use $review'.length)
        await skill('review—docs').click()
        await expect.poll(readDraft).toBe('Use $review—docs .Next step')
        await expect.poll(readCaret).toBe('Use $review—docs '.length)
        await expect(menu).toHaveCount(0)

        await placeCaret('Use $review.Next step', 'Use $review.'.length)
        await skill('review.docs').click()
        await expect.poll(readDraft).toBe('Use $review.docs Next step')
        await expect.poll(readCaret).toBe('Use $review.docs '.length)

        await placeCaret('Use $review.Next step', 'Use $review.'.length)
        await skill('review.nextjs').click()
        await expect.poll(readDraft).toBe('Use $review.nextjs Next step')
        await expect(menu).toHaveCount(0)

        for (const names of [['review', 'review.text'], ['review.text']]) {
            await page.route('**/api/sessions/fixture/skills', route => route.fulfill({
                json: { success: true, skills: names.map(name => ({ name })) },
            }))
            await page.reload()
            await input.fill('$')
            await expect(skill('review.text')).toBeVisible()
            await placeCaret('Use $review.Nex step', 'Use $review.Nex'.length)
            await page.keyboard.insertText('t')
            await expect.poll(readDraft).toBe('Use $review.Next step')
            await input.press('Tab')
            await expect.poll(readDraft).toBe('Use $review.Next step')
            await expect(menu).toHaveCount(0)
        }
    })
}
