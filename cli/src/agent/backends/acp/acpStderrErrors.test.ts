import { describe, expect, it } from 'vitest';
import {
    isAcpStallStderrError,
    isNoiseStderrLine,
    matchesAcpHttp2Cancel,
    matchesAcpRetryBackoff,
    matchesChromiumLogLine
} from './acpStderrErrors';
import type { AcpStderrError } from './AcpStdioTransport';

function makeError(partial: Partial<AcpStderrError> & Pick<AcpStderrError, 'type' | 'message'>): AcpStderrError {
    return {
        raw: partial.raw ?? partial.message,
        ...partial
    };
}

describe('acpStderrErrors', () => {
    it('detects quota and rate-limit stderr classes as stall errors', () => {
        expect(isAcpStallStderrError(makeError({
            type: 'quota_exceeded',
            message: 'API quota exceeded.'
        }))).toBe(true);
        expect(isAcpStallStderrError(makeError({
            type: 'rate_limit',
            message: 'Rate limit exceeded.'
        }))).toBe(true);
    });

    it('detects OpenCode retry backoff text as a stall error', () => {
        expect(matchesAcpRetryBackoff('provider unavailable, retrying in 30s')).toBe(true);
        expect(isAcpStallStderrError(makeError({
            type: 'unknown',
            message: 'provider unavailable, retrying in 30s'
        }))).toBe(true);
    });

    it('detects HTTP/2 cancel errors as stall errors', () => {
        const message = 'Error: T: [canceled] http/2 stream closed with error code CANCEL (0x8)';
        expect(matchesAcpHttp2Cancel(message)).toBe(true);
        expect(isAcpStallStderrError(makeError({
            type: 'unknown',
            message
        }))).toBe(true);
    });

    it('does not treat unrelated stderr as stall errors', () => {
        expect(isAcpStallStderrError(makeError({
            type: 'authentication',
            message: 'Authentication failed.'
        }))).toBe(false);
    });

    it('recognizes Chromium framework log lines', () => {
        // What an Electron-bundled agent CLI prints on macOS at every start.
        const codeSign = '[1205/133553.123456:ERROR:electron/shell/common/mac/codesign_util.cc(87)] ' +
            'SecCodeCheckValidity: Error Domain=NSOSStatusErrorDomain Code=-67054 "(null)" (-67054)';
        expect(matchesChromiumLogLine(codeSign)).toBe(true);
        // Builds that prefix the process and thread id.
        expect(matchesChromiumLogLine('[72341:72343:1205/133553.123456:WARNING:gpu_init.cc(123)] some warning')).toBe(true);
        // Console messages and verbose levels.
        expect(matchesChromiumLogLine('[1205/133553.123456:INFO:CONSOLE(12)] "Failed to load resource", source: x (1)')).toBe(true);
        expect(matchesChromiumLogLine('[1205/133553.123456:VERBOSE2:foo.cc(9)] hi')).toBe(true);
        // The same line while it is still being written.
        expect(matchesChromiumLogLine('[1205/133553.123456:ERRO')).toBe(true);
        expect(matchesChromiumLogLine('[1205/133553.123456:')).toBe(true);
        expect(matchesChromiumLogLine('[1205/133553.123456:ERROR:electron/shell/common/mac/codesig')).toBe(true);
    });

    it('sees noise in Chromium log lines and in a bare Error:, nothing else', () => {
        const chromium = '[72341:72343:1205/133553.123456:ERROR:electron/shell/common/mac/codesign_util.cc:149] ' +
            'SecCodeCheckValidity: Error Domain=NSOSStatusErrorDomain Code=-67054 "(null)" (-67054)';
        expect(isNoiseStderrLine(chromium)).toBe(true);
        expect(isNoiseStderrLine('[72341:72343:1205/133553.123456:ERRO')).toBe(true);
        // the word alone, in either case, with or without trailing blanks
        expect(isNoiseStderrLine('Error:')).toBe(true);
        expect(isNoiseStderrLine('error: ')).toBe(true);
        // the same word in terminal colors
        expect(isNoiseStderrLine('\x1b[31mError:\x1b[0m')).toBe(true);
        expect(isNoiseStderrLine('\x1b[31mError: \x1b[39m')).toBe(true);
        // the same word with a message is a report
        expect(isNoiseStderrLine('Error: url is not supported for stdio')).toBe(false);
        expect(isNoiseStderrLine('Error: 404 {"type":"error"}')).toBe(false);
        expect(isNoiseStderrLine('TypeError:')).toBe(false);
        expect(isNoiseStderrLine('\x1b[31mError: \x1b[39m something went wrong\x1b[0m')).toBe(false);
    });

    it('does not mistake an agent error for a Chromium log line', () => {
        for (const text of [
            'Error: url is not supported for stdio',
            'Cannot use this model: stale-id',
            'unexpected error',
            '[ERROR] model not found',
            '[dsh] error: authentication failed',
            'Error: [1205/133553.123456:ERROR:x.cc(1)] quoted inside a real error'
        ]) {
            expect(matchesChromiumLogLine(text)).toBe(false);
        }
    });

    it('does not take other bracketed lines for Chromium log lines', () => {
        // wrong digit counts, a date that is not MMDD/HHMMSS.uuuuuu
        for (const text of [
            '[13/133553.123456:ERROR:x.cc:1] y',
            '[1205/1335.123456:ERROR:x.cc:1] y',
            '[2026/1205133553.123456:ERROR:x.cc:1] y',
            '[1205/133553:ERROR:x.cc:1] y'
        ]) {
            expect(matchesChromiumLogLine(text)).toBe(false);
        }
    });
});
