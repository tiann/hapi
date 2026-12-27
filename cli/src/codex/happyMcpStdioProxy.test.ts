import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { runHappyMcpStdioProxy } from './happyMcpStdioProxy';

const tempDirs: string[] = [];

async function createTempSpec(spec: unknown): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'hapi-mcp-proxy-test-'));
    tempDirs.push(dir);
    const specPath = join(dir, 'spec.json');
    await writeFile(specPath, JSON.stringify(spec), 'utf8');
    return specPath;
}

afterEach(async () => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop();
        if (dir) {
            await rm(dir, { recursive: true, force: true });
        }
    }
});

function runProxySubprocess(
    args: string[],
    inputChunks: string[] = [],
    delayMsBetweenChunks = 25
): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
        const runnerCode = [
            "import { runHappyMcpStdioProxy } from './src/codex/happyMcpStdioProxy.ts';",
            `await runHappyMcpStdioProxy(${JSON.stringify(args)});`
        ].join('\n');

        const child = spawn('bun', ['-e', runnerCode], {
            cwd: join(import.meta.dirname, '..', '..'),
            env: { ...process.env },
            stdio: ['pipe', 'pipe', 'pipe']
        });

        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (chunk) => {
            stdout += chunk;
        });
        child.stderr.on('data', (chunk) => {
            stderr += chunk;
        });
        child.stdin.on('error', (error: NodeJS.ErrnoException) => {
            if (error.code !== 'EPIPE' && error.code !== 'ERR_STREAM_DESTROYED' && error.code !== 'ERR_STREAM_WRITE_AFTER_END') {
                reject(error);
            }
        });
        child.on('error', reject);

        let idx = 0;
        const sendNext = () => {
            if (idx >= inputChunks.length) {
                child.stdin.end();
                return;
            }
            const chunk = inputChunks[idx++];
            if (!child.stdin.destroyed && !child.stdin.writableEnded) {
                child.stdin.write(chunk);
            }
            setTimeout(sendNext, delayMsBetweenChunks);
        };

        if (inputChunks.length > 0) {
            setTimeout(sendNext, 15);
        } else {
            child.stdin.end();
        }

        child.on('close', (code) => {
            resolve({ code, stdout, stderr });
        });
    });
}

describe('runHappyMcpStdioProxy', () => {
    it('exits with code 2 when --spec is missing', async () => {
        const prevExitCode = process.exitCode;
        const stderrWrites: string[] = [];
        const origWrite = process.stderr.write.bind(process.stderr);
        process.stderr.write = ((chunk: unknown) => {
            stderrWrites.push(String(chunk));
            return true;
        }) as typeof process.stderr.write;

        try {
            await runHappyMcpStdioProxy([]);
            expect(process.exitCode).toBe(2);
            expect(stderrWrites.join('')).toContain('Missing --spec path');
        } finally {
            process.exitCode = prevExitCode;
            process.stderr.write = origWrite;
        }
    });

    it('exits with code 1 when --spec points to invalid JSON', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'hapi-mcp-proxy-invalid-'));
        tempDirs.push(dir);
        const specPath = join(dir, 'bad.json');
        await writeFile(specPath, '{not-json', 'utf8');

        const result = await runProxySubprocess(['--spec', specPath]);
        expect(result.code).toBe(1);
        expect(result.stderr).toContain('[hapi-mcp-proxy]');
    });

    it('forwards stdio round-trip to child MCP server and preserves exit code', async () => {
        const specPath = await createTempSpec({
            command: process.execPath,
            args: [
                '-e',
                [
                    "process.stdin.setEncoding('utf8');",
                    "process.stdin.on('data', (d) => {",
                    "  process.stdout.write('ECHO:' + d);",
                    "  process.stderr.write('ERR:' + d);",
                    "});",
                    "process.stdin.on('end', () => process.exit(7));"
                ].join('')
            ]
        });

        const result = await runProxySubprocess(['--spec', specPath], ['hello\n']);
        expect(result.code).toBe(7);
        expect(result.stdout).toContain('ECHO:hello\n');
        expect(result.stderr).toContain('ERR:hello\n');
    });

    it('settles cleanly with child exit code instead of crashing on EPIPE when child closes stdin early', async () => {
        const specPath = await createTempSpec({
            command: process.execPath,
            args: [
                '-e',
                [
                    'process.stdin.destroy();',
                    'setTimeout(() => process.exit(3), 20);'
                ].join('')
            ]
        });

        const chunks = Array.from({ length: 12 }, (_, i) => `${'x'.repeat(4096)}-${i}\n`);
        const result = await runProxySubprocess(['--spec', specPath], chunks, 10);
        expect(result.code).toBe(3);
        expect(result.stderr).not.toContain('EPIPE');
        expect(result.stderr).not.toContain('Unhandled');
    });

    it('handles child stdin EPIPE in-process under Node/Vitest without unhandled error', async () => {
        const specPath = await createTempSpec({
            command: process.execPath,
            args: [
                '-e',
                [
                    "const fs = require('node:fs');",
                    "process.stdout.write('READY\\n');",
                    'fs.closeSync(0);',
                    'setTimeout(() => process.exit(0), 200);'
                ].join('')
            ]
        });

        const prevExitCode = process.exitCode;
        const origStdoutWrite = process.stdout.write.bind(process.stdout);
        const origStderrWrite = process.stderr.write.bind(process.stderr);
        const stderrWrites: string[] = [];

        let ready = false;
        let fed = false;

        const feedPayload = () => {
            if (fed) return;
            fed = true;
            const payload = Buffer.from('{"jsonrpc":"2.0"}\n'.repeat(2048));
            process.stdin.emit('data', payload);
            process.stdin.emit('end');
        };

        process.stdout.write = ((chunk: unknown, ...args: unknown[]) => {
            const text = String(chunk);
            if (!ready && text.includes('READY')) {
                ready = true;
                queueMicrotask(feedPayload);
            }
            return (origStdoutWrite as (...a: unknown[]) => boolean)(chunk, ...args);
        }) as typeof process.stdout.write;

        process.stderr.write = ((chunk: unknown) => {
            stderrWrites.push(String(chunk));
            return true;
        }) as typeof process.stderr.write;

        try {
            await runHappyMcpStdioProxy(['--spec', specPath]);
            expect(process.exitCode).toBe(0);
            expect(stderrWrites.join('')).not.toContain('EPIPE');
            expect(stderrWrites.join('')).not.toContain('Unhandled');
        } finally {
            process.exitCode = prevExitCode;
            process.stdout.write = origStdoutWrite;
            process.stderr.write = origStderrWrite;
            process.stdin.resume();
        }
    });
});
