import { afterEach, describe, expect, it, vi } from 'vitest';
import { cursorLocal } from './cursorLocal';
import { spawnWithTerminalGuard } from '@/utils/spawnWithTerminalGuard';
import { getAgentLaunchCommand } from '@/agent/agentLaunchCommand';
import { resetPeerToolsForTests } from '@/modules/common/peerTools';

vi.mock('@/utils/spawnWithTerminalGuard', () => ({
    spawnWithTerminalGuard: vi.fn(async () => {})
}));

vi.mock('@/agent/agentLaunchCommand', () => ({
    getAgentLaunchCommand: vi.fn(() => 'cursor-agent')
}));

describe('cursorLocal peer-tools child env', () => {
    const original = process.env.HAPI_DISABLE_PEER_TOOLS;

    afterEach(() => {
        if (original === undefined) {
            delete process.env.HAPI_DISABLE_PEER_TOOLS;
        } else {
            process.env.HAPI_DISABLE_PEER_TOOLS = original;
        }
        resetPeerToolsForTests();
        vi.mocked(spawnWithTerminalGuard).mockClear();
    });

    async function spawnedEnv(): Promise<NodeJS.ProcessEnv> {
        const call = vi.mocked(spawnWithTerminalGuard).mock.calls.at(-1);
        expect(call).toBeDefined();
        return call![0].env ?? {};
    }

    async function launchWith(peerToolsDisabled?: boolean): Promise<void> {
        await cursorLocal({
            abort: new AbortController().signal,
            chatId: null,
            path: '/work',
            ...(peerToolsDisabled === undefined ? {} : { peerToolsDisabled })
        });
    }

    it('pins the disabled session snapshot into the child env', async () => {
        delete process.env.HAPI_DISABLE_PEER_TOOLS;
        await launchWith(true);
        expect((await spawnedEnv()).HAPI_DISABLE_PEER_TOOLS).toBe('1');
    });

    it('adds nothing for a session whose tools are on', async () => {
        delete process.env.HAPI_DISABLE_PEER_TOOLS;
        await launchWith(false);
        expect((await spawnedEnv()).HAPI_DISABLE_PEER_TOOLS).toBeUndefined();
    });

    it('keeps a machine-level deploy override authoritative over the snapshot', async () => {
        process.env.HAPI_DISABLE_PEER_TOOLS = '1';
        await launchWith(false);
        expect((await spawnedEnv()).HAPI_DISABLE_PEER_TOOLS).toBe('1');
    });

    it('falls back to the module state when no snapshot was captured: nothing is added while it says on', async () => {
        delete process.env.HAPI_DISABLE_PEER_TOOLS;
        await launchWith();
        expect((await spawnedEnv()).HAPI_DISABLE_PEER_TOOLS).toBeUndefined();
    });
});
