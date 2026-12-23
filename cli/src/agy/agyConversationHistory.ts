import type { Metadata } from '@/api/types';
import { toConversationHistoryCapabilities } from '@hapi/protocol/conversationHistory';
import type { AgyTranscriptStep } from './agyReactiveWakeup';

/**
 * Last step before a prompt's own turn, from the transcript rows after
 * `afterStepIndex`. `session/fork` at this step keeps every earlier turn and
 * drops the prompt. Null when no turn precedes the prompt.
 *
 * The prompt's row is authoritative: a forked conversation's transcript omits
 * the inherited steps, so `afterStepIndex` alone misses them.
 */
export function agyStepBeforePrompt(steps: AgyTranscriptStep[], afterStepIndex: number): number | null {
    const prompt = steps.find((step) => step.source === 'USER_EXPLICIT' && step.type === 'USER_INPUT');
    const before = prompt ? prompt.step_index - 1 : afterStepIndex;
    return before >= 0 ? before : null;
}

/** agy addresses a step by this id in `agent_message_chunk` updates and in fork points. */
export function agyStepMessageId(stepIndex: number): string {
    return `step-${stepIndex}`;
}

/** Publishes what this conversation supports; a new conversation invalidates the recorded points. */
export function withAgyConversationHistory(
    metadata: Metadata,
    opts: { supportsFork: boolean; newConversation: boolean }
): Metadata {
    const { conversationHistory: _stale, ...capabilities } = metadata.capabilities ?? {};
    const { conversationHistoryPoints, conversationHistoryIndexes, ...rest } = metadata;
    const support = opts.supportsFork ? 'supported' : 'unsupported';
    const conversationHistory = toConversationHistoryCapabilities({
        forkCurrent: support,
        forkAtMessage: support,
        rewindToMessage: 'unsupported'
    });
    return {
        ...rest,
        ...(!opts.newConversation && conversationHistoryPoints ? { conversationHistoryPoints } : {}),
        ...(!opts.newConversation && conversationHistoryIndexes ? { conversationHistoryIndexes } : {}),
        capabilities: { ...capabilities, ...(conversationHistory ? { conversationHistory } : {}) }
    };
}

export function withAgyHistoryPoint(metadata: Metadata, localId: string, stepBeforePrompt: number): Metadata {
    return {
        ...metadata,
        conversationHistoryPoints: { ...metadata.conversationHistoryPoints, [localId]: true },
        conversationHistoryIndexes: { ...metadata.conversationHistoryIndexes, [localId]: stepBeforePrompt }
    };
}
