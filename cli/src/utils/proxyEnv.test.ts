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

    it('keeps a lowercase wildcard as it is', () => {
        const env: NodeJS.ProcessEnv = { NO_PROXY: 'internal.example', no_proxy: '*' };
        ensureLoopbackProxyBypass(env);
        expect(env.NO_PROXY).toBe('internal.example');
        expect(env.no_proxy).toBe('*');
    });

    it('merges entries from both spellings before adding loopback', () => {
        const env: NodeJS.ProcessEnv = { NO_PROXY: 'npmjs.org', no_proxy: 'example.com' };
        ensureLoopbackProxyBypass(env);
        expect(env.NO_PROXY).toBe('npmjs.org,example.com,localhost,127.0.0.1,::1');
        expect(env.no_proxy).toBe('npmjs.org,example.com,localhost,127.0.0.1,::1');
    });
});
