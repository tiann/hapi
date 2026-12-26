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

export function withAgyHistoryPoint(metadata: Metadata, localId: string, stepBeforePrompt: number): Metadata {
    if (metadata.conversationHistoryDiverged === true) return metadata;
    return {
        ...metadata,
        conversationHistoryPoints: { ...metadata.conversationHistoryPoints, [localId]: true },
        conversationHistoryIndexes: { ...metadata.conversationHistoryIndexes, [localId]: stepBeforePrompt }
    };
}
