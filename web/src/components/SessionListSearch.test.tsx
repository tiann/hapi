import { fireEvent, render, screen, within } from '@testing-library/react'
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterContextProvider } from '@tanstack/react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { SessionListSearch } from './SessionList'

// Hosted under a subpath, so a link that ignores the base path shows up.
const rootRoute = createRootRoute()
const router = createRouter({
    routeTree: rootRoute.addChildren([
        createRoute({ getParentRoute: () => rootRoute, path: '/settings/general' })
    ]),
    history: createMemoryHistory({ initialEntries: ['/hapi/'] }),
    basepath: '/hapi'
})

function renderSearch(overrides: Partial<Parameters<typeof SessionListSearch>[0]> = {}) {
    return render(
        <RouterContextProvider router={router as never}>
            <I18nProvider>
                <SessionListSearch
                    value=""
                    onChange={vi.fn()}
                    expanded={true}
                    onExpandedChange={vi.fn()}
                    searchMode="metadata"
                    onSearchModeChange={vi.fn()}
                    {...overrides}
                />
            </I18nProvider>
        </RouterContextProvider>
    )
}

describe('SessionListSearch content scope', () => {
    it('flips to content scope in one tap without changing the default scope', () => {
        const onSearchModeChange = vi.fn()
        renderSearch({ onSearchModeChange })

        expect(screen.getByRole('searchbox').getAttribute('placeholder')).toContain('title/path')
        const scopeButton = screen.getByTestId('session-list-search-scope')
        expect(scopeButton).toHaveAttribute('data-search-scope', 'metadata')
        fireEvent.click(scopeButton)
        expect(onSearchModeChange).toHaveBeenCalledWith('content')
    })

    it('cycles from content scope to ai scope and back to metadata', () => {
        const onSearchModeChange = vi.fn()
        const { rerender } = renderSearch({ searchMode: 'content', onSearchModeChange })

        fireEvent.click(screen.getByTestId('session-list-search-scope'))
        expect(onSearchModeChange).toHaveBeenCalledWith('ai')

        rerender(
            <I18nProvider>
                <SessionListSearch
                    value="fix timeout"
                    onChange={vi.fn()}
                    expanded={true}
                    onExpandedChange={vi.fn()}
                    searchMode="ai"
                    onSearchModeChange={onSearchModeChange}
                />
            </I18nProvider>
        )
        fireEvent.click(screen.getByTestId('session-list-search-scope'))
        expect(onSearchModeChange).toHaveBeenLastCalledWith('metadata')
    })

    it('submits AI search on Enter and via the inline submit button', () => {
        const onSubmitAiSearch = vi.fn()
        renderSearch({
            searchMode: 'ai',
            value: 'fix agy timeout',
            onSubmitAiSearch
        })

        fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Enter' })
        expect(onSubmitAiSearch).toHaveBeenCalledTimes(1)

        fireEvent.click(screen.getByTestId('session-list-ai-search-submit'))
        expect(onSubmitAiSearch).toHaveBeenCalledTimes(2)
    })

    it.each([
        ['isComposing', { isComposing: true }],
        ['keyCode 229', { keyCode: 229 }]
    ])('does not submit AI search while an IME is composing (%s)', (_label, init) => {
        const onSubmitAiSearch = vi.fn()
        renderSearch({ searchMode: 'ai', value: '超时', onSubmitAiSearch })

        fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Enter', ...init })
        expect(onSubmitAiSearch).not.toHaveBeenCalled()
    })

    it('names the real scopes instead of Default/Content chrome labels', () => {
        renderSearch()

        const scopeButton = screen.getByTestId('session-list-search-scope')
        // No chrome label text: the glyph plus tooltip carry the mode.
        expect(scopeButton).toHaveTextContent('')
        expect(scopeButton.getAttribute('title')).toBe(
            'Searching session details: title, summary, path, Agent, machine, ID. Switch to Message text'
        )
        expect(scopeButton.getAttribute('aria-label')).toBe(scopeButton.getAttribute('title'))

        renderSearch({ searchMode: 'content' })
        const contentScope = screen.getAllByTestId('session-list-search-scope')[1]!
        expect(contentScope.getAttribute('title')).toBe(
            'Searching message text inside sessions. Switch to AI search'
        )

        renderSearch({ searchMode: 'ai' })
        const aiScope = screen.getAllByTestId('session-list-search-scope')[2]!
        expect(aiScope.getAttribute('title')).toBe(
            'Single-turn AI search across session details and message index (press Enter). Switch to Session details'
        )
    })

    it('gives the scope toggle the same hit target as the clear endcap', () => {
        renderSearch({ value: 'cache' })

        const scopeButton = screen.getByTestId('session-list-search-scope')
        const clearButton = screen.getByRole('button', { name: 'Clear search' })
        for (const size of ['min-h-[48px]', 'min-w-[48px]']) {
            expect(scopeButton.className).toContain(size)
            expect(clearButton.className).toContain(size)
        }
    })

    it('keeps the content-scope glyph on the collapsed applying chip', () => {
        renderSearch({ expanded: false, value: 'cache', searchMode: 'content' })

        expect(screen.getByText('cache')).toBeInTheDocument()
        const chip = document.querySelector('[data-toolbar-chrome][data-search-scope]')
        expect(chip).toHaveAttribute('data-search-scope', 'content')
    })

    it('leaves the idle collapsed button a plain magnifier with no query applied', () => {
        renderSearch({ expanded: false, value: '', searchMode: 'content' })

        // No scope is in effect yet, and this button is what opens search.
        expect(document.querySelector('[data-toolbar-chrome][data-search-scope]')).toBeNull()
    })

    it('uses the message-content placeholder after selecting content scope', () => {
        renderSearch({ searchMode: 'content' })

        expect(screen.getByRole('searchbox').getAttribute('placeholder')).toBe('Search message content')
    })
})

describe('SessionListSearch content-scope FUE', () => {
    afterEach(() => {
        window.localStorage.removeItem('hapi.fue.v1.session-list-search-scope')
        window.localStorage.removeItem('hapi.fue.v1.session-list-ai-search')
    })

    it('shows a pulsing FUE dot on the scope toggle until acknowledged', () => {
        renderSearch()

        const scopeButton = screen.getByTestId('session-list-search-scope')
        expect(within(scopeButton).getByRole('status', { name: 'New feature available' })).toBeInTheDocument()
    })

    it('flips scope and shows the explainer on first click', () => {
        const onSearchModeChange = vi.fn()
        renderSearch({ onSearchModeChange })

        fireEvent.click(screen.getByTestId('session-list-search-scope'))

        expect(onSearchModeChange).toHaveBeenCalledWith('content')
        expect(screen.getByRole('dialog', { name: 'New: search message text' })).toBeInTheDocument()
    })

    it('dismisses and persists acknowledgement on Got it', () => {
        renderSearch()

        fireEvent.click(screen.getByTestId('session-list-search-scope'))
        fireEvent.click(screen.getByRole('button', { name: 'Got it' }))

        expect(window.localStorage.getItem('hapi.fue.v1.session-list-search-scope')).toBe('1')
        expect(screen.queryByRole('dialog', { name: 'New: search message text' })).not.toBeInTheDocument()
    })

    it('shows the AI session search FUE callout when entering ai mode for the first time', () => {
        window.localStorage.setItem('hapi.fue.v1.session-list-search-scope', '1')
        const onSearchModeChange = vi.fn()
        renderSearch({ searchMode: 'content', onSearchModeChange, canConfigureAiSearch: true })

        fireEvent.click(screen.getByTestId('session-list-search-scope'))

        expect(onSearchModeChange).toHaveBeenCalledWith('ai')
        expect(screen.getByRole('dialog', { name: 'New: AI session search' })).toBeInTheDocument()
        expect(screen.getByRole('link', { name: 'Change model' })).toHaveAttribute('href', '/hapi/settings/general#ai-search')
        fireEvent.click(screen.getByRole('button', { name: 'Got it' }))
        expect(window.localStorage.getItem('hapi.fue.v1.session-list-ai-search')).toBe('1')
    })

    it('offers no model settings in the AI callout to someone who cannot change them', () => {
        window.localStorage.setItem('hapi.fue.v1.session-list-search-scope', '1')
        renderSearch({ searchMode: 'content' })
        fireEvent.click(screen.getByTestId('session-list-search-scope'))

        expect(screen.getByRole('dialog', { name: 'New: AI session search' })).toBeInTheDocument()
        expect(screen.queryByRole('link')).not.toBeInTheDocument()
    })

    it('does not collapse the search bar when focus moves into the portaled callout', () => {
        const onExpandedChange = vi.fn()
        renderSearch({ onExpandedChange })

        fireEvent.click(screen.getByTestId('session-list-search-scope'))
        const gotIt = screen.getByRole('button', { name: 'Got it' })

        // FueCallout portals to document.body, so it's never a DOM descendant
        // of the search container — without the fix this blur would read as
        // focus leaving and collapse the bar out from under the callout.
        fireEvent.blur(screen.getByTestId('session-list-search'), { relatedTarget: gotIt })

        expect(onExpandedChange).not.toHaveBeenCalledWith(false)
    })
})

describe('SessionListSearch match mode (tiann/hapi#3008)', () => {
    it('renders icon-only with no visible label in the default mode', () => {
        renderSearch({ searchMatchMode: 'default', onSearchMatchModeChange: vi.fn() })

        const button = screen.getByTestId('session-list-search-match-mode')
        expect(button).toHaveTextContent('')
        expect(button).toHaveAttribute('title', 'Search scope')
    })

    it('shows the label once exclude is active, satisfying the visibility invariant', () => {
        renderSearch({ searchMatchMode: 'exclude', onSearchMatchModeChange: vi.fn() })

        const button = screen.getByTestId('session-list-search-match-mode')
        expect(button).toHaveTextContent('Exclude')
        expect(button).toHaveAttribute('title', 'Exclude')
    })

    // Characterization, not a regression guard for #3008: this gating
    // (`canChangeSearchMatchMode`) predates the icon-only change and passes
    // identically before and after it. Kept so the gate doesn't silently
    // regress, but it isn't evidence the footprint fix works.
    it('does not render the control at all when the caller has not wired a change handler', () => {
        renderSearch({ searchMatchMode: 'default', onSearchMatchModeChange: undefined })

        expect(screen.queryByTestId('session-list-search-match-mode')).not.toBeInTheDocument()
    })

    it('opens the mode menu and switches to exclude on selection', () => {
        const onSearchMatchModeChange = vi.fn()
        renderSearch({ searchMatchMode: 'default', onSearchMatchModeChange })

        fireEvent.click(screen.getByTestId('session-list-search-match-mode'))
        fireEvent.click(screen.getByRole('button', { name: 'Exclude', pressed: false }))

        expect(onSearchMatchModeChange).toHaveBeenCalledWith('exclude')
    })
})
