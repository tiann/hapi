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

    it('has no interactive hover target — an explanatory tooltip kept reintroducing scrollbar hit-area bugs', () => {
        // A separate hover-only element explaining the mark was tried and
        // reverted after five straight rounds of real findings (scrollbar
        // click-through, overlay scrollbars, a hardcoded-position bug,
        // font-scale sizing, wheel-scroll propagation) on that one small
        // element. The mark stays non-interactive and unexplained by design;
        // re-adding hover help should be a deliberate choice, not a silent
        // regression this guard misses.
        expect(read('components/SessionList.tsx')).not.toContain('session-list-open-tick-hint')
        expect(read('index.css')).not.toContain('session-list-open-tick-hint')
    })
})
