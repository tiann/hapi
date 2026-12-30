import { describe, expect, it } from 'vitest'
import { MessageQueue2 } from '@/utils/MessageQueue2'
import { enqueueMuseaiUserMessage, isMuseaiModeCommand } from './museaiUserMessageQueue'
import type { MuseaiMode } from './types'

const mode: MuseaiMode = {}

describe('isMuseaiModeCommand', () => {
    it('matches the two documented forms', () => {
        expect(isMuseaiModeCommand('/mode local_coding')).toBe(true)
        expect(isMuseaiModeCommand('/mode cloud_muse')).toBe(true)
        expect(isMuseaiModeCommand('  /mode cloud_muse  ')).toBe(true)
    })

    it('does not match a bare /mode, an unknown argument, or unrelated text that happens to start with "/mode"', () => {
        expect(isMuseaiModeCommand('/mode')).toBe(false)
        expect(isMuseaiModeCommand('/mode something_else')).toBe(false)
        expect(isMuseaiModeCommand('/moderate the discussion')).toBe(false)
        expect(isMuseaiModeCommand('please /mode cloud_muse later')).toBe(false)
    })
})

describe('enqueueMuseaiUserMessage', () => {
    it('isolates /mode from a following same-mode prompt', async () => {
        const queue = new MessageQueue2<MuseaiMode>(() => 'h')
        enqueueMuseaiUserMessage(queue, '/mode local_coding', mode, 'a')
        enqueueMuseaiUserMessage(queue, 'next task', mode, 'b')

        const first = await queue.waitForMessagesAndGetAsString()
        expect(first?.message).toBe('/mode local_coding')
        expect(first?.isolate).toBe(true)

        const second = await queue.waitForMessagesAndGetAsString()
        expect(second?.message).toBe('next task')
    })

    it('preserves a normal prompt queued before and after a mode switch', async () => {
        const queue = new MessageQueue2<MuseaiMode>(() => 'h')
        enqueueMuseaiUserMessage(queue, 'first work', mode, 'a')
        enqueueMuseaiUserMessage(queue, '/mode cloud_muse', mode, 'b')
        enqueueMuseaiUserMessage(queue, 'after mode switch', mode, 'c')

        const first = await queue.waitForMessagesAndGetAsString()
        expect(first?.message).toBe('first work')
        expect(first?.isolate).toBe(false)

        const second = await queue.waitForMessagesAndGetAsString()
        expect(second?.message).toBe('/mode cloud_muse')
        expect(second?.isolate).toBe(true)

        const third = await queue.waitForMessagesAndGetAsString()
        expect(third?.message).toBe('after mode switch')
    })

    it('does not isolate text that merely starts with "/mode" but is not the exact command', async () => {
        const queue = new MessageQueue2<MuseaiMode>(() => 'h')
        enqueueMuseaiUserMessage(queue, '/moderate the discussion', mode, 'a')
        enqueueMuseaiUserMessage(queue, 'next task', mode, 'b')

        const batch = await queue.waitForMessagesAndGetAsString()
        expect(batch?.message).toBe('/moderate the discussion\nnext task')
        expect(batch?.isolate).toBe(false)
    })
})
