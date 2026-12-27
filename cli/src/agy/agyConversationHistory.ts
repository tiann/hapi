import type { Metadata } from '@/api/types';
import { toConversationHistoryCapabilities } from '@hapi/protocol/conversationHistory';
import type { AgyTranscriptStep } from './agyReactiveWakeup';

/**
 * Last step before a prompt's own turn, from the transcript rows written since
 * it was sent. `session/fork` at this step keeps every earlier turn and drops
 * the prompt. Null when no turn precedes the prompt, or when agy never wrote
 * the prompt down (a rejected or early-stopped request).
 */
export function agyStepBeforePrompt(steps: AgyTranscriptStep[]): number | null {
    const prompt = steps.find((step) => step.source === 'USER_EXPLICIT' && step.type === 'USER_INPUT');
    return prompt && prompt.step_index > 0 ? prompt.step_index - 1 : null;
}

/** agy addresses a step by this id in `agent_message_chunk` updates and in fork points. */
export function agyStepMessageId(stepIndex: number): string {
    return `step-${stepIndex}`;
}

/**
 * Publishes what this conversation supports. `replaced` means agy started a new
 * conversation in place of the resumed one: the HAPI transcript keeps messages
 * the new conversation never saw, so forks stay off for the session from then on.
 */
export function withAgyConversationHistory(
    metadata: Metadata,
    opts: { supportsFork: boolean; replaced: boolean }
): Metadata {
    if (opts.replaced || metadata.conversationHistoryDiverged === true) return withAgyConversationReplaced(metadata);
    const { conversationHistory: _stale, ...capabilities } = metadata.capabilities ?? {};
    const support = opts.supportsFork ? 'supported' : 'unsupported';
    const conversationHistory = toConversationHistoryCapabilities({
        forkCurrent: support,
        forkAtMessage: support,
        rewindToMessage: 'unsupported'
    });
    return { ...metadata, capabilities: { ...capabilities, ...(conversationHistory ? { conversationHistory } : {}) } };
}

export function withAgyConversationReplaced(metadata: Metadata): Metadata {
    const { conversationHistoryPoints: _points, conversationHistoryIndexes: _indexes, ...rest } = metadata;
    const { conversationHistory: _history, ...capabilities } = rest.capabilities ?? {};
    return { ...rest, capabilities, conversationHistoryDiverged: true };
}

/** As long as the hub waits for a fork child to become ready. */
export const AGY_REPLACED_CONVERSATION_ACK_MS = 60_000;

/**
 * Overlay for `onSessionFound` extras that records a replaced conversation in
 * the same write as its new id, so a crash between the id write and a separate
 * diverged write cannot resume the replacement with the old fork points.
 */
export function agyReplacedConversationExtras(metadata: Metadata | null | undefined): Partial<Metadata> {
    const capabilities = { ...metadata?.capabilities };
    delete capabilities.conversationHistory;
    return {
        capabilities,
        conversationHistoryDiverged: true,
        conversationHistoryPoints: undefined,
        conversationHistoryIndexes: undefined
    };
}

/**
 * Reports transport readiness. After a replacement the hub must first store the
 * metadata that unbinds the forked conversation: it accepts a fork child once
 * the session is ready, and the child must not be accepted while still bound
 * to the conversation it failed to resume.
 */
export function emitAgySessionReady(
    client: { flushMetadata: (timeoutMs?: number) => Promise<boolean>; emitSessionReady: () => void },
    replaced: boolean,
    stillCurrent: () => boolean
): void {
    if (!replaced) {
        client.emitSessionReady();
        return;
    }
    void client.flushMetadata(AGY_REPLACED_CONVERSATION_ACK_MS).then((stored) => {
        if (stored && stillCurrent()) client.emitSessionReady();
    });
}

export function withAgyHistoryPoint(metadata: Metadata, localId: string, stepBeforePrompt: number): Metadata {
    if (metadata.conversationHistoryDiverged === true) return metadata;
    return {
        ...metadata,
        conversationHistoryPoints: { ...metadata.conversationHistoryPoints, [localId]: true },
        conversationHistoryIndexes: { ...metadata.conversationHistoryIndexes, [localId]: stepBeforePrompt }
    };
}
