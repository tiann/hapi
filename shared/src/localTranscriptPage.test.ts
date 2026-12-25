import { describe, expect, it } from 'bun:test'
import { sliceTranscriptPage, type LocalTranscript } from './localTranscript'

function transcriptWith(sizes: number[]): LocalTranscript {
    return {
        flavor: 'claude',
        id: 'c-1',
        title: 'Claude session',
        file: '/tmp/c-1.jsonl',
        modifiedAt: 1,
        messages: sizes.map((size, index) => ({
            id: `claude:${index}`,
            content: { role: 'user', content: { type: 'text', text: 'x'.repeat(size) } }
        }))
    } as LocalTranscript
}

function drain(transcript: LocalTranscript, maxBytes: number): string[][] {
    const pages: string[][] = []
    let offset: number | null = 0
    while (offset !== null) {
        const page = sliceTranscriptPage(transcript, { offset, maxBytes })
        pages.push(page.messages.map((m) => m.id))
        offset = page.page!.nextOffset
    }
    return pages
}

describe('sliceTranscriptPage', () => {
    it('splits by byte budget and reassembles every message in order', () => {
        const transcript = transcriptWith([100, 100, 100, 100, 100])
        const pages = drain(transcript, 300)
        expect(pages.length).toBeGreaterThan(1)
        expect(pages.flat()).toEqual(transcript.messages.map((m) => m.id))
    })

    it('still advances when one message alone exceeds the budget', () => {
        const pages = drain(transcriptWith([10, 5000, 10]), 200)
        expect(pages.flat()).toEqual(['claude:0', 'claude:1', 'claude:2'])
        expect(pages).toContainEqual(['claude:1'])
    })

    it('returns everything in one page when it fits', () => {
        const page = sliceTranscriptPage(transcriptWith([10, 10]), { offset: 0, maxBytes: 1_000_000 })
        expect(page.messages.length).toBe(2)
        expect(page.page).toEqual({ offset: 0, nextOffset: null, total: 2 })
    })

    it('handles empty transcripts and offsets past the end', () => {
        expect(sliceTranscriptPage(transcriptWith([]), { offset: 0, maxBytes: 10 }).page)
            .toEqual({ offset: 0, nextOffset: null, total: 0 })
        expect(sliceTranscriptPage(transcriptWith([10]), { offset: 9, maxBytes: 10 }).page)
            .toEqual({ offset: 1, nextOffset: null, total: 1 })
    })
})
