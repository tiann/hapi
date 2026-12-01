import { describe, expect, it, vi } from 'vitest'
import { attachLongPaste, isLongMessage } from './longMessage'

describe('isLongMessage', () => {
    it('triggers above 4,000 characters or 40 lines', () => {
        expect(isLongMessage('a'.repeat(4000))).toBe(false)
        expect(isLongMessage('a'.repeat(4001))).toBe(true)
        expect(isLongMessage(Array(40).fill('x').join('\n'))).toBe(false)
        expect(isLongMessage(Array(41).fill('x').join('\n'))).toBe(true)
    })
})

describe('attachLongPaste', () => {
    const paste = 'x\n'.repeat(41)
    function fakeComposer(text: string, upload: 'ready' | 'incomplete' | 'throw', editWhileUploading?: string) {
        const state = { text, attachments: [] as { id: string; status: { type: string }; file: File }[] }
        return {
            state,
            getState: () => state,
            setText: (next: string) => { state.text = next },
            addAttachment: async (file: File) => {
                if (upload === 'throw') throw new Error('not accepted')
                state.attachments.push({ id: 'a1', file, status: { type: upload === 'ready' ? 'requires-action' : 'incomplete' } })
                if (editWhileUploading !== undefined) state.text = editWhileUploading
            },
            attachment: ({ id }: { id: string }) => ({
                remove: async () => { state.attachments = state.attachments.filter((a) => a.id !== id) },
            }),
        }
    }

    it('keeps the paste out of the draft once the attachment is ready', async () => {
        const composer = fakeComposer(`hi ${paste}`, 'ready')
        await attachLongPaste(composer, paste)
        expect(composer.state.text).toBe('hi ')
        expect(composer.state.attachments).toHaveLength(1)
    })

    it('restores the paste in place when the upload fails', async () => {
        const composer = fakeComposer(`hi ${paste}bye`, 'incomplete')
        await attachLongPaste(composer, paste)
        expect(composer.state.text).toBe(`hi ${paste}bye`)
        expect(composer.state.attachments).toHaveLength(0)
    })

    it('appends the paste without clobbering edits made during the upload', async () => {
        const composer = fakeComposer(`hi ${paste}`, 'incomplete', 'hi there')
        await attachLongPaste(composer, paste)
        expect(composer.state.text).toBe(`hi there\n${paste}`)
    })

    it('restores the paste when the attachment is rejected outright', async () => {
        const composer = fakeComposer(paste, 'throw')
        vi.spyOn(console, 'error').mockImplementation(() => {})
        await attachLongPaste(composer, paste)
        expect(composer.state.text).toBe(paste)
    })
})
