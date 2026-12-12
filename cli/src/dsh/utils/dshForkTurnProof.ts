import { createHash } from 'node:crypto'
import type { DshForkTurnProof } from '@hapi/protocol/apiTypes'

/** Proofs compare complete, canonical operator turns, not rendered text or timestamps. */
export type DshTurnProof = DshForkTurnProof


export type DshNativeForkTurn = DshTurnProof & {
    /** The native inclusive `turn/end` sequence. */
    endSeq: number
}

const sha256 = /^[0-9a-f]{64}$/

function hasSameTurn(shown: DshTurnProof, native: DshNativeForkTurn): boolean {
    return sha256.test(shown.inputDigest) && sha256.test(shown.outputDigest)
        && shown.inputDigest === native.inputDigest && shown.outputDigest === native.outputDigest
        && shown.toolCallIds.length === native.toolCallIds.length
        && shown.toolCallIds.every((id, index) => id.length > 0 && id === native.toolCallIds[index])
}

/**
 * Resolve a completed-turn cut from two complete independently produced projections.
 * Callers must reject incomplete projections (missing leading history, unsupported
 * prompt encoding, ambiguous delivery, retries, etc.). This is not a partial or
 * fuzzy matcher: an unverified head or tail can shift the ordinal even when the
 * selected prompt looks identical.
 */
export function proveDshCompletedTurn(
    shown: readonly DshTurnProof[], native: readonly DshNativeForkTurn[], keptTurnCount: number
): number {
    if (!Number.isSafeInteger(keptTurnCount) || keptTurnCount <= 0 || keptTurnCount > shown.length) {
        throw new Error('No completed DSH turn at the selected boundary')
    }
    if (shown.length !== native.length) throw new Error('HAPI and DSH have different complete turn counts')
    let previousSeq = -1
    for (let index = 0; index < native.length; index++) {
        const turn = native[index]!
        if (!Number.isSafeInteger(turn.endSeq) || turn.endSeq <= previousSeq || !hasSameTurn(shown[index]!, turn)) {
            throw new Error('Historical DSH boundary could not be verified')
        }
        previousSeq = turn.endSeq
    }
    return native[keptTurnCount - 1]!.endSeq
}

function unsupported(): never {
    throw new Error('Durable DSH history does not have a verifiable turn shape')
}

function record(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) unsupported()
    return value as Record<string, unknown>
}

function text(value: unknown): string {
    if (typeof value !== 'string' || !value.trim()) unsupported()
    return value
}

function singleText(value: unknown): string {
    if (!Array.isArray(value) || value.length !== 1) unsupported()
    const block = record(value[0])
    if (block.type !== 'text' || Object.keys(block).some(key => key !== 'type' && key !== 'text')) unsupported()
    return text(block.text)
}

function operatorPrompt(value: unknown): { id: string; text: string } {
    const message = record(value)
    const source = record(message.source)
    if (message.role !== 'user' || source.kind !== 'user' || Object.keys(source).length !== 1
        || Object.keys(message).some(key => !['id', 'role', 'source', 'content'].includes(key))) unsupported()
    return { id: text(message.id), text: singleText(message.content) }
}

function digest(domain: 'input' | 'output', value: string | string[]): string {
    // Same wire encoding as Hub dshForkProof; never trim/normalize the text.
    return createHash('sha256').update(JSON.stringify([`dsh-fork-${domain}-v1`, value])).digest('hex')
}

type Step = {
    number: number
    assistantSeen: boolean
    requestHeaderSeen: boolean
    stop: boolean
    declaredCalls: { id: string; name: string; arguments: string }[]
    nextCall: number
    openCalls: Set<string>
}

type Turn = {
    number: number
    prompt: ReturnType<typeof operatorPrompt>
    inputSeen: boolean
    inboxDrained: boolean
    /** Runtime-injected user-role overlays already seen in this turn. */
    injectedSeen: Set<string>
    lastStep: number
    stop: boolean
    step?: Step
    output: string[][]
    toolCallIds: string[]
}

/** Project the complete original-order durable v4 event stream, excluding its header. */
export function projectDshNativeForkTurns(events: readonly unknown[]): DshNativeForkTurn[] {
    const turns: DshNativeForkTurn[] = []
    const messageIds = new Set<string>()
    const callIds = new Set<string>()
    let queued: ReturnType<typeof operatorPrompt> | undefined
    let turn: Turn | undefined
    let expectedSeq = 0
    let systemSeen = false
    const addMessageId = (value: unknown) => {
        const id = text(value)
        if (messageIds.has(id)) unsupported()
        messageIds.add(id)
    }

    for (const item of events) {
        const event = record(item)
        const seq = expectedSeq++
        if (event.seq !== seq || (event.surfaceOp !== undefined && event.surfaceOp !== 'append')) unsupported()
        const data = record(event.data)
        switch (event.type) {
            case 'permission/preset':
            case 'sandbox/mode':
            case 'approval/policy':
            case 'session/title':
            case 'request/context':
            // Desktop-launched stock DSH appends a provider/model selection and
            // its delivery receipt around the session head; neither belongs to a turn.
            case 'model/selection':
            case 'session-log-deepseek/delivery-accepted':
                break
            case 'request/header':
                if (!turn?.step || turn.step.assistantSeen || turn.step.requestHeaderSeen
                    || (data.reason !== 'initial' && data.reason !== 'resume')) unsupported()
                turn.step.requestHeaderSeen = true
                break
            case 'session/end-seed':
                // A descendant preserves its ancestors' markers and appends
                // its own directly after the completed inherited turn.
                if (turn || queued || turns.at(-1)?.endSeq !== seq - 1 || data.inherited !== true
                    || Object.keys(data).length !== 1) unsupported()
                break
            case 'agent/inbox/spliced':
                if (data.target !== 'next-turn' || data.start !== 0 || !Array.isArray(data.inserted)) unsupported()
                if (turn) {
                    if (turn.inboxDrained || turn.step || data.removedCount !== 1 || data.inserted.length !== 0) unsupported()
                    turn.inboxDrained = true
                } else {
                    if (queued || (data.removedCount !== undefined && data.removedCount !== 0) || data.inserted.length !== 1) unsupported()
                    queued = operatorPrompt(data.inserted[0])
                }
                break
            case 'turn/start':
                if (turn || !queued || data.turn !== turns.length + 1 || turns.length >= 10_000) unsupported()
                turn = { number: turns.length + 1, prompt: queued, inputSeen: false, inboxDrained: false,
                    injectedSeen: new Set(), lastStep: 0, stop: false, output: [[]], toolCallIds: [] }
                queued = undefined
                break
            case 'step/start':
                if (!turn?.inboxDrained || turn.step || turn.stop || data.turn !== turn.number || data.step !== turn.lastStep + 1) unsupported()
                turn.step = { number: ++turn.lastStep, assistantSeen: false, requestHeaderSeen: false,
                    stop: false, declaredCalls: [], nextCall: 0, openCalls: new Set() }
                break
            case 'system/message': {
                if (systemSeen || turn?.number !== 1 || turn.step?.number !== 1 || turn.inputSeen
                    || data.turn !== turn.number || data.step !== turn.step.number) unsupported()
                const message = record(data.message)
                if (message.role !== 'system' || record(message.source).kind !== 'system-prompt') unsupported()
                addMessageId(message.id)
                singleText(message.content)
                systemSeen = true
                break
            }
            case 'user/message': {
                if (!turn?.step || turn.step.number !== 1 || turn.step.assistantSeen) unsupported()
                const kind = record(data.source).kind
                if (kind === 'runtime-context') {
                    if (!turn.inputSeen || turn.injectedSeen.has(kind) || record(data.source).form !== 'snapshot' || data.role !== 'user') unsupported()
                    addMessageId(data.id)
                    singleText(data.content)
                    turn.injectedSeen.add(kind)
                } else if (kind === 'agent-instructions' || kind === 'skill-catalog') {
                    // Desktop-launched DSH records the launcher's instruction
                    // and skill overlays after the operator prompt of the first
                    // turn. They are runtime injections, not part of the
                    // operator prompt, and are never copied into a fork child.
                    if (!turn.inputSeen || turn.number !== 1 || turn.injectedSeen.has(kind)) unsupported()
                    addMessageId(data.id)
                    singleText(data.content)
                    turn.injectedSeen.add(kind)
                } else {
                    const prompt = operatorPrompt(data)
                    if (turn.inputSeen || prompt.id !== turn.prompt.id || prompt.text !== turn.prompt.text) unsupported()
                    addMessageId(prompt.id)
                    turn.inputSeen = true
                }
                break
            }
            case 'assistant/message': {
                const step = turn?.step
                if (!turn?.inputSeen || !step || step.assistantSeen || data.turn !== turn.number || data.step !== step.number) unsupported()
                const message = record(data.message)
                if (message.role !== 'assistant' || record(message.source).kind !== 'model' || !Array.isArray(message.content)) unsupported()
                addMessageId(message.id)
                let stepHasText = false
                for (const part of message.content) {
                    const block = record(part)
                    if (block.type === 'text' || block.type === 'reasoning') {
                        if (typeof block.text !== 'string' || (block.type === 'text' && Object.keys(block).some(key => key !== 'type' && key !== 'text'))) unsupported()
                        if (block.type === 'text') {
                            turn.output.at(-1)!.push(block.text)
                            stepHasText ||= !!block.text.trim()
                        }
                    } else if (block.type === 'tool-call') {
                        const id = text(block.id)
                        if (callIds.has(id) || id.length > 256 || turn.toolCallIds.length >= 512 || typeof block.arguments !== 'string') unsupported()
                        callIds.add(id)
                        turn.toolCallIds.push(id)
                        step.declaredCalls.push({ id, name: text(block.name), arguments: block.arguments })
                        turn.output.push([])
                    } else {
                        unsupported()
                    }
                }
                if (!Array.isArray(data.stream)) unsupported()
                const last = record(data.stream.at(-1))
                const chunk = record(last.chunk)
                step.stop = step.declaredCalls.length === 0
                if ((step.stop && !stepHasText) || last.type !== 'chunk' || chunk.type !== 'finish'
                    || record(chunk.reason).kind !== (step.stop ? 'stop' : 'tool-calls')) unsupported()
                step.assistantSeen = true
                break
            }
            case 'tool/call': {
                const step = turn?.step
                if (!turn || !step?.assistantSeen || data.turn !== turn.number || data.step !== step.number) unsupported()
                const call = step.declaredCalls[step.nextCall++]
                if (!call || data.callId !== call.id || data.name !== call.name || data.arguments !== call.arguments) unsupported()
                step.openCalls.add(call.id)
                break
            }
            case 'tool/result': {
                const step = turn?.step
                if (!turn || !step?.assistantSeen || data.turn !== turn.number || data.step !== step.number) unsupported()
                const message = record(data.message)
                const id = text(message.toolCallId)
                const source = record(message.source)
                if (message.role !== 'tool' || source.kind !== 'tool' || source.callId !== id || !step.openCalls.delete(id)
                    || !Array.isArray(message.content) || !message.content.every(part => {
                        const block = record(part)
                        return block.type === 'text' && typeof block.text === 'string'
                    })) unsupported()
                addMessageId(message.id)
                break
            }
            case 'step/end': {
                const step = turn?.step
                if (!turn || !step?.assistantSeen || data.turn !== turn.number || data.step !== step.number
                    || step.nextCall !== step.declaredCalls.length || step.openCalls.size > 0) unsupported()
                turn.stop = step.stop
                turn.step = undefined
                break
            }
            case 'turn/end': {
                if (!turn?.inputSeen || turn.step || !turn.stop || data.turn !== turn.number || record(data.reason).kind !== 'completed') unsupported()
                const output = turn.output.map(span => span.join(''))
                if (!output.at(-1)?.trim()) unsupported()
                turns.push({ inputDigest: digest('input', turn.prompt.text), outputDigest: digest('output', output), toolCallIds: turn.toolCallIds, endSeq: seq })
                turn = undefined
                break
            }
            default:
                unsupported()
        }
    }
    if (queued || turn || turns.length === 0) unsupported()
    return turns
}
