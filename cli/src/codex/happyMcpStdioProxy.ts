/**
 * HAPI-owned stdio-to-stdio proxy for external Codex MCP servers.
 *
 * This command is intentionally internal. It lets the compiled HAPI binary
 * bridge Windows command shims without requiring a separate Node runtime.
 */

import { execFileSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import spawn from 'cross-spawn';
import { windowsSystemTool } from '@/utils/windowsSystemTools';

type StdioProxySpec = {
    command: string;
    args: string[];
    cwd?: string;
};

function parseSpecPath(argv: string[]): string | null {
    const index = argv.indexOf('--spec');
    const value = index >= 0 ? argv[index + 1] : undefined;
    return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function parseSpec(value: unknown): StdioProxySpec {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('MCP proxy spec must be an object');
    }

    const record = value as Record<string, unknown>;
    if (typeof record.command !== 'string' || record.command.trim().length === 0) {
        throw new Error('MCP proxy spec command must be a non-empty string');
    }
    if (!Array.isArray(record.args) || record.args.some((arg) => typeof arg !== 'string')) {
        throw new Error('MCP proxy spec args must be an array of strings');
    }
    if (record.cwd !== undefined && typeof record.cwd !== 'string') {
        throw new Error('MCP proxy spec cwd must be a string');
    }

    return {
        command: record.command,
        args: record.args,
        ...(typeof record.cwd === 'string' ? { cwd: record.cwd } : {})
    };
}

function resolveWindowsCommand(command: string): string {
    if (process.platform !== 'win32' || /[\\/]/.test(command) || /\.(exe|cmd|bat)$/i.test(command)) {
        return command;
    }

    try {
        const entries = execFileSync(windowsSystemTool('where'), [command], {
            encoding: 'utf8',
            windowsHide: true
        })
            .split(/\r?\n/)
            .map((entry) => entry.trim())
            .filter(Boolean);
        return entries.find((entry) => /\.(exe|cmd|bat)$/i.test(entry)) ?? entries[0] ?? command;
    } catch {
        return command;
    }
}

const IGNORABLE_STREAM_ERROR_CODES = new Set([
    'EPIPE',
    'EOF',
    'ERR_STREAM_DESTROYED',
    'ERR_STREAM_WRITE_AFTER_END'
]);

function isIgnorableStreamError(error: unknown): boolean {
    if (!error || typeof error !== 'object') {
        return false;
    }
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' && IGNORABLE_STREAM_ERROR_CODES.has(code);
}

function canWriteStream(stream: { writable?: boolean; destroyed: boolean; writableEnded: boolean }): boolean {
    return stream.writable !== false && !stream.destroyed && !stream.writableEnded;
}

export async function runHappyMcpStdioProxy(argv: string[]): Promise<void> {
    const specPath = parseSpecPath(argv);
    if (!specPath) {
        process.stderr.write('[hapi-mcp-proxy] Missing --spec path\n');
        process.exitCode = 2;
        return;
    }

    const pendingInput: Buffer[] = [];
    let child: ChildProcessWithoutNullStreams | null = null;
    let childReady = false;
    let inputEnded = false;
    let settled = false;

    let pendingStdoutWrites = 0;
    let proxyFinished = false;
    let detachScheduled = false;

    const scheduleDetachStdoutError = () => {
        if (!proxyFinished || pendingStdoutWrites > 0 || detachScheduled) {
            return;
        }
        detachScheduled = true;
        const timer = setImmediate(() => {
            detachScheduled = false;
            if (proxyFinished && pendingStdoutWrites === 0) {
                process.stdout.off('error', handleStdoutError);
            }
        });
        timer.unref?.();
    };

    const handleStdoutError = (error: Error) => {
        if (!isIgnorableStreamError(error)) {
            process.stderr.write(`[hapi-mcp-proxy] stdout error: ${error.message}\n`);
        }
        if (proxyFinished && (process.stdout.destroyed || process.stdout.writableEnded || pendingStdoutWrites === 0)) {
            scheduleDetachStdoutError();
        }
    };
    process.stdout.on('error', handleStdoutError);

    const forwardInput = (chunk: Buffer | Uint8Array) => {
        const data = Buffer.from(chunk);
        if (!child || !childReady) {
            pendingInput.push(data);
            return;
        }
        if (canWriteStream(child.stdin)) {
            child.stdin.write(data);
        }
    };
    const endChildInput = () => {
        inputEnded = true;
        if (childReady && child && canWriteStream(child.stdin)) {
            child.stdin.end();
        }
    };
    const forwardSignal = () => {
        if (child && !child.killed) {
            child.kill();
        }
    };

    process.stdin.on('data', forwardInput);
    process.stdin.on('end', endChildInput);
    process.once('SIGTERM', forwardSignal);
    process.once('SIGINT', forwardSignal);

        let childStdin: ChildProcessWithoutNullStreams['stdin'] | null = null;
        let childStdout: ChildProcessWithoutNullStreams['stdout'] | null = null;
        let childStderr: ChildProcessWithoutNullStreams['stderr'] | null = null;
        let handleChildStdinError: ((error: Error) => void) | null = null;
        let handleChildStdoutData: ((chunk: Buffer | Uint8Array) => void) | null = null;
        let handleChildStderrData: ((chunk: Buffer | Uint8Array) => void) | null = null;
        let handleChildError: ((error: Error) => void) | null = null;
        let handleChildClose: ((code: number | null) => void) | null = null;

        try {
            const spec = parseSpec(JSON.parse(await readFile(specPath, 'utf8')));
            const command = resolveWindowsCommand(spec.command);
            child = spawn(command, spec.args, {
                cwd: spec.cwd ?? process.cwd(),
                env: { ...process.env },
                stdio: ['pipe', 'pipe', 'pipe'],
                windowsHide: process.platform === 'win32'
            }) as unknown as ChildProcessWithoutNullStreams;
            childStdin = child.stdin;
            childStdout = child.stdout;
            childStderr = child.stderr;

            handleChildStdinError = (error: Error) => {
                if (!isIgnorableStreamError(error)) {
                    process.stderr.write(`[hapi-mcp-proxy] child stdin error: ${error.message}\n`);
                }
            };
            handleChildStdoutData = (chunk: Buffer | Uint8Array) => {
                if (canWriteStream(process.stdout)) {
                    pendingStdoutWrites += 1;
                    let settledWrite = false;
                    const onWriteComplete = () => {
                        if (settledWrite) {
                            return;
                        }
                        settledWrite = true;
                        pendingStdoutWrites = Math.max(0, pendingStdoutWrites - 1);
                        scheduleDetachStdoutError();
                    };
                    process.stdout.write(chunk, onWriteComplete);
                }
            };
            handleChildStderrData = (chunk: Buffer | Uint8Array) => {
                process.stderr.write(chunk);
            };

            childStdin.on('error', handleChildStdinError);
            childStdout.on('data', handleChildStdoutData);
            childStderr.on('data', handleChildStderrData);
            child.once('spawn', () => {
                childReady = true;
                for (const chunk of pendingInput) {
                    forwardInput(chunk);
                }
                pendingInput.length = 0;
                if (inputEnded) {
                    endChildInput();
                }
            });

            await new Promise<void>((resolve) => {
                const finish = (code: number) => {
                    if (settled) {
                        return;
                    }
                    settled = true;
                    process.exitCode = code;
                    resolve();
                };
                handleChildError = (error: Error) => {
                    process.stderr.write(`[hapi-mcp-proxy] ${error.message}\n`);
                    finish(1);
                };
                handleChildClose = (code: number | null) => {
                    finish(typeof code === 'number' ? code : 1);
                };
                child?.on('error', handleChildError);
                child?.on('close', handleChildClose);
            });
        } catch (error) {
            process.stderr.write(`[hapi-mcp-proxy] ${error instanceof Error ? error.message : String(error)}\n`);
            process.exitCode = 1;
        } finally {
            if (childStdin && handleChildStdinError) {
                childStdin.off('error', handleChildStdinError);
            }
            if (childStdout && handleChildStdoutData) {
                childStdout.off('data', handleChildStdoutData);
            }
            if (childStderr && handleChildStderrData) {
                childStderr.off('data', handleChildStderrData);
            }
            if (child && handleChildError) {
                child.off('error', handleChildError);
            }
            if (child && handleChildClose) {
                child.off('close', handleChildClose);
            }
            process.stdin.off('data', forwardInput);
            process.stdin.off('end', endChildInput);
            process.off('SIGTERM', forwardSignal);
            process.off('SIGINT', forwardSignal);
            process.stdin.pause();
            proxyFinished = true;
            scheduleDetachStdoutError();
        }
}
