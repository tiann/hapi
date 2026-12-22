import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * The open-session mark on the session-list scroll rail is two halves in two
 * files: a `<span class="session-list-open-tick">` rendered by SessionList.tsx,
 * and the rule in index.css that gives it size, colour and position. Either
 * half alone is useless, and losing the CSS half is silent: jsdom never loads
 * index.css, so SessionList.open-tick.test.tsx — which mounts the component
 * and asserts the span is in the DOM — would stay green with an unstyled,
 * invisible element. This file reads the stylesheet as text instead, so a
 * dropped or gutted rule fails here even though no component test can see it.
 */

const TICK_CLASS = 'session-list-open-tick'
const HINT_CLASS = 'session-list-open-tick-hint'
const WEB_SRC = resolve(__dirname, '..')

function read(relativePath: string): string {
    return readFileSync(resolve(WEB_SRC, relativePath), 'utf8')
}

describe('session-list open-tick: markup and stylesheet must not drift apart', () => {
    it('renders the tick span in SessionList.tsx', () => {
        expect(read('components/SessionList.tsx')).toContain(`className="${TICK_CLASS}"`)
    })

    it('styles the tick in index.css', () => {
        const css = read('index.css')
        expect(css).toContain(`.${TICK_CLASS}`)
        // Not merely a mention: the rule must actually place and size the mark,
        // or the span stays invisible while this guard reads as green.
        const rule = css.slice(css.indexOf(`.${TICK_CLASS}`))
        const body = rule.slice(0, rule.indexOf('}'))
        expect(body).toMatch(/position:\s*absolute/)
        expect(body).toMatch(/width:\s*\d/)
        expect(body).toMatch(/height:\s*\d/)
        expect(body).toMatch(/background:/)
    })

    it('never intercepts clicks or drags meant for the native scrollbar beneath it', () => {
        const css = read('index.css')
        const rule = css.slice(css.indexOf(`.${TICK_CLASS}`))
        const body = rule.slice(0, rule.indexOf('}'))
        expect(body).toMatch(/pointer-events:\s*none/)
    })

    it('renders and styles a separate hover target that explains the mark', () => {
        const tsx = read('components/SessionList.tsx')
        expect(tsx).toContain(`className="${HINT_CLASS}"`)
        expect(tsx).toContain("t('sessions.openTick.tooltip')")
        expect(read('lib/locales/en.ts')).toContain('sessions.openTick.tooltip')

        const css = read('index.css')
        const baseRule = css.slice(css.indexOf(`.${HINT_CLASS} {`))
        const baseBody = baseRule.slice(0, baseRule.indexOf('}'))
        // Default is non-interactive — an overlay scrollbar reserves no real
        // gutter for it to safely sit on, so it must not block clicks there
        // until the component confirms real gutter space exists.
        expect(baseBody).toMatch(/pointer-events:\s*none/)
        // `left` must come from the component's own measurement, not a fixed
        // guess here — a hardcoded value either leaves the hint unreachable
        // on a narrower classic scrollbar or inside a wider one's track.
        expect(baseBody).not.toMatch(/left:/)
    })

    it('only makes the hover hint interactive for a hover-capable pointer, and only once the component confirms real gutter space', () => {
        const tsx = read('components/SessionList.tsx')
        // The component must gate interactivity on a real measurement, not
        // just render it interactive unconditionally.
        expect(tsx).toContain('data-gutter-reserved')

        const css = read('index.css')
        const gatedSelector = `.${HINT_CLASS}[data-gutter-reserved]`
        const gatedIndex = css.indexOf(gatedSelector)
        expect(gatedIndex).toBeGreaterThan(-1)
        const rule = css.slice(gatedIndex)
        const body = rule.slice(0, rule.indexOf('}'))
        expect(body).toMatch(/pointer-events:\s*auto/)
        // Must be wrapped in a hover-capable-pointer media query, not applied
        // unconditionally — touch devices never get this as a click target.
        const mediaQueryStart = css.lastIndexOf('@media', gatedIndex)
        expect(mediaQueryStart).toBeGreaterThan(-1)
        expect(css.slice(mediaQueryStart, gatedIndex)).toMatch(/hover:\s*hover/)
    })
})
