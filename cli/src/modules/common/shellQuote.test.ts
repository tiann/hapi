import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { shellJoin, windowsCommandQuote, windowsWorkspacePathQuote } from './shellQuote';

describe('Windows hook command quoting', () => {
    it('quotes executable paths with spaces for cmd /c', () => {
        expect(shellJoin(['C:\\Program Files\\HAPI\\hapi.exe', 'hook-forwarder'], 'win32'))
            .toBe('"C:\\Program Files\\HAPI\\hapi.exe" hook-forwarder');
    });

    it('preserves trailing backslashes and embedded quotes', () => {
        expect(windowsCommandQuote('C:\\path with space\\')).toBe('"C:\\path with space\\\\"');
        expect(windowsCommandQuote('say"hi')).toBe('"say\\"hi"');
    });

    it('fails closed for cmd expansions that cannot be safely quoted', () => {
        expect(() => windowsCommandQuote('C:\\Users\\%USERNAME%\\hapi.exe')).toThrow();
        expect(() => windowsCommandQuote('C:\\Users\\name!\\hapi.exe')).toThrow();
    });

    it.runIf(process.platform === 'win32')('round-trips argv through the documented cmd /c hook shell', () => {
        const script = 'process.stdout.write(JSON.stringify(process.argv.slice(1)))';
        const expected = ['space & paren()', 'embedded"quote', 'trailing\\'];
        const command = shellJoin([process.execPath, '-e', script, ...expected], 'win32');
        const output = execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', command], {
            encoding: 'utf8'
        });
        expect(JSON.parse(output)).toEqual(expected);
    });
});

describe('Windows workspace path quoting (tiann/hapi#3011 review follow-up)', () => {
    it('quotes paths with spaces, like windowsCommandQuote', () => {
        expect(windowsWorkspacePathQuote('C:\\path with space\\')).toBe('"C:\\path with space\\\\"');
    });

    it('allows % and ! — ordinary in real Windows directory names, unlike windowsCommandQuote', () => {
        expect(windowsWorkspacePathQuote('C:\\Users\\%USERNAME%\\project')).toBe(
            'C:\\Users\\%USERNAME%\\project'
        );
        expect(windowsWorkspacePathQuote('C:\\Users\\name!\\project')).toBe('C:\\Users\\name!\\project');
    });

    it('still rejects CR/LF', () => {
        expect(() => windowsWorkspacePathQuote('C:\\Users\\proj\r\nect')).toThrow();
    });

    // windowsWorkspacePathQuote's escaping handles backslashes/embedded
    // quotes per CommandLineToArgvW — how the final process's argv gets
    // tokenized. It does nothing about %VAR% substitution, which cmd.exe
    // performs on the raw command line BEFORE that tokenization, quotes or
    // not; the two layers are independent, and nothing at this layer can
    // defeat the first one (see windowsCommandQuote's own comment above).
    // NOT A GATE — DOES NOT RUN IN THIS REPO'S CI. Every job here besides
    // windows-codex-mcp runs on ubuntu-latest, so `it.runIf(win32)` always
    // evaluates false and this is always skipped; windows-codex-mcp itself
    // runs exactly one unrelated file (see .github/workflows/test.yml), so
    // this specific assertion has never executed anywhere (confirmed:
    // tiann/hapi#3015, which widens the question — 29 test files in this
    // repo gate on win32 the same way). A skip here reads as "covered" in a
    // green run; it is a message for a human who runs it by hand on real
    // Windows, not evidence. A %VAR%-shaped substring round-tripping
    // unchanged would mean cmd.exe no longer expands it; a mismatch
    // confirms the risk.
    it.runIf(process.platform === 'win32')('a %ENVVAR%-shaped path segment round-trips through cmd.exe unchanged, or this is a live injection risk', () => {
        // DEFINE the probe variable, not leave it unset: at the cmd.exe
        // COMMAND-LINE parsing stage (this spawn's layer — as opposed to
        // inside a running .bat/.cmd file's own body), an UNDEFINED %VAR%
        // is left as literal text and never substituted — proven by
        // spawning with it unset silently tests nothing, since that
        // no-op outcome round-trips correctly regardless of whether this
        // quoting is safe. A path segment that happens to match a REAL,
        // DEFINED variable name is the actual risk: it substitutes to that
        // variable's value, silently corrupting the workspace path.
        const script = 'process.stdout.write(JSON.stringify(process.argv.slice(1)))';
        const probeVar = 'HAPI_SHELLQUOTE_PROBE_3011';
        const literalPath = `C:\\Users\\hapi\\%${probeVar}%\\project`;
        const command = `${shellJoin([process.execPath, '-e', script], 'win32')} ${windowsWorkspacePathQuote(literalPath)}`;
        const output = execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', command], {
            encoding: 'utf8',
            env: { ...process.env, [probeVar]: 'SUBSTITUTED' }
        });
        expect(JSON.parse(output)).toEqual([literalPath]);
    });
});
