import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFile, mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { convertKimiWireEvent, createKimiWireScanner, type KimiWireScanner } from './kimiWireScanner';

// The watcher fires its own scans; defining it as a no-op keeps a test's
// result to the scans the test runs itself.
vi.mock('@/modules/watcher/startFileWatcher', () => ({
    startFileWatcher: () => Object.assign(() => {}, { verifyIdentity: () => {} })
}));

describe('convertKimiWireEvent', () => {
    it('converts user prompts and steers', () => {
        expect(convertKimiWireEvent({
            type: 'turn.prompt',
            input: [{ type: 'text', text: 'hello' }],
            origin: { kind: 'user' },
            time: 1
        })).toEqual({ userMessage: 'hello' });

        expect(convertKimiWireEvent({
            type: 'turn.steer',
            input: [{ type: 'text', text: 'focus now' }],
            origin: { kind: 'user' }
        })).toEqual({ userMessage: 'focus now' });
    });

    it('ignores non-user prompts and unrelated records', () => {
        expect(convertKimiWireEvent({ type: 'turn.prompt', input: [{ type: 'text', text: 'x' }], origin: { kind: 'system' } })).toBeNull();
        expect(convertKimiWireEvent({ type: 'metadata', protocol_version: '1.4', created_at: 1 })).toBeNull();
        expect(convertKimiWireEvent({ type: 'config.update', systemPrompt: '...' })).toBeNull();
        expect(convertKimiWireEvent({ type: 'llm.request', kind: 'loop' })).toBeNull();
        expect(convertKimiWireEvent({ type: 'usage.record', usage: {} })).toBeNull();
        expect(convertKimiWireEvent({ type: 'context.append_message', message: { role: 'user', content: [] } })).toBeNull();
    });

    it('converts assistant text and thinking parts', () => {
        expect(convertKimiWireEvent({
            type: 'context.append_loop_event',
            event: { type: 'content.part', uuid: 'u1', part: { type: 'text', text: 'answer' } }
        })).toEqual({ message: { type: 'message', message: 'answer' } });

        expect(convertKimiWireEvent({
            type: 'context.append_loop_event',
            event: { type: 'content.part', uuid: 'u2', part: { type: 'think', think: 'hmm' } }
        })).toEqual({ message: { type: 'reasoning', message: 'hmm', id: 'u2' } });
    });

    it('converts tool calls and results', () => {
        expect(convertKimiWireEvent({
            type: 'context.append_loop_event',
            event: { type: 'tool.call', uuid: 'tool_1', toolCallId: 'tool_1', name: 'Grep', args: { pattern: 'kimi' } }
        })).toEqual({
            message: { type: 'tool-call', name: 'Grep', callId: 'tool_1', input: { pattern: 'kimi' } }
        });

        expect(convertKimiWireEvent({
            type: 'context.append_loop_event',
            event: { type: 'tool.result', parentUuid: 'tool_1', toolCallId: 'tool_1', result: { output: 'matches' } }
        })).toEqual({
            message: { type: 'tool-call-result', callId: 'tool_1', output: 'matches' }
        });
    });

    it('forwards tool failure status as is_error', () => {
        expect(convertKimiWireEvent({
            type: 'context.append_loop_event',
            event: { type: 'tool.result', parentUuid: 'tool_2', toolCallId: 'tool_2', result: { output: 'boom', isError: true } }
        })).toEqual({
            message: { type: 'tool-call-result', callId: 'tool_2', output: 'boom', is_error: true }
        });
    });

    it('converts step.end usage into token_count with cached input included', () => {
        expect(convertKimiWireEvent({
            type: 'context.append_loop_event',
            event: {
                type: 'step.end',
                uuid: 's1',
                usage: { inputOther: 100, output: 20, inputCacheRead: 50, inputCacheCreation: 10 }
            }
        }, 'kimi-k2.5')).toEqual({
            message: {
                type: 'token_count',
                model: 'kimi-k2.5',
                usageSchema: 'hapi.usage.v1',
                inputTokenSemantics: 'includes-cache',
                info: {
                    total: {
                        inputTokens: 160,
                        outputTokens: 20,
                        cachedInputTokens: 50,
                        cacheWriteInputTokens: 10
                    }
                }
            }
        });
    });

    it('ignores step.begin and unknown loop events', () => {
        expect(convertKimiWireEvent({
            type: 'context.append_loop_event',
            event: { type: 'step.begin', uuid: 's0', step: 1 }
        })).toBeNull();
    });
});

describe('kimiWireScanner', () => {
    let testDir: string;
    let wirePath: string;
    let scanner: KimiWireScanner | null = null;
    let events: { type: string }[] = [];

    beforeEach(async () => {
        testDir = join(tmpdir(), `kimi-wire-${Date.now()}-${Math.random().toString(36).slice(2)}`);
        await mkdir(testDir, { recursive: true });
        wirePath = join(testDir, 'wire.jsonl');
        events = [];
    });

    afterEach(async () => {
        if (scanner) {
            await scanner.cleanup();
            scanner = null;
        }
        if (existsSync(testDir)) {
            await rm(testDir, { recursive: true, force: true });
        }
    });

    it('primes to EOF on attach and only emits new events', async () => {
        await writeFile(
            wirePath,
            [
                JSON.stringify({ type: 'metadata', protocol_version: '1.4', created_at: 1 }),
                JSON.stringify({ type: 'turn.prompt', input: [{ type: 'text', text: 'old' }], origin: { kind: 'user' } })
            ].join('\n') + '\n'
        );

        scanner = await createKimiWireScanner({
            wirePath,
            onEvent: (event) => events.push(event)
        });
        await scanner.flush();
        expect(events).toHaveLength(0);

        await appendFile(
            wirePath,
            JSON.stringify({
                type: 'context.append_loop_event',
                event: { type: 'content.part', uuid: 'u1', part: { type: 'text', text: 'new answer' } }
            }) + '\n'
        );

        await scanner.flush();
        expect(events).toHaveLength(1);
        expect(events[0]?.type).toBe('context.append_loop_event');
    });













    it('handles lines split across reads', async () => {
        await writeFile(wirePath, '');
        scanner = await createKimiWireScanner({
            wirePath,
            onEvent: (event) => events.push(event)
        });

        const line = JSON.stringify({ type: 'turn.prompt', input: [{ type: 'text', text: 'hi' }], origin: { kind: 'user' } });
        await appendFile(wirePath, line.slice(0, 30));
        await scanner.flush();
        expect(events).toHaveLength(0);

        await appendFile(wirePath, line.slice(30) + '\n');
        await scanner.flush();
        expect(events).toHaveLength(1);
        expect(events[0]?.type).toBe('turn.prompt');
    });
});

describe('kimiWireScanner split-point delivery', () => {
    let testDir: string;
    let wirePath: string;
    let scanner: KimiWireScanner | null = null;
    let events: unknown[] = [];

    function recordLine(): Buffer {
        return Buffer.from(JSON.stringify({
            type: 'turn.prompt',
            input: [{ type: 'text', text: '한국어 대화 🌊' }],
            origin: { kind: 'user' }
        }) + '\n', 'utf8');
    }

    async function runSplitAt(k: number): Promise<void> {
        await writeFile(wirePath, '');
        const line = recordLine();
        scanner = await createKimiWireScanner({ wirePath, onEvent: (event) => events.push(event) });
        await scanner.flush();
        await appendFile(wirePath, line.subarray(0, k));
        await scanner.flush();
        await appendFile(wirePath, line.subarray(k));
        await scanner.flush();
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ type: 'turn.prompt', input: [{ type: 'text', text: '한국어 대화 🌊' }] });
    }

    beforeEach(async () => {
        testDir = join(tmpdir(), `kimi-split-${Date.now()}-${Math.random()}`);
        await mkdir(testDir, { recursive: true });
        wirePath = join(testDir, 'wire.jsonl');
        events = [];
    });

    afterEach(async () => {
        if (scanner) await scanner.cleanup();
        scanner = null;
        if (existsSync(testDir)) await rm(testDir, { recursive: true, force: true });
    });

    it('delivers a record split at k=1', async () => runSplitAt(1));

    it('delivers a record split at k=L-1', async () => runSplitAt(recordLine().length - 1));

    it('delivers a record split inside a UTF-8 multibyte character', async () => {
        const line = recordLine();
        const at = line.indexOf(Buffer.from('한', 'utf8'));
        expect(at).toBeGreaterThanOrEqual(0);
        await runSplitAt(at + 1);
    });
});


describe('time-filtered resumed journal', () => {
    let testDir: string;
    let wirePath: string;
    let scanner: KimiWireScanner | null = null;
    let events: { type: string; time?: number; [k: string]: unknown }[] = [];

    beforeEach(async () => {
        testDir = join(tmpdir(), `kimi-timefilter-${Date.now()}-${Math.random()}`);
        await mkdir(testDir, { recursive: true });
        wirePath = join(testDir, 'wire.jsonl');
        events = [];
    });
    afterEach(async () => {
        if (scanner) await scanner.cleanup();
        scanner = null;
        if (existsSync(testDir)) await rm(testDir, { recursive: true, force: true });
    });

    const line = (text: string, time?: number): string => JSON.stringify({ type: 'turn.prompt', input: [{ type: 'text', text }], origin: { kind: 'user' }, ...(time !== undefined ? { time } : {}) }) + '\n';

    it('skips records older than the acquisition window and mirrors newer ones', async () => {
        const T = 1000000;
        await writeFile(wirePath, line('old', T - 5000) + line('keep', T) + line('new', T + 1000));
        const s = await stat(wirePath);
        scanner = await createKimiWireScanner({
            wirePath,
            wireBaseline: { device: s.dev, inode: s.ino, offset: 0, acquisitionStartedAt: T },
            onEvent: (e) => events.push(e)
        });
        await scanner.flush();
        expect(events.map((e) => (e.input as any)[0].text)).toEqual(['keep', 'new']);
    });

    it('drops a foreign append made between two acquisitions of the same inode', async () => {
        const T1 = 1000000;
        const T2 = T1 + 10000;
        await writeFile(wirePath, line('first-hold', T1) + line('foreign', T1 + 5000) + line('reacquired', T2 + 100));
        const s = await stat(wirePath);
        // The locator observed the first acquisition and anchored at the end of 'first-hold'.
        const offset = Buffer.byteLength(line('first-hold', T1));
        // After the same-pid reacquisition the accepted stamp is T2; the foreign record (T1+5000 < T2-grace) must not be mirrored.
        scanner = await createKimiWireScanner({
            wirePath,
            wireBaseline: { device: s.dev, inode: s.ino, offset, acquisitionStartedAt: T2 },
            onEvent: (e) => events.push(e)
        });
        await scanner.flush();
        expect(events.map((e) => (e.input as any)[0].text)).toEqual(['reacquired']);
    });

    it('stampless records inherit the previous verdict and are skipped at file start', async () => {
        const T = 1000000;
        await writeFile(wirePath, line('stampless-start') + line('keep', T) + line('stampless-after-keep') + line('old', T - 5000) + line('stampless-after-old'));
        const s = await stat(wirePath);
        scanner = await createKimiWireScanner({
            wirePath,
            wireBaseline: { device: s.dev, inode: s.ino, offset: 0, acquisitionStartedAt: T },
            onEvent: (e) => events.push(e)
        });
        await scanner.flush();
        expect(events.map((e) => (e.input as any)[0].text)).toEqual(['keep', 'stampless-after-keep']);
    });

    it('does not replay moved historical records after an in-place rewrite', async () => {
        const T = 1000000;
        await writeFile(wirePath, line('hist', T - 5000) + line('mine', T + 100));
        const s = await stat(wirePath);
        const offset = s.size;
        await writeFile(wirePath, line('hist', T - 5000) + line('mine', T + 100) + line('new', T + 200));
        scanner = await createKimiWireScanner({
            wirePath,
            wireBaseline: { device: s.dev, inode: s.ino, offset, acquisitionStartedAt: T },
            onEvent: (e) => events.push(e)
        });
        await scanner.flush();
        expect(events.map((e) => (e.input as any)[0].text)).toEqual(['new']);
    });

    it('mirrors a new post-acquisition record once after the journal is truncated to empty', async () => {
        const T = 1000000;
        await writeFile(wirePath, line('old', T - 5000) + line('mine', T));
        const s = await stat(wirePath);
        scanner = await createKimiWireScanner({
            wirePath,
            wireBaseline: { device: s.dev, inode: s.ino, offset: s.size, acquisitionStartedAt: T },
            onEvent: (e) => events.push(e)
        });
        await scanner.flush();
        expect(events).toHaveLength(0);
        await writeFile(wirePath, '');
        await scanner.flush();
        expect(events).toHaveLength(0);
        await writeFile(wirePath, line('fresh', T + 100));
        await scanner.flush();
        expect(events.map((e) => (e.input as any)[0].text)).toEqual(['fresh']);
        await scanner.flush();
        expect(events).toHaveLength(1);
    });

    it('mirrors only post-acquisition records after a shortening below the observed offset', async () => {
        const T = 1000000;
        const pre = line('pre', T - 5000);
        // A long current-acquisition record so the observed offset stays well above the shortened size.
        const mine = line(`mine-${'x'.repeat(200)}`, T);
        await writeFile(wirePath, pre + mine);
        const s = await stat(wirePath);
        scanner = await createKimiWireScanner({
            wirePath,
            wireBaseline: { device: s.dev, inode: s.ino, offset: s.size, acquisitionStartedAt: T },
            onEvent: (e) => events.push(e)
        });
        await scanner.flush();
        expect(events).toHaveLength(0);
        const { truncate } = await import('node:fs/promises');
        // Shorten to the end of the pre-acquisition record (a complete line), below the observed offset.
        await truncate(wirePath, Buffer.byteLength(pre));
        await appendFile(wirePath, line('after', T + 100));
        await scanner.flush();
        expect(events.map((e) => (e.input as any)[0].text)).toEqual(['after']);
    });

    it('reads a replaced file from zero and lets the time filter alone decide', async () => {
        const T = 1000000;
        await writeFile(wirePath, line('old', T - 5000));
        const s = await stat(wirePath);
        const replacement = join(testDir, 'wire-replacement.jsonl');
        await writeFile(replacement, line('old', T - 5000) + line('new', T + 100));
        await rename(replacement, wirePath);
        const replaced = await stat(wirePath);
        expect(replaced.ino).not.toBe(s.ino);
        scanner = await createKimiWireScanner({
            wirePath,
            wireBaseline: { device: s.dev, inode: s.ino, offset: s.size, acquisitionStartedAt: T },
            onEvent: (e) => events.push(e)
        });
        await scanner.flush();
        expect(events.map((e) => (e.input as any)[0].text)).toEqual(['new']);
    });

    it('delivers a record split across scans after the observed offset once', async () => {
        const T = 1000000;
        await writeFile(wirePath, line('old', T - 5000));
        const s = await stat(wirePath);
        scanner = await createKimiWireScanner({
            wirePath,
            wireBaseline: { device: s.dev, inode: s.ino, offset: s.size, acquisitionStartedAt: T },
            onEvent: (e) => events.push(e)
        });
        await scanner.flush();
        expect(events).toHaveLength(0);
        const record = line('split', T + 100);
        const cut = Math.floor(record.length / 2);
        await appendFile(wirePath, record.slice(0, cut));
        await scanner.flush();
        expect(events).toHaveLength(0);
        await appendFile(wirePath, record.slice(cut));
        await scanner.flush();
        expect(events.map((e) => (e.input as any)[0].text)).toEqual(['split']);
        await scanner.flush();
        expect(events).toHaveLength(1);
    });
});
