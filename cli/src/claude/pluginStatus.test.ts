import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentState } from '@/api/types';
import { ClaudePluginStatus } from './pluginStatus';

function createHarness(initial: AgentState = {}) {
    let state = initial;
    const session = {
        updateAgentState: vi.fn((update: (current: AgentState) => AgentState) => { state = update(state); }),
        getAgentStateSnapshot: vi.fn(() => state),
    };
    const status = new ClaudePluginStatus(session);
    return {
        session,
        status,
        set: (plugin: unknown, text: unknown) => status.onMessage({ type: 'system', subtype: 'ui_status', plugin, text }),
        published: () => {
            vi.advanceTimersByTime(1100);
            return state.claudePluginStatus;
        },
        state: () => state,
    };
}

describe('ClaudePluginStatus', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('keeps one line per plugin and removes the field with the last one', () => {
        const h = createHarness({ requests: {} });
        h.set('ci', 'build 1');
        h.set('links', '[app!7](https://example.com/7)');
        h.set('ci', 'build 2');
        expect(h.published()).toEqual({ ci: 'build 2', links: '[app!7](https://example.com/7)' });
        h.set('ci', null);
        expect(h.published()).toEqual({ links: '[app!7](https://example.com/7)' });
        h.set('links', null);
        h.published();
        expect(h.state()).toEqual({ requests: {} });
    });

    it('takes status lines out of the message stream and leaves everything else in', () => {
        const h = createHarness();
        expect(h.set('ci', 'build')).toBe(true);
        expect(h.set(undefined, 'no plugin')).toBe(true);
        expect(h.set('ci', { not: 'text' })).toBe(true);
        expect(h.status.onMessage({ type: 'system', subtype: 'init' })).toBe(false);
        expect(h.status.onMessage({ type: 'assistant', message: {} })).toBe(false);
        expect(h.published()).toEqual({ ci: 'build' });
    });

    it('strips escape codes and line breaks', () => {
        const h = createHarness();
        h.set('ci', '\u001b[31mfailed\u001b[0m \u001b]8;;https://example.com\u0007job\u001b]8;;\u0007\nretrying');
        expect(h.published()).toEqual({ ci: 'failed job retrying' });
    });

    it('cuts a long line between words, so that no address is cut into another one', () => {
        const h = createHarness();
        const links = Array.from({ length: 100 }, (_, i) => `[app!${1000 + i}](https://example.com/app/${1000 + i})`);
        h.set('links', links.join(' '));
        const shown = h.published()!.links!.split(' ');
        expect(shown.at(-1)).toBe('…');
        expect(shown.slice(0, -1)).toEqual(links.slice(0, shown.length - 1));
        expect(shown.length).toBeGreaterThan(40);
    });

    it('writes once for a burst of changes, and never without a status', () => {
        const h = createHarness();
        h.status.onMessage({ type: 'system', subtype: 'init' });
        h.status.onProcessEnd();
        h.status.onMessage({ type: 'system', subtype: 'init' });
        h.status.clear();
        expect(h.published()).toBeUndefined();
        expect(h.session.updateAgentState).not.toHaveBeenCalled();
        for (let i = 0; i < 50; i++) h.set('ci', `step ${i}`);
        expect(h.published()).toEqual({ ci: 'step 49' });
        expect(h.session.updateAgentState).toHaveBeenCalledTimes(1);
    });

    it('keeps the lines after the process ended until the next one reports in', () => {
        const h = createHarness();
        h.set('removed', 'old');
        h.set('ci', 'build 1');
        h.published();
        h.status.onProcessEnd();
        expect(h.published()).toEqual({ removed: 'old', ci: 'build 1' });
        h.set('ci', 'build 2');
        h.status.onMessage({ type: 'system', subtype: 'init' });
        expect(h.published()).toEqual({ ci: 'build 2' });
    });

    it('drops what an earlier launcher left behind', () => {
        const h = createHarness({ claudePluginStatus: { old: 'x' }, requests: {} });
        h.published();
        expect(h.state()).toEqual({ requests: {} });
    });
});
