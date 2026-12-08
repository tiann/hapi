import { describe, expect, it, vi } from 'vitest'
import { createGeneratedMediaPool, GENERATED_MEDIA_MAX_CONCURRENCY } from './generatedMediaPool'

function deferred<T>() {
    let resolve!: (value: T | PromiseLike<T>) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<T>((res, rej) => {
        resolve = res
        reject = rej
    })
    return { promise, resolve, reject }
}

describe('generatedMediaPool', () => {
    it('caps concurrent in-flight tasks at the configured limit and drains FIFO', async () => {
        expect(GENERATED_MEDIA_MAX_CONCURRENCY).toBeGreaterThanOrEqual(3)
        expect(GENERATED_MEDIA_MAX_CONCURRENCY).toBeLessThanOrEqual(4)

        const pool = createGeneratedMediaPool(3)
        const started: number[] = []
        const gates = Array.from({ length: 5 }, () => deferred<number>())

        const promises = gates.map((gate, index) =>
            pool.run(async () => {
                started.push(index)
                return await gate.promise
            })
        )

        // Allow microtasks for initial starts
        await Promise.resolve()
        expect(started).toEqual([0, 1, 2])
        expect(pool.stats()).toEqual({ inFlight: 3, queued: 2 })

        gates[1].resolve(10)
        expect(await promises[1]).toBe(10)
        await Promise.resolve()
        expect(started).toEqual([0, 1, 2, 3])
        expect(pool.stats()).toEqual({ inFlight: 3, queued: 1 })

        gates[0].resolve(20)
        gates[2].resolve(30)
        gates[3].resolve(40)
        gates[4].resolve(50)

        expect(await Promise.all(promises)).toEqual([20, 10, 30, 40, 50])
        expect(started).toEqual([0, 1, 2, 3, 4])
        expect(pool.stats()).toEqual({ inFlight: 0, queued: 0 })
    })

    it('cancels queued tasks immediately when their signal aborts without running them', async () => {
        const pool = createGeneratedMediaPool(2)
        const gate0 = deferred<string>()
        const gate1 = deferred<string>()
        const queuedTask = vi.fn(async () => 'should-not-run')
        const survivorTask = vi.fn(async () => 'survivor')

        const p0 = pool.run(() => gate0.promise)
        const p1 = pool.run(() => gate1.promise)

        const queuedController = new AbortController()
        const pQueued = pool.run(queuedTask, queuedController.signal)
        const pSurvivor = pool.run(survivorTask)

        await Promise.resolve()
        expect(pool.stats()).toEqual({ inFlight: 2, queued: 2 })

        queuedController.abort(new DOMException('left viewport', 'AbortError'))
        await expect(pQueued).rejects.toMatchObject({ name: 'AbortError' })
        expect(queuedTask).not.toHaveBeenCalled()
        expect(pool.stats()).toEqual({ inFlight: 2, queued: 1 })

        gate0.resolve('a')
        gate1.resolve('b')
        expect(await p0).toBe('a')
        expect(await p1).toBe('b')
        expect(await pSurvivor).toBe('survivor')
        expect(queuedTask).not.toHaveBeenCalled()
        expect(pool.stats()).toEqual({ inFlight: 0, queued: 0 })
    })

    it('rejects immediately without queuing when signal is already aborted', async () => {
        const pool = createGeneratedMediaPool(2)
        const controller = new AbortController()
        controller.abort(new DOMException('already aborted', 'AbortError'))
        const task = vi.fn(async () => 'nope')

        await expect(pool.run(task, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
        expect(task).not.toHaveBeenCalled()
        expect(pool.stats()).toEqual({ inFlight: 0, queued: 0 })
    })

    it('aborts an in-flight task via its forwarded signal and releases the slot for queued work', async () => {
        const pool = createGeneratedMediaPool(1)
        const inFlightController = new AbortController()

        const p1 = pool.run((signal) => new Promise<string>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        }), inFlightController.signal)

        const p2 = pool.run(async () => 'next-up')

        await Promise.resolve()
        expect(pool.stats()).toEqual({ inFlight: 1, queued: 1 })

        inFlightController.abort(new DOMException('unmounted', 'AbortError'))
        await expect(p1).rejects.toMatchObject({ name: 'AbortError' })
        expect(await p2).toBe('next-up')
        expect(pool.stats()).toEqual({ inFlight: 0, queued: 0 })
    })

    it('releases the slot and drains even when a task throws or rejects', async () => {
        const pool = createGeneratedMediaPool(1)

        const p1 = pool.run(async () => {
            throw new Error('boom')
        })
        const p2 = pool.run(async () => 'recovered')

        await expect(p1).rejects.toThrow('boom')
        expect(await p2).toBe('recovered')
        expect(pool.stats()).toEqual({ inFlight: 0, queued: 0 })
    })
})
