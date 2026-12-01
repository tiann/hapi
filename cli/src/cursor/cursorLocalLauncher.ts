import { logger } from '@/ui/logger';
import { cursorLocal } from './cursorLocal';
import { CursorSession } from './session';
import { BaseLocalLauncher } from '@/modules/common/launcher/BaseLocalLauncher';
import { convertAgentMessage } from '@/agent/messageConverter';
import { randomUUID } from 'node:crypto';
import {
    CursorStoreHandoffError,
    cursorTerminalChatDirExists,
    cursorTerminalStoreExists,
    supportsCursorNewSessionId,
    syncCursorChatToTerminal
} from './cursorChatStores';
import { emptyCursorReplayCheckpoint, writeCursorReplayCheckpoint } from './cursorReplayBackfill';

function permissionModeToCursorArgs(mode?: string): {
    mode?: 'plan' | 'ask' | 'debug';
    yolo?: boolean;
    autoReview?: boolean;
} {
    if (mode === 'plan') {
        return { mode: 'plan' };
    }
    if (mode === 'ask') {
        return { mode: 'ask' };
    }
    if (mode === 'debug') {
        return { mode: 'debug' };
    }
    if (mode === 'yolo') {
        return { yolo: true };
    }
    if (mode === 'autoReview') {
        return { autoReview: true };
    }
    return {};
}

/** Chat selection the user passed straight to `agent` (HAPI cannot know that chat id). */
export function hasCursorChatSelectionArgs(cursorArgs: readonly string[] | undefined): boolean {
    if (!cursorArgs?.length) return false;
    if (cursorArgs[0] === 'resume') return true;
    return cursorArgs.some((arg) => arg === '--resume' || arg.startsWith('--resume=')
        || arg === '--continue' || arg === '--new-session-id' || arg.startsWith('--new-session-id='));
}

const NEW_CHAT_STORE_POLL_MS = 500;

export type CursorLocalChatPlan = {
    /** Known chat to `agent --resume`. */
    resumeChatId: string | null;
    /** Id for `agent --new-session-id`, recorded once its store exists. */
    newChatId: string | null;
};

/**
 * Pick the Cursor chat for this terminal run. A run with a known chat first
 * receives the ACP copy (turns made from the phone/web); a fresh run starts
 * the terminal UI with an id HAPI chooses, so remote takeover can continue it.
 */
export async function prepareCursorLocalChat(session: CursorSession): Promise<CursorLocalChatPlan> {
    const knownChatId = session.sessionId;
    // A Cursor-native worktree runs the terminal in another directory, so its
    // store location is not session.path; leave those runs unmanaged.
    const managesStores = session.cursorWorktree === undefined || session.cursorWorktree === false;
    if (knownChatId) {
        if (managesStores) {
            const synced = await syncCursorChatToTerminal({ chatId: knownChatId, cwd: session.path });
            if (synced.kind === 'failed') {
                // Opening the older terminal copy would let new turns fork the chat.
                throw new CursorStoreHandoffError(knownChatId, 'terminal', synced.message);
            }
        }
        session.onSessionFound(knownChatId);
        return { resumeChatId: knownChatId, newChatId: null };
    }
    if (!managesStores || hasCursorChatSelectionArgs(session.cursorArgs)) {
        return { resumeChatId: null, newChatId: null };
    }
    if (!await supportsCursorNewSessionId({ cwd: session.path })) {
        logger.debug('[cursor-local] agent has no --new-session-id; remote takeover will start a new chat');
        return { resumeChatId: null, newChatId: null };
    }
    return { resumeChatId: null, newChatId: randomUUID() };
}

/**
 * Record the HAPI-chosen chat once Cursor has written its store, so a run
 * that quits before that (e.g. at the workspace-trust prompt) stays unbound.
 */
export function recordCursorNewChatIfCreated(session: CursorSession, chatId: string): boolean {
    if (session.sessionId === chatId) return true;
    if (!cursorTerminalStoreExists({ chatId, cwd: session.path })) return false;
    // The same id is what `agent acp` loads after the store is copied over.
    session.onSessionFoundWithProtocol(chatId, 'acp');
    // The hub shows none of this chat yet: remote takeover publishes every turn.
    writeCursorReplayCheckpoint(session.client, emptyCursorReplayCheckpoint(chatId));
    return true;
}

export async function cursorLocalLauncher(session: CursorSession): Promise<'switch' | 'exit'> {
    // Planned inside launch so a failed store copy is reported like any other
    // launch failure (the chat id is kept and the next attempt retries the copy).
    let chatPlan: CursorLocalChatPlan | null = null;
    const { mode, yolo, autoReview } = permissionModeToCursorArgs(session.getPermissionMode() as string);

    const launcher = new BaseLocalLauncher({
        label: 'cursor-local',
        failureLabel: 'Local Cursor Agent process failed',
        queue: session.queue,
        rpcHandlerManager: session.client.rpcHandlerManager,
        startedBy: session.startedBy,
        startingMode: session.startingMode,
        launch: async (abortSignal) => {
            chatPlan ??= await prepareCursorLocalChat(session);
            const newChatId = chatPlan.newChatId;
            let resumeChatId = chatPlan.resumeChatId;
            let startChatId: string | null = null;
            if (newChatId) {
                if (recordCursorNewChatIfCreated(session, newChatId)) {
                    resumeChatId = newChatId;
                } else if (!cursorTerminalChatDirExists({ chatId: newChatId, cwd: session.path })) {
                    // Cursor refuses to reuse an existing directory for a new id.
                    startChatId = newChatId;
                }
            }
            const poll = startChatId
                ? setInterval(() => {
                    if (recordCursorNewChatIfCreated(session, startChatId!)) clearInterval(poll!);
                }, NEW_CHAT_STORE_POLL_MS)
                : null;
            try {
                await cursorLocal({
                    path: session.path,
                    chatId: resumeChatId,
                    newChatId: startChatId,
                abort: abortSignal,
                cursorArgs: session.cursorArgs,
                model: session.model,
                mode,
                yolo,
                autoReview,
                worktree: session.cursorWorktree,
                    addDirs: session.cursorAddDirs,
                    onChatFound: (chatId) => session.onSessionFound(chatId)
                });
            } finally {
                if (poll) clearInterval(poll);
                if (startChatId) recordCursorNewChatIfCreated(session, startChatId);
            }
        },
        sendFailureMessage: (message) => {
            const converted = convertAgentMessage({ type: 'error', message });
            if (converted) {
                session.sendAgentMessage(converted);
            }
        },
        recordLocalLaunchFailure: (message, exitReason) => {
            session.recordLocalLaunchFailure(message, exitReason);
        },
        abortLogMessage: 'doAbort',
        switchLogMessage: 'doSwitch'
    });

    const result = await launcher.run();
    return result === 'exit' ? 'exit' : 'switch';
}
