import { createMemoryHistory } from '@tanstack/react-router'
import { describe, expect, it } from 'vitest'
import { createAppRouter } from './router'

describe('createAppRouter', () => {
    it('matches notification history pushes inside a subpath while preserving the browser URL', () => {
        const history = createMemoryHistory({
            initialEntries: ['/app/sessions']
        })
        const router = createAppRouter(history, '/app')
        history.push('/app/sessions/session-1')
        const matches = router.matchRoutes(router.parseLocation(history.location))

        expect(matches.some((match) => match.routeId === '/sessions/$sessionId')).toBe(true)
        expect(history.location.pathname).toBe('/app/sessions/session-1')
    })

    it('redirects the index route to /sessions while loading, keeping sign-in params', async () => {
        const history = createMemoryHistory({ initialEntries: ['/?token=abc'] })
        const router = createAppRouter(history, '/')
        await router.load()

        expect(router.state.location.pathname).toBe('/sessions')
        expect(new URLSearchParams(history.location.search).get('token')).toBe('abc')

        // A later URL cleanup that lands back on `/` must redirect again rather
        // than leaving the router parked on an empty index route.
        history.replace('/')
        await router.load()
        expect(router.state.location.pathname).toBe('/sessions')
    })

    it('preserves fragment sign-in params when redirecting the index route to /sessions', async () => {
        const history = createMemoryHistory({
            initialEntries: ['/#hub=https%3A%2F%2Fdemo.hapi.run&token=secret-fragment']
        })
        const router = createAppRouter(history, '/')
        await router.load()

        expect(router.state.location.pathname).toBe('/sessions')
        const fragment = new URLSearchParams(history.location.hash.replace(/^#/, ''))
        expect(fragment.get('hub')).toBe('https://demo.hapi.run')
        expect(fragment.get('token')).toBe('secret-fragment')
    })
})
