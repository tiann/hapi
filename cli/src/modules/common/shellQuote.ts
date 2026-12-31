/**
 * Shell quoting for command strings executed by agent hook runners.
 *
 * Shared by the hook settings generator and the agy PTY launcher, which both
 * need to embed a resolved CLI command (with arbitrary path/arg characters)
 * into a single shell command string.
 */

/** Quote a single argument so it survives `sh -c` word-splitting intact. */
export function shellQuote(value: string): string {
    if (value.length === 0) {
        return '""';
    }

    if (/^[A-Za-z0-9_\/:=-]+$/.test(value)) {
        return value;
    }

    return '"' + value.replace(/(["\\$`])/g, '\\$1') + '"';
}

/** Core CommandLineToArgvW-style escaping, shared by both quote variants below. */
function quoteWindowsArgv(value: string): string {
    if (value.length > 0 && !/[\s"&|<>^()]/.test(value)) return value;
    let result = '"';
    let backslashes = 0;
    for (const char of value) {
        if (char === '\\') {
            backslashes += 1;
        } else if (char === '"') {
            result += '\\'.repeat(backslashes * 2 + 1) + '"';
            backslashes = 0;
        } else {
            result += '\\'.repeat(backslashes) + char;
            backslashes = 0;
        }
    }
    return result + '\\'.repeat(backslashes * 2) + '"';
}

/**
 * Quote one argv element using the CommandLineToArgvW escaping convention.
 *
 * Duplicated (not imported) at cli/src/cursor/acpVerifyProbe.ts, which hub
 * also carries byte-for-byte at hub/src/cursor/acpVerifyProbe.ts — hub has
 * no existing import channel to this package. If this algorithm changes,
 * update those two copies too.
 */
export function windowsCommandQuote(value: string): string {
    // cmd.exe expands %VAR% even inside quotes, and may expand !VAR! when its
    // caller enables delayed expansion. There is no context-free escaping that
    // survives every cmd /c mode, so reject those uncommon path characters
    // instead of silently launching a different command. Appropriate here
    // because callers embed arbitrary hook COMMAND text; see
    // windowsWorkspacePathQuote for plain filesystem paths, where % and !
    // are ordinary and must not hard-fail the launch.
    if (/[%!\r\n]/.test(value)) {
        throw new Error('Windows hook command paths and arguments cannot contain %, !, CR, or LF');
    }
    return quoteWindowsArgv(value);
}

/**
 * Same escaping as windowsCommandQuote, but permits % and ! — valid in
 * ordinary Windows directory names (e.g. "100% done", "cool!app"). Rejecting
 * them, as windowsCommandQuote does for hook command text, would hard-fail
 * every Cursor ACP launch whose project lives under such a path; that is
 * strictly worse than the unchanged, pre-existing residual risk that cmd.exe
 * expands a genuinely paired %VAR% inside the path (that expansion happens
 * on the raw command line before this function's quoting is even relevant —
 * no escaping at this layer can defeat it; see shellQuote.test.ts's
 * win32-only round-trip test for a reproducible check of that risk, not
 * run in this repo's CI). CR/LF are still rejected: not valid in real
 * Windows paths, and worth closing as an injection vector for free.
 *
 * SCOPE: this closes the common case (spaces, ordinary punctuation) for the
 * agent CLI, which `getAgentLaunchCommand`/`executableCandidates` resolve to
 * a bare name on Windows — almost certainly `agent.cmd`, an npm-style shim,
 * since that's the only reason this call site needs `shell: true` at all
 * (CreateProcess can't launch .cmd/.bat directly; Node requires shell:true
 * for it post-CVE-2024-27980). It does NOT claim universal safety: per
 * Flatt Security's "BatBadBut" disclosure (the basis for CVE-2024-27980 and
 * its incomplete-fix follow-up CVE-2024-36138, affecting every language
 * runtime's child-process APIs, not just Node's), arguments to a batch file
 * on Windows "sometimes cannot be unambiguously escaped" — there is no
 * context-free algorithm that is airtight for every possible input, which
 * is exactly what windowsCommandQuote's own comment already says for its
 * narrower use case. This is a published, unsolved property of invoking
 * .cmd/.bat files via CreateProcess, not a gap specific to this function.
 * Before this PR, `--worktree`/`--add-dir` already carried unquoted
 * exposure to the same class of risk for a larger character set and zero
 * mitigation — this is a net improvement, not new or worse exposure.
 *
 * Duplicated (not imported) at cli/src/cursor/acpVerifyProbe.ts / hub's
 * byte-identical copy — see windowsCommandQuote's doc comment above.
 */
export function windowsWorkspacePathQuote(value: string): string {
    if (/[\r\n]/.test(value)) {
        throw new Error('Windows workspace path cannot contain CR or LF');
    }
    return quoteWindowsArgv(value);
}

/** Quote each part for AGY's documented `sh -c` / `cmd /c` hook runner. */
export function shellJoin(parts: string[], platform: NodeJS.Platform = process.platform): string {
    const quote = platform === 'win32' ? windowsCommandQuote : shellQuote;
    return parts.map(quote).join(' ');
}
