import type { AcpStderrError } from './AcpStdioTransport';

export function matchesAcpRetryBackoff(text: string): boolean {
    return text.toLowerCase().includes('retrying in');
}

export function matchesAcpHttp2Cancel(text: string): boolean {
    const lower = text.toLowerCase();
    return lower.includes('http/2') && (lower.includes('cancel') || lower.includes('0x8'));
}

/** A Chromium base-logging line, as printed by an agent CLI that ships inside an
 * Electron app: `[pid:tid:MMDD/HHMMSS.uuuuuu:LEVEL:file.cc(line)] message` (the
 * pid:tid pair is present in some builds only). On macOS such a CLI prints
 * `codesign_util.cc … SecCodeCheckValidity: Error Domain=…` every time it starts. */
const CHROMIUM_LOG_LINE = /^\[(?:\d+:\d+:)?\d{4}\/\d{6}\.\d+:[A-Z0-9]+:[^\]]+\]/;
/** The same line still arriving: everything up to the level is there, the rest
 * has not been read yet. */
const CHROMIUM_LOG_LINE_START = /^\[(?:\d+:\d+:)?\d{4}\/\d{6}\.\d+:[A-Z0-9]*:?[^\]]*$/;

/** A line that is the word and nothing else. Whatever explains it comes on the
 * next lines, which match no keyword rule — so the line says nothing, and tools
 * or MCP kernels writing to the inherited stderr leave one in the conversation.
 * Terminal color sequences around the word do not change that. */
const BARE_ERROR_LINE = /^error:\s*$/i;
const COLOR_SEQUENCE = /\x1b\[[0-9;]*m/g;

/**
 * True for a Chromium framework log line — runtime noise from the agent's own
 * packaging, not something the agent reports: nothing in the conversation can
 * act on it, and one arrives at every child start. Fragments of such a line
 * count as well, or the level word alone would surface as an error.
 */
export function matchesChromiumLogLine(text: string): boolean {
    return CHROMIUM_LOG_LINE.test(text) || CHROMIUM_LOG_LINE_START.test(text);
}

/**
 * True for stderr that carries no report from the agent: a Chromium framework
 * log line, or a bare `Error:`. Judged by the shape of the line only — never by
 * what it says or by repetition, which has hidden real errors before.
 */
export function isNoiseStderrLine(text: string): boolean {
    return matchesChromiumLogLine(text) || BARE_ERROR_LINE.test(text.replace(COLOR_SEQUENCE, ''));
}

export function isAcpStallStderrError(error: AcpStderrError): boolean {
    if (error.type === 'rate_limit' || error.type === 'quota_exceeded') {
        return true;
    }

    const text = `${error.message}\n${error.raw}`;
    return matchesAcpRetryBackoff(text) || matchesAcpHttp2Cancel(text);
}
