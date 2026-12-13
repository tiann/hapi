import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_STREAM_HIGH_WATER_MARK, DEFAULT_STREAM_LOW_WATER_MARK, Stream } from './stream'

describe('Stream', () => {
    it('keeps the first error sticky even if done is called later', async () => {
        const stream = new Stream<string>()
        const error = new Error('prompt failed')

        stream.error(error)
        stream.done()

        await expect(stream.next()).rejects.toThrow('prompt failed')
    })

    it('ignores enqueue after terminal error', async () => {
        const stream = new Stream<string>()
        const error = new Error('prompt failed')

        stream.error(error)
        stream.enqueue('late-message')

        await expect(stream.next()).rejects.toThrow('prompt failed')
    })

    it('rejects a pending consumer when error arrives asynchronously', async () => {
        const stream = new Stream<string>()
        const pending = stream.next()

        stream.error(new Error('prompt failed'))

        await expect(pending).rejects.toThrow('prompt failed')
    })

    it('dequeues FIFO via head cursor and triggers pause at 512 / resume at 128 watermarks', async () => {
        expect(DEFAULT_STREAM_HIGH_WATER_MARK).toBe(512)
        expect(DEFAULT_STREAM_LOW_WATER_MARK).toBe(128)

        const onPause = vi.fn()
        const onResume = vi.fn()
        const stream = new Stream<number>({ onPause, onResume })

        for (let i = 0; i < 511; i += 1) {
            stream.enqueue(i)
        }
        expect(onPause).not.toHaveBeenCalled()
        expect(stream.isPaused).toBe(false)

        // 512th queued item crosses high watermark -> pause once
        stream.enqueue(511)
        stream.enqueue(512)
        expect(onPause).toHaveBeenCalledTimes(1)
        expect(stream.isPaused).toBe(true)
        expect(stream.queuedCount).toBe(513)

        // Drain down to 129 remaining -> still paused
        for (let i = 0; i < 513 - 129; i += 1) {
            const item = await stream.next()
            expect(item).toEqual({ done: false, value: i })
        }
        expect(stream.queuedCount).toBe(129)
        expect(onResume).not.toHaveBeenCalled()

        // One more read brings queue down to 128 -> resume!
        const boundary = await stream.next()
        expect(boundary).toEqual({ done: false, value: 513 - 129 })
        expect(stream.queuedCount).toBe(128)
        expect(onResume).toHaveBeenCalledTimes(1)
        expect(stream.isPaused).toBe(false)

        // Drain the rest and confirm strict FIFO ordering through compaction
        for (let i = 513 - 128; i < 513; i += 1) {
            const item = await stream.next()
            expect(item).toEqual({ done: false, value: i })
        }
        expect(stream.queuedCount).toBe(0)
    })

    it('invokes onResume when a paused stream terminates with error or return', async () => {
        const onPause = vi.fn()
        const onResume = vi.fn()
        const s1 = new Stream<number>({ onPause, onResume, highWaterMark: 2, lowWaterMark: 1 })
        s1.enqueue(1)
        s1.enqueue(2)
        expect(onPause).toHaveBeenCalledTimes(1)
        s1.error(new Error('boom'))
        expect(onResume).toHaveBeenCalledTimes(1)

        const onPause2 = vi.fn()
        const onResume2 = vi.fn()
        const s2 = new Stream<number>({ onPause: onPause2, onResume: onResume2, highWaterMark: 2, lowWaterMark: 1 })
        s2.enqueue(1)
        s2.enqueue(2)
        expect(onPause2).toHaveBeenCalledTimes(1)
        await s2.return()
        expect(onResume2).toHaveBeenCalledTimes(1)
    })
})
