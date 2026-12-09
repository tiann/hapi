import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendFile, mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { convertKimiWireEvent, createKimiWireScanner, type KimiWireScanner } from './kimiWireScanner';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const hashPrefix = (content: string): string => createHash('sha256').update(content).digest('hex');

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

        await wait(300);
        expect(events).toHaveLength(0);

        await appendFile(
            wirePath,
            JSON.stringify({
                type: 'context.append_loop_event',
                event: { type: 'content.part', uuid: 'u1', part: { type: 'text', text: 'new answer' } }
            }) + '\n'
        );

        await wait(700);
        expect(events).toHaveLength(1);
        expect(events[0]?.type).toBe('context.append_loop_event');
    });

    it('forwards events after a baseline offset without replaying older lines', async () => {
        const oldLine = JSON.stringify({
            type: 'turn.prompt',
            input: [{ type: 'text', text: 'old' }],
            origin: { kind: 'user' }
        }) + '\n';
        const newLine = JSON.stringify({
            type: 'turn.prompt',
            input: [{ type: 'text', text: 'confirming prompt' }],
            origin: { kind: 'user' }
        }) + '\n';
        await writeFile(wirePath, oldLine + newLine);
        const fileStats = await stat(wirePath);

        scanner = await createKimiWireScanner({
            wirePath,
            wireBaseline: {
                device: fileStats.dev,
                inode: fileStats.ino,
                offset: Buffer.byteLength(oldLine),
                prefixHash: hashPrefix(oldLine)
            },
            onEvent: (event) => events.push(event)
        });

        await wait(300);
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({
            type: 'turn.prompt',
            input: [{ type: 'text', text: 'confirming prompt' }]
        });
        await wait(300);
        expect(events).toHaveLength(1);
    });

    it('resumes a migrated journal at its end without replaying its kept turns', async () => {
        const keptRecords = [
            JSON.stringify({ type: 'turn.prompt', input: [{ type: 'text', text: 'old prompt' }], origin: { kind: 'user' } }),
            JSON.stringify({
                type: 'context.append_loop_event',
                event: { type: 'content.part', uuid: 'old-answer', part: { type: 'text', text: 'old answer' } }
            }),
            JSON.stringify({
                type: 'context.append_loop_event',
                event: { type: 'step.end', uuid: 'old-step', usage: { inputOther: 10, output: 5, inputCacheRead: 0, inputCacheCreation: 0 } }
            })
        ];
        const original = [
            JSON.stringify({ type: 'metadata', protocol_version: '1.4', created_at: 1 }),
            ...keptRecords
        ].join('\n') + '\n';
        await writeFile(wirePath, original);
        const baselineStats = await stat(wirePath);
        const baseline = {
            device: baselineStats.dev,
            inode: baselineStats.ino,
            offset: baselineStats.size,
            prefixHash: hashPrefix(original)
        };

        // kimi-code 2.9.1 rewrites a 1.4 journal to 1.5 when the session is
        // restored: the metadata record changes, while the prompts and replies
        // hapi already mirrored stay.
        const migrated = [
            JSON.stringify({ type: 'metadata', protocol_version: '1.5', created_at: 1, format: 'v2' }),
            ...keptRecords
        ].join('\n') + '\n';
        await writeFile(wirePath, migrated);
        expect((await stat(wirePath)).ino).toBe(baseline.inode);

        scanner = await createKimiWireScanner({
            wirePath,
            wireBaseline: baseline,
            onEvent: (event) => events.push(event)
        });
        await wait(300);

        // The historical boundary cannot be established, so the scanner
        // resumes at the migrated journal's end instead of replaying it.
        expect(events).toHaveLength(0);

        const newTurn = [
            JSON.stringify({ type: 'turn.prompt', input: [{ type: 'text', text: 'new prompt' }], origin: { kind: 'user' } }),
            JSON.stringify({
                type: 'context.append_loop_event',
                event: { type: 'content.part', uuid: 'new-answer', part: { type: 'text', text: 'new answer' } }
            }),
            JSON.stringify({
                type: 'context.append_loop_event',
                event: { type: 'step.end', uuid: 'new-step', usage: { inputOther: 20, output: 7, inputCacheRead: 0, inputCacheCreation: 0 } }
            })
        ].join('\n') + '\n';
        await appendFile(wirePath, newTurn);
        await wait(700);

        expect(events).toHaveLength(3);
        expect(events[0]).toMatchObject({ type: 'turn.prompt', input: [{ type: 'text', text: 'new prompt' }] });
        expect(events[1]).toMatchObject({
            type: 'context.append_loop_event',
            event: { type: 'content.part', part: { type: 'text', text: 'new answer' } }
        });
        expect(events[2]).toMatchObject({
            type: 'context.append_loop_event',
            event: { type: 'step.end', usage: { inputOther: 20, output: 7 } }
        });
    });

    it('skips the copied prefix when a replaced wire file keeps the prelaunch records', async () => {
        const firstLine = JSON.stringify({
            type: 'turn.prompt',
            input: [{ type: 'text', text: 'first resumed turn' }],
            origin: { kind: 'user' }
        }) + '\n';
        const secondLine = JSON.stringify({
            type: 'turn.prompt',
            input: [{ type: 'text', text: 'second resumed turn' }],
            origin: { kind: 'user' }
        }) + '\n';
        await writeFile(wirePath, firstLine);
        const baselineStats = await stat(wirePath);
        const baseline = {
            device: baselineStats.dev,
            inode: baselineStats.ino,
            offset: baselineStats.size,
            prefixHash: hashPrefix(firstLine)
        };

        // kimi-code replaces the journal before hapi attaches the scanner and
        // copies the prelaunch records into it.
        const replacementPath = join(testDir, 'wire-replacement.jsonl');
        await writeFile(replacementPath, firstLine + secondLine);
        await rename(replacementPath, wirePath);

        const replacedStats = await stat(wirePath);
        expect(replacedStats.size).toBeGreaterThanOrEqual(baseline.offset);
        expect(replacedStats.ino).not.toBe(baseline.inode);

        scanner = await createKimiWireScanner({
            wirePath,
            wireBaseline: baseline,
            onEvent: (event) => events.push(event)
        });

        await wait(300);
        // The copied prompt belongs to the resumed conversation already; only
        // the new turn is forwarded.
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({
            type: 'turn.prompt',
            input: [{ type: 'text', text: 'second resumed turn' }]
        });
    });

    it('resumes a replaced wire file at its end when the baseline prefix is gone', async () => {
        const firstLine = JSON.stringify({
            type: 'turn.prompt',
            input: [{ type: 'text', text: 'first resumed turn' }],
            origin: { kind: 'user' }
        }) + '\n';
        const newLine = JSON.stringify({
            type: 'turn.prompt',
            input: [{ type: 'text', text: 'new conversation' }],
            origin: { kind: 'user' }
        }) + '\n';
        await writeFile(wirePath, firstLine);
        const baselineStats = await stat(wirePath);
        const baseline = {
            device: baselineStats.dev,
            inode: baselineStats.ino,
            offset: baselineStats.size,
            prefixHash: hashPrefix(firstLine)
        };

        // The replacement does not carry the captured prefix, so hapi cannot
        // tell which of its records were already mirrored.
        const replacementPath = join(testDir, 'wire-replacement.jsonl');
        await writeFile(replacementPath, newLine);
        await rename(replacementPath, wirePath);

        scanner = await createKimiWireScanner({
            wirePath,
            wireBaseline: baseline,
            onEvent: (event) => events.push(event)
        });

        await wait(300);
        expect(events).toHaveLength(0);

        await appendFile(
            wirePath,
            JSON.stringify({
                type: 'turn.prompt',
                input: [{ type: 'text', text: 'after replacement' }],
                origin: { kind: 'user' }
            }) + '\n'
        );
        await wait(700);
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({
            type: 'turn.prompt',
            input: [{ type: 'text', text: 'after replacement' }]
        });
    });

    it('resumes an in-place rewritten journal at its end and emits only later appends', async () => {
        const oldLine = JSON.stringify({
            type: 'turn.prompt',
            input: [{ type: 'text', text: 'old resumed turn' }],
            origin: { kind: 'user' }
        }) + '\n';
        await writeFile(wirePath, oldLine);
        const baselineStats = await stat(wirePath);
        const baseline = {
            device: baselineStats.dev,
            inode: baselineStats.ino,
            offset: baselineStats.size,
            prefixHash: hashPrefix(oldLine)
        };

        // kimi-code can rewrite the journal in place before the first poll:
        // the inode survives and the new journal reaches at least the old size.
        const rewritten = [
            JSON.stringify({ type: 'turn.prompt', input: [{ type: 'text', text: 'rewritten prompt' }], origin: { kind: 'user' } }),
            JSON.stringify({ type: 'turn.prompt', input: [{ type: 'text', text: 'rewritten answer' }], origin: { kind: 'user' } })
        ].join('\n') + '\n';
        await writeFile(wirePath, rewritten);
        const rewrittenStats = await stat(wirePath);
        expect(rewrittenStats.ino).toBe(baseline.inode);
        expect(rewrittenStats.size).toBeGreaterThanOrEqual(baseline.offset);

        scanner = await createKimiWireScanner({
            wirePath,
            wireBaseline: baseline,
            onEvent: (event) => events.push(event)
        });
        await wait(300);

        // The captured prefix is gone, so the rewritten records cannot be told
        // apart from already mirrored ones; the journal resumes at its end.
        expect(events).toHaveLength(0);

        await appendFile(
            wirePath,
            JSON.stringify({
                type: 'turn.prompt',
                input: [{ type: 'text', text: 'appended after rewrite' }],
                origin: { kind: 'user' }
            }) + '\n'
        );
        await wait(700);
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ type: 'turn.prompt', input: [{ type: 'text', text: 'appended after rewrite' }] });
    });

    it('handles lines split across reads', async () => {
        await writeFile(wirePath, '');
        scanner = await createKimiWireScanner({
            wirePath,
            onEvent: (event) => events.push(event)
        });

        const line = JSON.stringify({ type: 'turn.prompt', input: [{ type: 'text', text: 'hi' }], origin: { kind: 'user' } });
        await appendFile(wirePath, line.slice(0, 30));
        await wait(300);
        expect(events).toHaveLength(0);

        await appendFile(wirePath, line.slice(30) + '\n');
        await wait(700);
        expect(events).toHaveLength(1);
        expect(events[0]?.type).toBe('turn.prompt');
    });
});
