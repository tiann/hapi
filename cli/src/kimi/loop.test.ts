import { describe, expect, it, vi } from 'vitest';
import type { Metadata } from '@/api/types';
import { MessageQueue2 } from '@/utils/MessageQueue2';
import type { KimiMode } from './types';

const harness = vi.hoisted(() => ({
    localLaunch: vi.fn(async (_session: { sessionId: string | null }) => 'exit' as const),
    remoteLaunch: vi.fn(async (_session: { sessionId: string | null }) => 'exit' as const)
}));

vi.mock('./kimiLocalLauncher', () => ({
    kimiLocalLauncher: (session: { sessionId: string | null }) => harness.localLaunch(session)
}));

vi.mock('./kimiRemoteLauncher', () => ({
    kimiRemoteLauncher: (session: { sessionId: string | null }) => harness.remoteLaunch(session)
}));

import { kimiLoop } from './loop';

describe('kimiLoop resume publication', () => {
    it('does not publish a requested resume id to metadata before a launcher confirms it', async () => {
        const updateMetadata = vi.fn((updater: (m: Metadata) => Metadata) => updater({ path: '/work', host: 'h' }));
        const client = {
            keepAlive: vi.fn(),
            updateMetadata
        };
        let seenSessionId: string | null = null;
        let metadataCallsAtEntry = -1;
        harness.localLaunch.mockImplementationOnce(async (session: { sessionId: string | null }) => {
            seenSessionId = session.sessionId;
            metadataCallsAtEntry = updateMetadata.mock.calls.length;
            return 'exit';
        });

        await kimiLoop({
            path: '/work',
            startingMode: 'local',
            startedBy: 'terminal',
            onModeChange: vi.fn(),
            messageQueue: new MessageQueue2<KimiMode>(() => 'k'),
            session: client as never,
            api: {} as never,
            resumeSessionId: 'session_requested'
        });

        expect(seenSessionId).toBe('session_requested');
        expect(metadataCallsAtEntry).toBe(0);
        expect(updateMetadata).not.toHaveBeenCalled();
    });
});
