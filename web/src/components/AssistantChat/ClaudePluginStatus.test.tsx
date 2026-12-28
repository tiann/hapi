import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { ClaudePluginStatus } from './ClaudePluginStatus'

afterEach(() => {
    cleanup()
    localStorage.clear()
})

const links = () => screen.queryAllByRole('link').map((link) => [link.textContent, link.getAttribute('href')])

describe('ClaudePluginStatus', () => {
    it('renders nothing without a status', () => {
        const { container } = render(<><ClaudePluginStatus status={null} /><ClaudePluginStatus status={{}} /></>)
        expect(container).toBeEmptyDOMElement()
    })

    it('shows a line per plugin with labelled and bare addresses as links', () => {
        render(<ClaudePluginStatus status={{
            links: '✓ [app!7](https://example.com/app/7) · [wiki](https://example.com/a_(b)) ⚠',
            preview: 'ready (see https://example.com/x?a=1). 见 http://localhost:3000。'
        }} />)
        expect(Array.from(screen.getByTestId('claude-plugin-status').children, (line) => line.textContent)).toEqual([
            'links: ✓ app!7 · wiki ⚠',
            'preview: ready (see https://example.com/x?a=1). 见 http://localhost:3000。'
        ])
        expect(links()).toEqual([
            ['app!7', 'https://example.com/app/7'],
            ['wiki', 'https://example.com/a_(b)'],
            ['https://example.com/x?a=1', 'https://example.com/x?a=1'],
            ['http://localhost:3000', 'http://localhost:3000']
        ])
    })

    it.each([
        ['(see https://example.com/a_(b))', 'https://example.com/a_(b)'],
        ['[https://example.com/x].', 'https://example.com/x'],
        ['http://[::1]', 'http://[::1]'],
        ['[http://[::1]:3000/]', 'http://[::1]:3000/']
    ])('ends the bare address in "%s" before brackets that open outside it', (text, href) => {
        render(<ClaudePluginStatus status={{ p: text }} />)
        expect(screen.getByTestId('claude-plugin-status').textContent).toBe(`p: ${text}`)
        expect(links()).toEqual([[href, href]])
    })

    it('leaves other schemes and Markdown as text', () => {
        const text = '3. **step** [x](javascript:alert(1)) [y](/sessions/1) `a` <b>'
        render(<ClaudePluginStatus status={{ p: text }} />)
        expect(screen.getByTestId('claude-plugin-status').textContent).toBe(`p: ${text}`)
        expect(links()).toEqual([])
    })

    it('follows the setting for opening links in a new tab', () => {
        localStorage.setItem('hapi-open-external-links-in-new-tab', 'true')
        render(<ClaudePluginStatus status={{ p: 'https://example.com' }} />)
        expect(screen.getByRole('link')).toHaveAttribute('target', '_blank')
        expect(screen.getByRole('link')).toHaveAttribute('rel', 'noopener noreferrer')
    })
})
