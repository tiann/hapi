import { describe, expect, it } from 'bun:test'
import type { BranchConversationRequest } from '@hapi/protocol/apiTypes'
import type { StoredMessage } from '../store/types'
import { branchSessionId, buildBranchPrompt, BRANCH_CONTEXT_MAX_BYTES } from './branchTranscript'

const request: BranchConversationRequest = {
    requestId: 'b428e5be-dc54-4edc-9903-59250c1b5c31', messageLocalId: 'second', boundary: 'before',
    agent: 'codex', workspace: 'current', instruction: 'Explore another approach'
}
function row(seq: number, content: unknown, localId: string | null = null, invokedAt: number | null = seq): StoredMessage {
    return { id: String(seq), sessionId: 'source', content, seq, localId, createdAt: seq, invokedAt, scheduledAt: null }
}
const messages = [
    row(1, { role: 'user', content: { type: 'text', text: 'First question' } }, 'first'),
    row(2, { role: 'agent', content: { type: 'output', data: { type: 'assistant', message: { content: [
        { type: 'thinking', thinking: 'PRIVATE_REASONING' }, { type: 'text', text: 'First reply' },
        { type: 'tool_use', name: 'Read', input: { path: 'README.md' } }
    ] } } } }),
    row(3, { role: 'user', content: { type: 'text', text: 'Second question' } }, 'second'),
    row(4, { role: 'agent', content: { type: 'codex', data: { type: 'message', message: 'Second reply' } } }),
    row(5, { role: 'user', content: 'Third question' }, 'third'),
    row(6, { role: 'user', content: 'QUEUED_SECRET' }, 'queued', null)
]
describe('portable branch reference', () => {
    it('derives stable namespace/source-scoped UUIDs for CLI adoption', () => {
        const id = branchSessionId('default', 'source', request.requestId)
        expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
        expect(branchSessionId('default', 'source', request.requestId)).toBe(id)
        expect(branchSessionId('other', 'source', request.requestId)).not.toBe(id)
        expect(branchSessionId('default', 'other', request.requestId)).not.toBe(id)
    })

    it('selects before/after a user turn and excludes later/queued/hidden content', () => {
        const before = buildBranchPrompt(messages, request, 'claude').text
        expect(before).toContain('First reply')
        expect(before).toContain('README.md')
        for (const excluded of ['Second question', 'Second reply', 'Third question', 'QUEUED_SECRET', 'PRIVATE_REASONING']) {
            expect(before).not.toContain(excluded)
        }
        const after = buildBranchPrompt(messages, { ...request, boundary: 'after' }, 'claude').text
        expect(after).toContain('Second question')
        expect(after).toContain('Second reply')
        expect(after).not.toContain('Third question')
        expect(after).toContain('NEW_USER_INSTRUCTION:')
    })
    it('orders by invocation time and rejects stale, queued, or non-user boundaries', () => {
        expect(() => buildBranchPrompt(messages, { ...request, messageLocalId: 'queued' }, 'claude')).toThrow('not found')
        expect(() => buildBranchPrompt(messages, { ...request, messageLocalId: 'missing' }, 'claude')).toThrow('not found')
        const late = row(20, { role: 'agent', content: { type: 'codex', data: { type: 'message', message: 'Late sequence' } } }, null, 2)
        expect(buildBranchPrompt([...messages, late], request, 'claude').text).toContain('Late sequence')
    })
    it('ignores transcript echoes when importing and finding the next user turn', () => {
        const echoed = [
            row(1, { role: 'user', content: 'Original prompt' }, 'original'),
            row(2, { role: 'user', content: 'ECHO_DUPLICATE', meta: { isTranscriptEcho: true } }, 'echo'),
            row(3, { role: 'agent', content: { type: 'codex', data: { type: 'message', message: 'Assistant reply' } } }),
            row(4, { role: 'user', content: 'Next prompt' }, 'next'),
        ]
        const text = buildBranchPrompt(echoed, { ...request, messageLocalId: 'original', boundary: 'after' }, 'claude').text
        expect(text).toContain('Assistant reply')
        expect(text).not.toContain('ECHO_DUPLICATE')
        expect(text).not.toContain('Next prompt')
        expect(() => buildBranchPrompt(echoed, { ...request, messageLocalId: 'echo' }, 'claude')).toThrow('not found')
    })
    it('selects a terminal user turn by stored message id', () => {
        const terminal = [row(1, { role: 'user', content: 'Terminal question' }),
            row(2, { role: 'agent', content: { type: 'codex', data: { type: 'message', message: 'Terminal reply' } } }),
            row(3, { role: 'user', content: 'Next question' })]
        const options = { ...request, messageLocalId: undefined, messageId: '1' }
        expect(buildBranchPrompt(terminal, { ...options, boundary: 'before' }, 'claude').text).not.toContain('Terminal question')
        const after = buildBranchPrompt(terminal, { ...options, boundary: 'after' }, 'claude').text
        expect(after).toContain('Terminal question')
        expect(after).toContain('Terminal reply')
        expect(after).not.toContain('Next question')
        expect(() => buildBranchPrompt(terminal, { ...options, messageId: '2' }, 'claude')).toThrow('not found')
    })
    it('rejects attachments and oversized context rather than silently claiming portability', () => {
        const attachment = row(0, { role: 'user', content: { type: 'text', text: 'See attached', attachments: [{ id: 'image' }] } }, 'attachment')
        expect(() => buildBranchPrompt([attachment, ...messages], request, 'claude')).toThrow('attachments')
        const huge = row(0, { role: 'user', content: 'x'.repeat(BRANCH_CONTEXT_MAX_BYTES) }, 'huge')
        expect(() => buildBranchPrompt([huge, ...messages], request, 'claude')).toThrow('256 KiB')
    })
    it('rejects generated and nested tool images rather than serializing their bytes', () => {
        for (const data of [
            { type: 'generated-image', imageId: 'image' },
            { type: 'tool-call-result', output: { content: [{ type: 'image', data: 'BASE64_BYTES' }] } }
        ]) {
            const image = row(0, { role: 'agent', content: { type: 'codex', data } })
            expect(() => buildBranchPrompt([image, ...messages], request, 'claude')).toThrow('attachments')
        }
    })

    it('rejects imported Pi image placeholders inside the prefix like native attachments', () => {
        // The Pi importer flattens image blocks into visible user text
        // (cli/src/modules/common/piSessions.ts extractUserText), so the
        // attachments-array guard cannot see them. Imported rows carry the
        // importer's `pi:<sessionId>:<entryId>:<suffix>` localId and
        // importedUser's sentFrom meta.
        const imported = row(0, { role: 'user', content: { type: 'text', text: 'See attached\n[Image attachment: image/png]' }, meta: { sentFrom: 'cli' } }, 'pi:9f1c3b2a-4d5e-4f60-8a7b-1234567890ab:entry-42:user')
        let nativeMessage: string | undefined
        try {
            buildBranchPrompt([row(0, { role: 'user', content: { type: 'text', text: 'See attached', attachments: [{ id: 'image' }] } }, 'native'), ...messages], request, 'claude')
        } catch (error) { nativeMessage = (error as Error).message }
        expect(nativeMessage).toContain('attachments')
        expect(() => buildBranchPrompt([imported, ...messages], request, 'pi')).toThrow(nativeMessage!)
        // The guard is scoped to the chosen prefix: an imported Pi placeholder
        // after the boundary stays branchable.
        const later = row(7, { role: 'user', content: { type: 'text', text: '[Image attachment: image/png]' }, meta: { sentFrom: 'cli' } }, 'pi:9f1c3b2a-4d5e-4f60-8a7b-1234567890ab:entry-44:user')
        expect(() => buildBranchPrompt([...messages, later], request, 'pi')).not.toThrow()
    })

    it('lets a live Pi web prompt whose text is the bare placeholder line branch past the turn', () => {
        // A web prompt is stored with sentFrom 'webapp' and an ordinary
        // (hub/web-minted UUID) localId (hub/src/sync/messageService.ts
        // sendMessageNow) — only importer rows carry the `pi:` localId scheme.
        const webPrompt = row(0, { role: 'user', content: { type: 'text', text: '[Image attachment: image/png]' }, meta: { sentFrom: 'webapp' } }, '7c9e6679-7425-40de-944b-e07fc1f90ae7')
        expect(buildBranchPrompt([webPrompt, ...messages], request, 'pi').text).toContain('[Image attachment: image/png]')
    })

    it('does not treat a webapp-stamped pi: localId as an imported row', () => {
        // The REST message endpoint accepts any nonempty client localId and
        // stamps meta.sentFrom: 'webapp' (hub/src/web/routes/messages.ts), so
        // a `pi:`-prefixed localId alone does not identify importer rows:
        // only sentFrom 'cli' (cli/src/modules/common/piSessions.ts
        // importedUser) completes the importer signature.
        const livePrompt = row(0, { role: 'user', content: { type: 'text', text: 'Pasting the literal line\n[Image attachment: image/png]' }, meta: { sentFrom: 'webapp' } }, 'pi:x:y:z')
        expect(buildBranchPrompt([livePrompt, ...messages], request, 'pi').text).toContain('[Image attachment: image/png]')
    })

    it('lets imported Pi rows mention the image placeholder mid-sentence rather than as its own line', () => {
        const mention = row(0, { role: 'user', content: { type: 'text', text: 'The importer writes [Image attachment: image/png] into history' }, meta: { sentFrom: 'cli' } }, 'pi:9f1c3b2a-4d5e-4f60-8a7b-1234567890ab:entry-43:user')
        expect(buildBranchPrompt([mention, ...messages], request, 'pi').text).toContain('[Image attachment: image/png]')
    })

    it('never imports arbitrary system fields or raw private envelopes', () => {
        const hidden = row(0, { role: 'agent', content: { type: 'output', data: {
            type: 'system', systemPrompt: 'PRIVATE_SYSTEM', credentials: 'PRIVATE_TOKEN'
        } } })
        expect(buildBranchPrompt([hidden, ...messages], request, 'claude').text).not.toContain('PRIVATE_')
    })
})
