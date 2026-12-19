import { expect, test } from '@playwright/test'

test('machine refreshes bypass the previous service worker cache on network failure', async ({ page }) => {
    await page.goto('/e2e-fixtures/session-list-filter-fixture.html')
    await page.evaluate(async () => {
        const cache = await caches.open('api-machines')
        await cache.put('/api/machines', Response.json({ machines: [{ id: 'offline' }] }))
        await navigator.serviceWorker.register('/e2e-fixtures/previous-machine-cache.js')
        await navigator.serviceWorker.ready
    })
    await page.waitForFunction(() => !!navigator.serviceWorker.controller)
    const cached = await page.evaluate(async () => (await fetch('/api/machines')).json())
    expect(cached.machines).toEqual([{ id: 'offline' }])
    await expect(page.evaluate(async path => {
        const { ApiClient } = await import(path)
        return new ApiClient('test').getMachines()
    }, '/src/api/client.ts')).rejects.toThrow('Failed to fetch')
})
