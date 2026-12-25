import { describe, expect, it } from 'vitest'
import type { SDKAssistantMessage } from '@/claude/sdk'
import { idleLiveText } from '@/test/idleLiveText'
import { ClaudeLiveText } from './claudeLiveText'

const event = (event: unknown, parent: string | null = null) => ({ type: 'stream_event', event, parent_tool_use_id: parent })
const delta = (index: number, body: unknown) => event({ type: 'content_block_delta', index, delta: body })
const assistant = (content: unknown) => ({ type: 'assistant', message: { id: 'msg', role: 'assistant', content: [content] } }) as unknown as SDKAssistantMessage

describe('ClaudeLiveText', () => {
    it('matches completed blocks to their streams and ignores subagents and compaction', () => {
        const publisher = idleLiveText()
        const live = new ClaudeLiveText(publisher)
        live.observe(event({ type: 'message_start', message: { id: 'msg' } }))
        live.observe(delta(0, { type: 'thinking_delta', thinking: 'hmm' }))
        live.observe(delta(1, { type: 'text_delta', text: 'first' }))
        live.observe({ ...delta(1, { type: 'text_delta', text: ' subagent' }), parent_tool_use_id: 'tool' })
        expect(live.match(assistant({ type: 'thinking', thinking: 'hmm' }))).toEqual(['claude:msg:0'])
        expect(live.match(assistant({ type: 'text', text: 'first' }))).toEqual(['claude:msg:1'])
        publisher.complete(['claude:msg:0', 'claude:msg:1'])

        live.observe(delta(3, { type: 'text_delta', text: 'second' }))
        live.observe({ type: 'system', subtype: 'status', status: 'compacting' })
        live.observe(delta(3, { type: 'text_delta', text: ' summary' }))
        expect(publisher.interrupt()).toEqual([{ streamId: 'claude:msg:3', text: 'second' }])

        for (const end of [{ type: 'result' }, { type: 'system', subtype: 'init' }]) {
            live.observe({ type: 'system', subtype: 'status', status: 'compacting' })
            live.observe(end)
            live.observe(event({ type: 'message_start', message: { id: 'next' } }))
            live.observe(delta(0, { type: 'text_delta', text: 'after' }))
            expect(publisher.interrupt()).toEqual([{ streamId: 'claude:next:0', text: 'after' }])
        }
    })

    it('drops a message that Claude restarts', () => {
        const publisher = idleLiveText()
        const live = new ClaudeLiveText(publisher)
        live.observe(event({ type: 'message_start', message: { id: 'msg' } }))
        live.observe(delta(0, { type: 'text_delta', text: 'lost' }))
        live.observe(event({ type: 'message_start', message: { id: 'retry' } }))
        expect(publisher.interrupt()).toEqual([])
    })
})
