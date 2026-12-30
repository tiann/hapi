import { describe, expect, it } from 'vitest';
import { ensureLoopbackProxyBypass } from './proxyEnv';

describe('ensureLoopbackProxyBypass', () => {
    it('adds loopback hosts when NO_PROXY is unset', () => {
        const env: NodeJS.ProcessEnv = {};
        ensureLoopbackProxyBypass(env);
        expect(env.NO_PROXY).toBe('localhost,127.0.0.1,::1');
        expect(env.no_proxy).toBe('localhost,127.0.0.1,::1');
    });

    it('preserves existing entries and appends missing loopback hosts', () => {
        const env: NodeJS.ProcessEnv = { NO_PROXY: 'npmjs.org' };
        ensureLoopbackProxyBypass(env);
        expect(env.NO_PROXY).toBe('npmjs.org,localhost,127.0.0.1,::1');
    });

    it('does not duplicate already-present hosts', () => {
        const env: NodeJS.ProcessEnv = { NO_PROXY: 'LOCALHOST, 127.0.0.1' };
        ensureLoopbackProxyBypass(env);
        expect(env.NO_PROXY).toBe('LOCALHOST,127.0.0.1,::1');
    });

    it('reads lowercase no_proxy when NO_PROXY is unset', () => {
        const env: NodeJS.ProcessEnv = { no_proxy: 'example.com,localhost,127.0.0.1,::1' };
        ensureLoopbackProxyBypass(env);
        expect(env.NO_PROXY).toBe('example.com,localhost,127.0.0.1,::1');
    });

    it('leaves a wildcard NO_PROXY untouched when no lowercase list exists', () => {
        const env: NodeJS.ProcessEnv = { NO_PROXY: '*' };
        ensureLoopbackProxyBypass(env);
        expect(env.NO_PROXY).toBe('*');
        expect(env.no_proxy).toBeUndefined();
    });

    it('adds loopback to the lowercase list instead of widening it to every host', () => {
        // The transport reads no_proxy when both are set, so the uppercase
        // wildcard alone would leave loopback proxied; making the lowercase
        // value '*' would route remote hubs around a proxy they need.
        const env: NodeJS.ProcessEnv = { NO_PROXY: '*', no_proxy: 'internal.example' };
        ensureLoopbackProxyBypass(env);
        expect(env.NO_PROXY).toBe('*');
        expect(env.no_proxy).toBe('internal.example,localhost,127.0.0.1,::1');
    });

    it('adds loopback when the lowercase value is only whitespace', () => {
        // A whitespace value is nonempty to the transport and matches no host,
        // so loopback would go through the proxy without this.
        const env: NodeJS.ProcessEnv = { NO_PROXY: '*', no_proxy: '   ' };
        ensureLoopbackProxyBypass(env);
        expect(env.NO_PROXY).toBe('*');
        expect(env.no_proxy).toBe('localhost,127.0.0.1,::1');
    });

    it('keeps the base selection when the lowercase list is a wildcard', () => {
        // Base behavior: the uppercase list wins, so a proxy-only hub keeps its
        // route; overwriting the lowercase wildcard is what startup always did.
        const env: NodeJS.ProcessEnv = { NO_PROXY: 'internal.example', no_proxy: '*' };
        ensureLoopbackProxyBypass(env);
        expect(env.NO_PROXY).toBe('internal.example,localhost,127.0.0.1,::1');
        expect(env.no_proxy).toBe('internal.example,localhost,127.0.0.1,::1');
    });

    it('treats an explicitly empty NO_PROXY the way the base does', () => {
        // Nullish selection: an empty uppercase value still wins over the
        // lowercase list, so only the loopback entries survive.
        const env: NodeJS.ProcessEnv = { NO_PROXY: '', no_proxy: 'other.example' };
        ensureLoopbackProxyBypass(env);
        expect(env.NO_PROXY).toBe('localhost,127.0.0.1,::1');
        expect(env.no_proxy).toBe('localhost,127.0.0.1,::1');
    });

    it('keeps the base list selection for ordinary lists', () => {
        // Unchanged from before this fix: the uppercase list wins and is
        // written to both spellings, so remote routing stays as it was.
        const env: NodeJS.ProcessEnv = { NO_PROXY: 'internal.example', no_proxy: 'other.example' };
        ensureLoopbackProxyBypass(env);
        expect(env.NO_PROXY).toBe('internal.example,localhost,127.0.0.1,::1');
        expect(env.no_proxy).toBe('internal.example,localhost,127.0.0.1,::1');
    });
});
