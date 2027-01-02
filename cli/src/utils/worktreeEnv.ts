import { execFileSync } from 'node:child_process';
import { lstatSync, realpathSync, statSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { resolveExecutable } from '@/agent/agentLaunchCommand';
import type { WorktreeInfo } from '@/runner/worktree';
import { logger } from '@/ui/logger';
import { getInvokedCwd } from '@/utils/invokedCwd';

export function readWorktreeEnv(): WorktreeInfo | null {
    return readWorktreeFromEnv() ?? readWorktreeFromGit();
}

/**
 * The repo identity for `dir` — git's own common directory, resolved
 * against `dir` itself rather than this process's own invoked cwd. For a
 * directory that didn't invoke this process — an attached Codex thread's
 * own cwd, for example — that's the only authoritative way to know what
 * repository it actually belongs to: borrowing the invoking process's own
 * context can describe an unrelated repo entirely.
 *
 * Deliberately does not ask "is `dir` a linked worktree" at all, and does
 * not try to locate a *working directory* to use as the basis — both of
 * those were an earlier, rejected shape. Confirmed by direct repro against
 * two real, previously-reported sessions of the same repo (one with no
 * worktree metadata, one a linked worktree): git's own `--git-common-dir`
 * returns byte-identical values whether queried from the primary checkout
 * or any linked worktree of it, which is exactly the stable, repo-scoped
 * identity this needs, with nothing to guess. Realpathing `dir` itself
 * instead for the primary case — the first, rejected version of this fix —
 * produces a *different* value one path segment short of the worktree
 * case's answer (missing the trailing `.git`), so it fixed every synthetic
 * fixture while leaving the originally-reported bug exactly as broken;
 * caught only by checking the real reported pair, not more fixtures.
 *
 * The returned value is a real, existing directory (git's own metadata
 * store), but it is not a project directory a human would recognize —
 * callers must never display it, only compare it.
 *
 * Runs with a minimal env (only what git itself needs — see
 * minimalGitEnv()) so an inherited GIT_DIR/GIT_WORK_TREE/etc. from this
 * process's own invocation can't redirect the probe at a different
 * repository than `dir`.
 *
 * Returns three distinct states, though the caller (resolveProjectCanonicalKey)
 * now omits the key on either kind of "no identity" result — see that
 * function's own doc comment for why a fallback for the `null` case was
 * tried and reverted. The states are kept distinct here anyway, because
 * they still mean different things internally (see runCanonicalKeyProbe's
 * logging below): `null` means `dir` is genuinely, permanently not part
 * of any git repository — no `.git` entry anywhere above it on disk —
 * which is the common, unremarkable, expected case for most working
 * directories and not worth logging. `undefined` means either a `.git`
 * entry WAS found but git itself then failed to resolve an identity from
 * it (dubious-ownership protection, a permission error, a worktree whose
 * administrative data is gone, git transiently missing), or the `.git`
 * lookup itself couldn't be completed (an unreadable parent directory) —
 * an anomaly worth logging either way, even though the caller treats it
 * identically to `null` now.
 *
 * The `null`/`undefined` split is answered by a plain filesystem walk
 * (hasGitEntryAtOrAbove, below), never by classifying git's stderr text.
 * An earlier version used stderr matching for exactly this split —
 * "genuinely not a repo" vs "ambiguous" — and three review rounds each
 * added one more message to it (git has many diagnostics, they vary by
 * version and locale), so it was deleted entirely. This filesystem check
 * answers the same split cheaply and without any message enumeration:
 * confirmed, before relying on it, that the only standard ways git
 * resolves an identity *without* a discoverable `.git` entry are
 * `GIT_DIR`/`GIT_WORK_TREE`, and minimalGitEnv() already never forwards
 * either — checked directly against both a linked worktree whose
 * administrative data was deleted (its `.git` *file* survives; git
 * itself still fails, correctly landing in the `undefined` branch) and a
 * `--separate-git-dir` checkout (its `.git` *file*, not directory, is
 * what the walk needs to find, and does).
 *
 * This filesystem walk — and `physicalDir`'s own `realpathSync` just
 * before it — run synchronously, and Node gives `statSync`/`lstatSync`/
 * `realpathSync` no timeout option at all (confirmed by inspecting
 * `fs.statSync`'s own implementation: its options are `{bigint,
 * throwIfNoEntry}`, nothing that bounds how long it may block). Unlike
 * `runCanonicalKeyProbe`'s git subprocess below, which IS bounded
 * (`timeout: 3_000`), a `.git` entry on an unresponsive mount blocks this
 * walk, and therefore the entire synchronous bootstrap/reopen/update
 * flow that calls it, for as long as the mount stays unresponsive — no
 * mechanism in this file can interrupt a blocked sync syscall once
 * started (a `Promise.race` can only stop *waiting* on the main thread,
 * not free the blocked OS call; forcibly interrupting one needs a
 * worker thread calling `.terminate()`, a mechanism this codebase has
 * never used anywhere and that a single identity probe doesn't justify
 * introducing). This is a pre-existing *class* of exposure, not a new
 * one this PR invented: `readWorktreeFromGit()` (below) already runs
 * unbounded sync fs calls — `normalizePath`'s `realpathSync`,
 * `readCreatedAt`'s `statSync` — during the exact same bootstrap flow,
 * on every session whose `HAPI_WORKTREE_*` env vars are absent, i.e.
 * every ordinary non-worktree session, today, on `main`. What's new here
 * is narrower than "unbounded sync fs during bootstrap": this probe
 * reaches that same hazard class unconditionally (every create, reopen,
 * and metadata update, not just an env-var-absent fallback) and on a
 * caller-supplied directory (`metadata.path`, not necessarily this
 * invocation's own cwd). Accepted as a documented residual rather than
 * fixed, because the fix (worker-thread interruptibility) would be the
 * first construct of its kind in this codebase, introduced to bound a
 * hazard class every other sync-fs call site here still leaves
 * unbounded — disproportionate machinery, and still incomplete once
 * built, since those other sites would remain exposed regardless.
 *
 * This is the third time a guard in this mechanism got deleted rather
 * than extended (the borrowed worktree source, the worktree-vs-not
 * branch) and the fifth time a simplification needed correcting rather
 * than just reverting: each round moved the line, not just patched
 * around where it last broke.
 *
 * Still logs an unclassified git-probe failure's raw message (see
 * runCanonicalKeyProbe below) without branching on it: the key is now
 * silently omitted on every "no identity" outcome, so the log line is
 * the only thing that makes a systematic failure — a git version change,
 * a permissions regression, a container quirk — discoverable at all.
 */
export function discoverGitCommonDir(dir: string): string | null | undefined {
    const resolvedDir = physicalDir(dir);
    if (resolvedDir === undefined) {
        logger.debug(`[CANONICAL-KEY] realpath failed for ${dir} before any git probe could run`);
        return undefined;
    }
    // ACCEPTED RESIDUAL (declined on #2983): the walk below (hasGitEntryAtOrAbove)
    // and physicalDir's realpathSync above run synchronous fs calls with no
    // timeout; see this function's own doc comment for why.
    const gitEntry = hasGitEntryAtOrAbove(resolvedDir);
    if (gitEntry.state === 'not-found') return null;
    if (gitEntry.state === 'indeterminate') {
        logger.debug(`[CANONICAL-KEY] could not determine whether a .git entry exists at or above ${dir}`);
        return undefined;
    }
    const env = minimalGitEnv();
    // Fence git's own walk at the directory where *we* found the entry:
    // a `.git` entry can exist and still be invalid in ways git's own
    // discovery doesn't treat as fatal — a symlink whose target is
    // unreachable (handled explicitly below, before this point), or a
    // `.git` directory missing HEAD after a partial restore (confirmed by
    // direct repro: deleting a nested checkout's own .git/HEAD made
    // `git rev-parse --git-common-dir`, run from inside it, silently
    // succeed with the ENCLOSING repository's identity instead of
    // failing). Without this fence, this probe would persist that
    // enclosing repository's key for a directory that has, or will again
    // have, its own identity — the same "two disagreeing keys for one
    // directory" shape this mechanism exists to avoid. Appending to
    // whatever ceiling the operator already set (rather than replacing
    // it) means a stricter operator ceiling still wins — git's own
    // upward walk stops at whichever listed boundary it reaches first.
    const ceiling = dirname(gitEntry.at);
    // A ceiling value containing the platform path-list delimiter can't
    // be represented as one GIT_CEILING_DIRECTORIES entry at all — git
    // splits the env var on that same delimiter, so a colon (POSIX) or
    // semicolon (Windows) in the candidate's own path silently breaks it
    // into unrelated fragments that don't match the intended boundary.
    // Confirmed by direct repro: fencing at a colon-containing directory
    // name did NOT stop git's walk, which resolved an enclosing
    // repository's identity exactly as if no fence had been set at all —
    // the fence we believe we set is a fence we didn't actually set.
    //
    // Omitting unconditionally here would be the safe choice but an
    // overreaction: a `.git` *file* entry (linked worktree pointer) was
    // never at risk from the escape this fence guards against in the
    // first place — an invalid worktree pointer fails loudly on its own
    // (see the existing "administrative git directory is unavailable"
    // test), it doesn't nonfatal-skip upward the way a `.git` directory
    // can. And even for the directory shape that DOES need the fence,
    // there's a cheaper path than omitting outright: run the probe
    // unfenced and validate the result against what `gitEntry.at`'s own
    // entry would resolve to if git considered it valid. Confirmed by
    // direct repro before relying on this: a healthy checkout under a
    // colon-bearing parent resolves correctly when validated this way,
    // where blanket omission lost a real, present key for no reason.
    if (ceiling.includes(delimiter)) {
        logger.debug(`[CANONICAL-KEY] cannot fence discovery at ${ceiling}: contains the path-list delimiter (${delimiter}); validating the unfenced result against ${gitEntry.at} instead`);
        return resolveWithoutCeiling(resolvedDir, gitEntry, env);
    }
    const ceilingEnv = withDiscoveryCeiling(env, ceiling);
    // resolvedDir, not dir: hasGitEntryAtOrAbove already scanned from
    // resolvedDir, and the relative-path re-anchoring below assumes git
    // computed its output relative to that same directory. Running the
    // subprocess against the original `dir` instead would let a symlink
    // retargeted between the scan above and this call (a narrow race)
    // probe a *different* checkout while still re-anchoring its result
    // against the one scanned moments earlier — silently persisting the
    // old checkout's identity as the key for whatever the symlink now
    // points to.
    //
    // No validation comparison on the result here, unlike
    // `resolveWithoutCeiling`'s directory branch: the ceiling already
    // bounds discovery to at-or-within `gitEntry.at`, and git validates a
    // candidate's own structural correctness (HEAD, for a `.git`
    // directory) *before* it ever reads that candidate's `commondir`
    // file — confirmed by direct repro, including
    // the negative case (a structurally-invalid candidate with a
    // `commondir` file pointing elsewhere still fails fenced, exactly as
    // it would without one) and the positive case (a valid candidate's
    // redirect still resolves fenced, exit 0) — so a structurally-invalid
    // candidate can't use its own `commondir` to borrow an identity past
    // the fence, and a valid candidate's redirect is required to pass
    // through untouched (the same mechanism that gives a linked worktree
    // its primary checkout's key via the identical, unvalidated trust).
    // `resolveWithoutCeiling` needs the comparison precisely because no
    // ceiling can be set there at all — nothing here is doing that job in
    // its place, the fence's existence is what makes a substitute
    // unnecessary.
    const gitCommonDir = runCanonicalKeyProbe(['rev-parse', '--git-common-dir'], resolvedDir, ceilingEnv, 'git-common-dir');
    if (!gitCommonDir) return undefined;
    // See resolvedIsBareRepository's own doc comment: a bare repository's
    // resolved identity is trustworthy (git genuinely did resolve ITS OWN
    // common directory, not an enclosing one — confirmed by direct repro),
    // but whether it gets a key AT ALL depends on an accident of context
    // (something unrelated existing above it) this mechanism doesn't
    // otherwise condition on, and that inconsistency is itself the thing
    // being guarded against here.
    if (resolvedIsBareRepository(resolvedDir, ceilingEnv, 'git-common-dir')) {
        logger.debug(`[CANONICAL-KEY] omitting a resolved bare-repository identity for ${dir}, for consistency with how a standalone bare repository omits`);
        return undefined;
    }
    return normalizePath(gitCommonDir, resolvedDir);
}

// A standalone bare repository (nothing above it) omits the key today:
// hasGitEntryAtOrAbove never recognizes bare-repo structure as a
// candidate in its own right (see that function's doc comment for why
// detecting it structurally was tried and removed), so the walk simply
// reaches the filesystem root and returns 'not-found'. But the IDENTICAL
// bare repository, if it happens to sit inside another checkout, DOES
// get a key: the walk finds the enclosing `.git`, the probe runs
// (correctly fenced or validated), and git recognizes the bare
// repository's own common directory starting right at `resolvedDir`,
// before ever needing to climb toward the enclosing checkout or any
// fence — confirmed by direct repro. Two instances of the exact same
// kind of directory get opposite treatment based on whether something
// unrelated exists above it, not on anything about the bare repository
// itself.
//
// Checking `--is-bare-repository` post-hoc, with the identical
// env/ceiling the caller's own probe just used, costs one more bounded
// subprocess call and needs no structural pre-scan of its own: it asks
// git the same question the already-resolved value implicitly answered,
// just phrased directly, so a bare result is omitted for consistency
// with the standalone case rather than persisted because of where it
// happened to be found. Defaults to treating the result as bare
// (omit) unless git explicitly answers `false`, matching the "omit
// over guess" rule this mechanism uses everywhere else — a probe
// failure here is as inconclusive as any other, not evidence of safety.
function resolvedIsBareRepository(resolvedDir: string, env: NodeJS.ProcessEnv, label: string): boolean {
    return runCanonicalKeyProbe(['rev-parse', '--is-bare-repository'], resolvedDir, env, `${label}-is-bare`) !== 'false';
}

// GIT_CEILING_DIRECTORIES is a list (platform path-list delimiter — `:`
// on POSIX, `;` on Windows, same as PATH), and git stops at whichever
// listed boundary its upward walk reaches first — so appending our own
// candidate-derived ceiling never weakens a stricter one the operator
// already set; it only ever adds a boundary git wasn't already going to
// respect.
//
// `ceiling` here is `dirname(gitEntry.at)`, which degenerates to
// `gitEntry.at` itself only for a repository rooted at the filesystem
// root — an exotic layout, and the degenerate case still fails safely
// into the existing omit path rather than resolving a wrong identity,
// so it's accepted rather than special-cased.
function withDiscoveryCeiling(env: NodeJS.ProcessEnv, ceiling: string): NodeJS.ProcessEnv {
    const existing = env.GIT_CEILING_DIRECTORIES;
    return { ...env, GIT_CEILING_DIRECTORIES: existing ? `${existing}${delimiter}${ceiling}` : ceiling };
}

// Only reached when the candidate's own path can't be represented as a
// GIT_CEILING_DIRECTORIES entry (see discoverGitCommonDir). Runs the
// real probe with no ceiling at all, then decides whether to trust it
// based on what shape of `.git` entry was actually found:
//
// - A `.git` *file* (linked worktree pointer) was never at risk from the
//   escape a ceiling guards against — an invalid pointer fails loudly on
//   its own, it doesn't nonfatal-skip upward — so its unfenced result is
//   trusted directly, same as if no ceiling logic existed at all.
// - A `.git` *directory* needs a *separate* validation probe,
//   `--absolute-git-dir`, rather than comparing `--git-common-dir`
//   against `gitEntry.at`'s own entry directly: a `.git` directory can
//   legitimately carry its own `commondir` file redirecting the shared
//   object store elsewhere, in which case `--git-common-dir`'s CORRECT
//   answer is that redirected location, not `gitEntry.at/.git` —
//   confirmed by direct repro before trusting it, including that
//   `--absolute-git-dir` still correctly reports `gitEntry.at`'s own
//   administrative directory in that case (it answers "which gitdir is
//   git using", not "where does its shared data live"), and that it ALSO
//   still correctly escapes to the enclosing repository for the
//   already-covered broken-checkout case. So `--absolute-git-dir` is what
//   confirms git didn't skip past the candidate; `--git-common-dir` is
//   the value actually trusted once that's confirmed, even when the two
//   differ.
//
// `gitEntryKind` is called here, lazily, rather than carried on
// `gitEntry` from the walk that found it: this is the ONLY place the
// file-vs-directory distinction matters (the ceiling-fenced path in
// discoverGitCommonDir never needs it), and this fallback is already
// rare (only reached when the candidate's own parent path contains the
// platform delimiter) — confining the extra, symlink-following `statSync`
// this needs to that rare path, instead of paying it on every walk,
// including the ceiling-fenced common case that was never going to use
// the answer.
function resolveWithoutCeiling(resolvedDir: string, gitEntry: { at: string }, env: NodeJS.ProcessEnv): string | undefined {
    const result = runCanonicalKeyProbe(['rev-parse', '--git-common-dir'], resolvedDir, env, 'git-common-dir-unfenced');
    if (!result) return undefined;
    let resolved: string;
    try {
        resolved = normalizePath(result, resolvedDir);
    } catch {
        return undefined;
    }
    // See resolvedIsBareRepository's own doc comment: applies here too,
    // not only in discoverGitCommonDir's fenced path — this fallback can
    // resolve a nested bare repository's own identity exactly the same
    // way, and the inconsistency it guards against doesn't depend on
    // which branch found the candidate.
    if (resolvedIsBareRepository(resolvedDir, env, 'git-common-dir-unfenced')) return undefined;
    const kind = gitEntryKind(join(gitEntry.at, '.git'));
    if (kind === 'indeterminate') return undefined;
    if (kind === 'file') return resolved;
    let expected: string;
    try {
        expected = realpathSync(join(gitEntry.at, '.git'));
    } catch {
        return undefined;
    }
    const absoluteGitDir = runCanonicalKeyProbe(['rev-parse', '--absolute-git-dir'], resolvedDir, env, 'absolute-git-dir-unfenced');
    if (!absoluteGitDir) return undefined;
    let resolvedAbsoluteGitDir: string;
    try {
        resolvedAbsoluteGitDir = normalizePath(absoluteGitDir, resolvedDir);
    } catch {
        return undefined;
    }
    return resolvedAbsoluteGitDir === expected ? resolved : undefined;
}

// A `.git` entry (file or directory — a linked worktree, submodule, or
// `--separate-git-dir` checkout all leave a *file* here, not a directory)
// at or above `dir` is the one structural fact that distinguishes "dir is
// genuinely not part of any git repository" from "something about this
// repository failed to resolve". Walks from the realpath'd directory, not
// the possibly-symlinked original, for the same reason the relative
// git-common-dir output is re-anchored against it elsewhere in this file.
//
// Two things this walk must get right that a naive `existsSync` loop
// doesn't:
//
// 1. `existsSync` follows symlinks, so a `.git` that's a symlink to a
//    *currently* unavailable target (a drive not mounted right now, a
//    momentary race) reads as "nothing here" — genuinely-not-a-repo,
//    safe to fall back — when it's actually the same ambiguous,
//    possibly-transient shape as every other failure this mechanism
//    omits for: a *different* invocation, with the target reachable,
//    would get the true git-common-dir key, leaving two sessions of the
//    identical checkout with two disagreeing keys. Detected via
//    `lstatSync` instead, which reports the entry exists without
//    resolving through it; only a definitive ENOENT counts as "not
//    found", and any other lookup error is treated as indeterminate
//    (omit) rather than guessed at either way.
// 2. git's own discovery stops walking at a filesystem (mount) boundary
//    unless `GIT_DISCOVERY_ACROSS_FILESYSTEM` is set — this walk must
//    stop at the identical boundary, or it can find an unrelated
//    repository's `.git` across a mount point that `dir` has no actual
//    relationship to, misreading "not applicable to dir, stably" (safe
//    to fall back) as "ambiguous" (omit) for no reason — the one
//    direction this check exists to avoid losing symlink-collapse
//    behavior over. Boundaries are detected the same way git's own
//    discovery does: comparing `stat().dev` between a directory and its
//    parent.
//
// Deliberately does NOT also follow a `.git` symlink here to check
// whether its target is reachable, even though a dangling one is a real
// escape shape: a directory NESTED inside another checkout, whose own
// `.git` symlink is dangling, makes git's setup code treat the failed
// stat as nonfatal and keep walking upward, landing on the ENCLOSING
// repository's real identity instead of failing (confirmed against
// git's own source, https://github.com/git/git/blob/v2.47.3/setup.c#L1491-L1565,
// and by direct repro). An earlier version of this walk caught that
// here, with its own `statSync`-following check, reasoned as "cheap to
// catch without ever spawning git". It wasn't cheap: that follow is a
// second, redundant sync syscall on the same path this walk cannot
// bound (see discoverGitCommonDir's own doc comment on the unboundable-
// sync-fs residual above), for an escape `withDiscoveryCeiling` already
// closes by the identical mechanism it uses for the missing-`HEAD` case
// below — confirmed by direct repro before removing the dedicated check:
// fencing git's own walk at this directory's parent makes
// `git rev-parse --git-common-dir`, run against a dangling `.git`
// symlink, fail cleanly (`fatal: not a git repository`, exit 128)
// rather than walk past the fence to the enclosing repo — the same safe
// omission the dedicated check produced, reached through the mechanism
// that was already there for a different reason. Removed rather than
// kept redundant.
type GitEntrySearchResult =
    | { state: 'found'; at: string }
    | { state: 'not-found' }
    | { state: 'indeterminate' };

function hasGitEntryAtOrAbove(resolvedDir: string): GitEntrySearchResult {
    let current = resolvedDir;
    let currentDev: number;
    try {
        currentDev = statSync(current).dev;
    } catch {
        return { state: 'indeterminate' };
    }
    while (true) {
        // Checked at every directory this loop was already going to
        // visit -- not a new traversal, just one more O(1) check folded
        // into the existing one -- because the escape it closes isn't
        // limited to `resolvedDir` itself. A bare repository has no
        // `.git` entry of its own (its admin files sit directly inside
        // it), so without this, the walk would skip straight past a bare
        // repo -- healthy or broken -- to look for a `.git` entry
        // somewhere above it. For a BROKEN bare repository (missing or
        // corrupted `HEAD` -- a partial restore, disk corruption, or any
        // interruption that leaves `HEAD` itself absent or invalid;
        // confirmed by direct repro that git's own recognition of a bare
        // repository survives a genuinely interrupted clone, since `HEAD`
        // is written early and intact even when objects/refs are
        // incomplete -- this guards the narrower, but real, case where
        // `HEAD` specifically is gone or garbage) nested inside a real
        // checkout, that skip-past is the same "discovery resolves
        // confidently to the WRONG repository" escape already guarded
        // against for a `.git` directory missing HEAD. Confirmed by
        // direct repro that this isn't limited to the bare repository's
        // OWN root either: a session directory inside one of its
        // subdirectories (`hooks`, `objects`, `refs` -- an odd but
        // reachable session root) walks past the bare repo's root too
        // if this check only ran once at the start, landing on the same
        // present-wrong-key escape one level further out. Checking at
        // every level this loop already visits, rather than only the
        // first, closes that without adding a second traversal.
        //
        // This is NOT the structural pre-scan removed earlier in this
        // file's history (which walked and classified candidates with
        // its own second git-based semantic validation step); it's two
        // existence checks per directory a walk already in progress was
        // going to visit anyway, and it costs no additional git
        // subprocess -- `resolvedIsBareRepository` still runs afterward
        // to decide whether a HEALTHY bare repository found this way gets
        // omitted too, for consistency with the standalone case.
        //
        // The `.git`-entry check below runs first, and the bare-repository
        // check only once it's confirmed absent here. Checked and found
        // NOT to matter the way it first looked like it would: at
        // `current === resolvedDir`, `resolvedIsBareRepository`'s own
        // post-hoc `git rev-parse --is-bare-repository` query (run from
        // `resolvedDir` itself, downstream of this function entirely)
        // already rescues a same-level false positive regardless of this
        // ordering — confirmed by direct repro, reversing this order and
        // re-running the suite, that an ordinary checkout whose root also
        // happens to carry a full set of bare-repository-shaped markers
        // still resolves correctly either way, because git's own
        // classification of `resolvedDir` doesn't care which marker set
        // made this function stop there, only whether `resolvedDir`
        // itself genuinely has a working `.git`. Kept `.git`-first
        // anyway, as the cheaper, more certain signal to prefer by
        // default when nothing forces a choice — e.g. a permission error
        // specifically on the `.git` lstat, which this ordering surfaces
        // as `'indeterminate'` (logged) rather than silently masking it
        // behind a bare-repository match that happened to also be true.
        const gitPath = join(current, '.git');
        const gitEntry = lstatEntryExists(gitPath);
        if (gitEntry === 'indeterminate') return { state: 'indeterminate' };
        if (gitEntry) return { state: 'found', at: current };
        // ACCEPTED RESIDUAL (declined on #2983): existence-only markers
        // cannot be simultaneously immune to under-matching a damaged
        // bare repository and over-matching an unrelated directory; see
        // looksLikeBareRepository's own doc comment.
        if (looksLikeBareRepository(current)) return { state: 'found', at: current };
        const parent = dirname(current);
        if (parent === current) return { state: 'not-found' };
        let parentDev: number;
        try {
            parentDev = statSync(parent).dev;
        } catch {
            return { state: 'indeterminate' };
        }
        if (parentDev !== currentDev) return { state: 'not-found' };
        current = parent;
        currentDev = parentDev;
    }
}

// A full structural pre-scan for a bare repository (its own git-based
// semantic validation step alongside this one's) was tried earlier in
// this file's history and removed on review, reasoned at the time as
// "guards no wrong-key escape of its own; costs a capability, not
// correctness." That reasoning considered only a STANDALONE bare
// repository, and was wrong for a bare repository nested inside another
// checkout: confirmed by direct repro that a broken one there resolves
// the ENCLOSING repository's identity instead of omitting — a present,
// wrong key, correctness lost, not just a capability. What's kept now
// (see `looksLikeBareRepository`, used only in `hasGitEntryAtOrAbove`'s
// own doc comment above) is deliberately much narrower than what was
// removed: two existence checks at `resolvedDir` only, no recursive
// walk, no semantic validation of any file's content, no extra git
// subprocess — closing the specific repro'd escape without
// reintroducing the discovery mechanism the earlier removal correctly
// rejected as disproportionate.
//
// A dangling `.git` symlink was briefly treated as a THIRD, distinct
// escape shape needing its own dedicated check — see
// hasGitEntryAtOrAbove's doc comment above for why that check was
// removed instead: the ceiling closes this escape too, by the same
// mechanism as the missing-`HEAD` case, confirmed by direct repro rather
// than assumed from the missing-`HEAD` precedent alone.
//
// `lstatSync` rather than `existsSync`: does not follow a symlink, so a
// `.git` symlink with a currently-missing target still reports as
// "exists" here — see hasGitEntryAtOrAbove's doc comment above.
function lstatEntryExists(path: string): boolean | 'indeterminate' {
    try {
        lstatSync(path);
        return true;
    } catch (error) {
        const code = typeof error === 'object' && error !== null && 'code' in error ? (error as { code?: unknown }).code : undefined;
        return code === 'ENOENT' ? false : 'indeterminate';
    }
}

// Called only from resolveWithoutCeiling, lazily, and only for a `.git`
// entry whose directory-vs-file distinction that fallback actually needs
// (see that function). `statSync` here follows any symlink indirection,
// reporting the effective type git itself would see — including a
// dangling one, which surfaces as the `catch` branch below rather than
// a distinct "dangling" state, since the caller treats any failure here
// identically (omit).
function gitEntryKind(path: string): 'file' | 'directory' | 'indeterminate' {
    try {
        const stat = statSync(path);
        if (stat.isFile()) return 'file';
        if (stat.isDirectory()) return 'directory';
        return 'indeterminate';
    } catch {
        return 'indeterminate';
    }
}

// Existence-only, three checks, no recursion, no semantic validation of
// any file's content, no git subprocess: this is a guard checked at
// every directory a walk in progress was already going to visit, not a
// repository-discovery mechanism of its own. Deliberately does NOT
// require `HEAD` to exist, even though a real bare repository always
// has one: `HEAD` missing or corrupted is exactly the broken shape this
// exists to catch (see hasGitEntryAtOrAbove's doc comment), so requiring
// its presence would make this check inert for the one case it needs to
// recognize. `objects`, `refs`, and `config` all survive that kind of
// damage in every repro checked — `git init --bare`/`git clone --bare`
// create all three up front, before `HEAD`'s content can ever become
// invalid, and deleting or corrupting `HEAD` alone leaves them untouched.
//
// `config` is required alongside `objects`/`refs`, not just those two,
// for a reason stronger than belt-and-suspenders: checked at every
// directory a walk visits (not only `resolvedDir`, see
// hasGitEntryAtOrAbove's doc comment on why), a false positive here is
// NOT equivalent to "no `.git` entry found" the way it would be if this
// ran only once at the start. Confirmed by direct repro: an ordinary,
// healthy nested checkout with an INTERMEDIATE ancestor directory that
// merely happens to contain subdirectories named `objects` and `refs`
// (no `config`) — a coincidence, unrelated to git — got its walk fenced
// at that ancestor with only those two markers required, and the
// correctly-resolving enclosing repository above it was wrongly omitted:
// not a safe degrade, a regression of a case that worked before this
// check existed. Two directory names colliding by accident is plausible
// enough to matter once checked at every level; two directory names AND
// a file all named to match git's own bare-repository layout is not,
// while remaining a third existence check, not a new hazard class.
//
// This set is a chosen trade-off point, not a checklist to extend:
// every marker required here is one whose absence would reopen the
// wrong-key escape this exists to close (verify that by repro before
// adding a fourth for tidiness — that's exactly the mistake requiring
// `HEAD` itself would have been). `objects`/`refs`: survive `HEAD`
// missing or corrupted, confirmed above. `config`: survives that same
// damage, but NOT a candidate missing BOTH `HEAD` and `config` —
// confirmed by direct repro that git's own `core.bare` recognition
// lives in `config`, so a candidate missing both still falls through to
// the enclosing checkout, the original escape behind a narrower door
// (deliberate deletion or corruption of `config` specifically, not an
// ordinary interruption — `config` was separately confirmed to survive
// a genuine kill-9-interrupted clone). Accepted as a residual, not
// closed: a sufficiently damaged bare repository is indistinguishable
// from "not a repository" to git's own recognition too, not only to
// this check, and chasing every remaining marker (`description`,
// `hooks`, `info`) narrows the collision window further without
// eliminating it.
//
// A SECOND, distinct residual, in the opposite direction: an ordinary
// directory that coincidentally has all three markers — a project
// nested under a checkout, named such that it has `objects`/`refs`
// subdirectories and a `config` file for reasons unrelated to git — and
// no `.git` of its own, wrongly fences the walk there and omits the
// real, resolvable enclosing repository's key. Confirmed by direct
// repro and locked in with a dedicated test (see the one right before
// the checkout-root version of this test in worktreeEnv.test.ts).
// Checking the marker set's existence can make this collision less
// likely (which is the entire justification for requiring `config`
// alongside `objects`/`refs`) but never impossible, without reading
// `config`'s content and re-validating it against git's own config
// parsing — exactly the "second git-based semantic validation step"
// this file's history already rejected once as disproportionate for a
// narrower case. Both residuals share the same root cause: existence-
// only checks cannot be simultaneously immune to under-matching (a
// genuinely bare, damaged repository) and over-matching (an unrelated
// directory that happens to look like one) — tightening one side always
// loosens the other.
function looksLikeBareRepository(dir: string): boolean {
    return gitEntryKind(join(dir, 'objects')) === 'directory'
        && gitEntryKind(join(dir, 'refs')) === 'directory'
        && gitEntryKind(join(dir, 'config')) === 'file';
}

// A bare 'git' command name isn't enough, even with a sanitized PATH:
// on Windows, the OS (and Bun's own spawn implementation, matching
// libuv/CreateProcess) searches the subprocess's `cwd` for a bare
// executable name BEFORE consulting PATH at all — unconditionally,
// regardless of what PATH contains. Stripping non-absolute PATH entries
// (see minimalGitEnv) closes the equivalent POSIX hole completely but
// does nothing here, since Windows's cwd-first search doesn't go
// through PATH parsing in the first place. Confirmed by checking Bun's
// own documented behavior before trusting this distinction.
//
// Resolving git to an absolute path ONCE, via `resolveExecutable`
// (plain `fs` existence checks against PATH's own directories, no
// subprocess spawn), and passing THAT to `execFileSync` instead of the
// bare name closes it on every platform: an absolute path never
// triggers any PATH-or-cwd search at all, on POSIX or Windows alike.
//
// Every caller passes `env` built from `minimalGitEnv()`, whose `PATH`
// is already filtered to absolute entries only — so `resolveExecutable`
// never has a relative candidate to resolve in the first place, and
// which directory it would have resolved one against is moot. That's a
// stronger argument than relying on `process.cwd()` being this
// process's own stable invocation directory (true — checked directly,
// zero `process.chdir()` calls anywhere in production — but stability
// isn't the same as trustworthiness: the actual hazard this whole file
// defends against is HAPI itself choosing a `cwd` the user never
// picked, and a user who put `.` in their own PATH while running from
// an untrusted clone carries that risk from their shell regardless of
// anything this probe does). Filtering PATH before resolving means the
// question of what `process.cwd()` is doesn't need answering at all —
// PROVIDED `resolveExecutable` is actually given the filtered value
// rather than falling through to the unfiltered one.
//
// `env.PATH ?? ''`, not `env.PATH`: `minimalGitEnv()` OMITS the key
// (rather than setting it to `''`) when every entry was filtered out
// — correct for the reason explained there, but it means a bare
// `env.PATH` here is `undefined` for exactly that degenerate case, and
// `executableCandidates`' own `options.pathValue ?? process.env.PATH`
// treats `undefined` as "not supplied" and falls through to this
// process's AMBIENT, unfiltered PATH — which, in the exact scenario
// that produced `undefined` in the first place, can itself consist
// entirely of non-absolute entries. Confirmed by direct repro before
// fixing: with the ambient `PATH` set to a single relative entry,
// `resolveExecutable('git', { pathValue: undefined, ... })` returned a
// RELATIVE path, not `null` — silently reopening the exact hijack this
// function exists to close, for whatever directory the long-lived CLI
// process's own `process.cwd()` happens to be. An explicit `''` is not
// nullish, so `??` never fires, and `''.split(...).filter(Boolean)`
// correctly yields no candidates — confirmed the same repro then
// returns `null`.
function resolveGitExecutable(env: NodeJS.ProcessEnv): string | null {
    return resolveExecutable('git', { pathValue: env.PATH ?? '', platform: process.platform });
}

// Captures stderr purely for the debug log below, never to branch on: see
// discoverGitCommonDir's doc comment for why classifying this text
// stopped being worth its unbounded, version/locale-dependent upkeep.
//
// `timeout: 3_000` (matching the identical value `codex/shared/runtime.ts`'s
// own git probe already uses): this probe now runs synchronously during
// Codex attach, against a thread's own checkout directory, before the
// hub session is created or reopened — a directory this process doesn't
// control the filesystem health of. Without a bound, a `.git` directory
// (or its `commondir`-redirected target) on an unresponsive mount could
// hang `execFileSync` indefinitely, and since this call is synchronous,
// that stalls the ENTIRE attach flow, not just this one probe. Confirmed
// `execFileSync`'s own `timeout` option actually works as needed before
// relying on it: a child that doesn't exit within the deadline is sent
// `SIGTERM` and the call throws with `code: 'ETIMEDOUT'` — which the
// existing `catch` below already treats like any other probe failure
// (log, return `null`, let the caller omit the key), so no new branch
// is needed for this to degrade safely.
//
// A pre-existing sibling without this bound: `isLinkedGitWorktree.ts`'s
// own `runGit()` spawns git with no `timeout` either, and is already on
// `upstream/main` today — out of scope here for the same reason the
// PATH-hijack sibling at `runGit`/`readWorktreeFromGit` (below) is: not
// introduced by this PR, not touched by it. Named here so the two files
// don't read as "handled" together when only one of them is.
function runCanonicalKeyProbe(args: string[], dir: string, env: NodeJS.ProcessEnv, label: string): string | null {
    const gitExecutable = resolveGitExecutable(env);
    if (!gitExecutable) {
        logger.debug(`[CANONICAL-KEY] ${label} probe failed for ${dir}: could not resolve a git executable from PATH`);
        return null;
    }
    try {
        // No `encoding` option here, deliberately: with one set,
        // `execFileSync` decodes stdout via `Buffer.toString(encoding)`,
        // which for `'utf8'` silently replaces any byte sequence that
        // isn't valid UTF-8 with U+FFFD rather than failing — confirmed
        // by direct repro (bytes 0xFF/0xFE decode to the replacement
        // character, the original bytes gone). POSIX filenames can
        // legally contain such bytes, so a relocated `.git` common
        // directory with one in its path would have its reported path
        // silently corrupted before `normalizePath`'s `realpathSync` ever
        // runs — risking a PRESENT, WRONG key if some other, unrelated
        // directory happens to exist at the replacement-character
        // spelling, not the safe omission this mechanism otherwise
        // prefers. Reading the raw `Buffer` instead and verifying the
        // decode round-trips losslessly (decode, then re-encode, then
        // compare byte-for-byte against the original) catches exactly
        // that case before any corrupted string is ever trusted.
        const rawOutput = execFileSync(gitExecutable, args, {
            cwd: dir,
            timeout: 3_000,
            stdio: ['ignore', 'pipe', 'pipe'],
            env
        });
        const decoded = rawOutput.toString('utf8');
        if (!Buffer.from(decoded, 'utf8').equals(rawOutput)) {
            logger.debug(`[CANONICAL-KEY] ${label} probe failed for ${dir}: output could not be decoded as UTF-8 without loss`);
            return null;
        }
        const trimmed = decoded.replace(/\n$/, '');
        return trimmed.length > 0 ? trimmed : null;
    } catch (error) {
        const stderr = typeof error === 'object' && error !== null && 'stderr' in error
            ? String((error as { stderr?: unknown }).stderr ?? '').trim()
            : '';
        logger.debug(`[CANONICAL-KEY] ${label} probe failed for ${dir}: ${stderr || '(no stderr)'}`);
        return null;
    }
}

// Git computes any *relative* --git-common-dir output against its own
// getcwd(), which the kernel resolves through symlinks before git ever
// sees it — so a relative result must be re-anchored against `dir`'s own
// realpath, not the possibly-symlinked string the caller passed in.
// path.resolve() is purely textual and can't tell the difference:
// resolving "../.git" against a symlinked `dir` cancels out the symlink's
// own path segment instead of a segment of whatever it points at, landing
// on a sibling of the symlink — which may not even exist, or worse, may be
// a real, unrelated directory — instead of the real repo's .git.
function physicalDir(dir: string): string | undefined {
    try {
        return realpathSync(dir);
    } catch {
        return undefined;
    }
}

// An allowlist, not a denylist: enumerating which git-behavior-changing
// variables (GIT_DIR, GIT_WORK_TREE, GIT_DISCOVERY_ACROSS_FILESYSTEM, ...)
// to strip can never be proven complete, since git's env surface isn't
// closed and new variables can alter discovery in ways nobody enumerated
// for. Passing only what git itself needs to run is robust to every
// variable nobody thought of.
//
// The rule for whether a variable belongs on this list: forward every
// variable whose *absence* makes git do MORE than the operator asked for
// — more config loaded, or more directories searched — because that's
// the direction that can turn a correct "no identity" into a wrong,
// present one.
//
// An earlier version of this comment tried to shortcut that rule with a
// syntactic test: "anything add-only, like GIT_CONFIG_COUNT/KEY/VALUE, is
// safe to drop, since adding config can only grant, never restrict."
// That's false — config added through any channel can be *restrictive*
// (`safe.bareRepository=explicit`, `safe.directory` entries, and similar
// narrow what git will do), so an add-only mechanism can still carry
// exactly the "does more when dropped" risk the rule exists to catch.
// GIT_CONFIG_COUNT/KEY_<n>/VALUE_<n> (git's parameterised command-scope
// config, not a file path) is the live counterexample: tiann/hapi#2996.
// There is no syntactic shortcut — whether a variable belongs here can
// only be answered by asking what it actually does, not by which category
// of mechanism it happens to use. GIT_CONFIG_COUNT/KEY/VALUE is left off
// this list regardless, not because it's safe to drop by the (wrong) old
// reasoning, but because a parameterised, indexed family can't be
// expressed by a flat name list in the first place — see #2996 for the
// real remedy, which is a different decision about what this probe reads
// at all, not one more entry here.
//
// XDG_CONFIG_HOME, GIT_CONFIG_GLOBAL, GIT_CONFIG_SYSTEM, and
// GIT_CONFIG_NOSYSTEM are on this list under that rule's "loads more"
// half: git reads its global config from $XDG_CONFIG_HOME/git/config
// when that's set (falling back to ~/.config/git/config), from the path
// GIT_CONFIG_GLOBAL names instead of ~/.gitconfig when that's set, or
// from the path GIT_CONFIG_SYSTEM names instead of /etc/gitconfig when
// that's set — a user (or, for the system file, a shared machine's
// administrator) who trusts a shared repository via a `safe.directory`
// entry stored at any of those non-default locations would have that
// trust silently hidden from this probe. GIT_CONFIG_NOSYSTEM is the
// opposite direction of the same risk: it's an *opt-out* an operator or
// CI runner sets to suppress system config entirely (hardening against
// an untrusted system-level config), and dropping it would make this
// probe silently re-enable exactly what was opted out of — the probe
// doing *more* than the operator's own git would. Verified all four by
// direct repro: `git config --get safe.directory` finds an entry stored
// only at a custom location when the corresponding variable is set and
// finds nothing when it's stripped; the same command with
// GIT_CONFIG_NOSYSTEM set finds nothing regardless of GIT_CONFIG_SYSTEM.
// Unlike GIT_DIR/GIT_WORK_TREE, none of the four redirect which
// repository git resolves to — only which config it reads once it's
// already examining the right one — so including them doesn't reopen
// the redirection risk the allowlist exists to close.
//
// GIT_CEILING_DIRECTORIES is on this list under the rule's "searches
// more" half, and was wrongly grouped with GIT_DIR/GIT_WORK_TREE in an
// earlier version of this comment: it *fences* git's own upward walk at
// a directory boundary the operator explicitly set, so dropping it lets
// this probe walk straight past a boundary the operator's own git
// refuses to cross — surfacing an ancestor repository's identity as the
// key when the operator's git would say "not a git repository" for that
// same directory. That's not a weaker fallback like the config-location
// variables above; it's a wrong key. Verified by direct repro: the same
// `git rev-parse --git-common-dir` that walks up and finds a repo with
// no ceiling set fails outright once GIT_CEILING_DIRECTORIES names an
// intermediate directory.
//
// This allowlist can never be proven complete for every variable git
// might read a trust setting or discovery boundary from — same as the
// variables outside it can't be proven complete for every
// discovery-redirecting variable. The difference is consequence, not
// risk: missing a redirecting variable could silently point discovery at
// the wrong repository; missing one of these makes the probe either too
// weak (a config-location variable, costing the realpath fallback) or
// too strong (a boundary variable, costing a wrong key) relative to what
// the operator's own git would do — real, but the first is low-stakes
// and the second is why GIT_CEILING_DIRECTORIES isn't optional the way a
// "nice to have" candidate would be.
const MINIMAL_GIT_ENV_KEYS = ['PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'windir', 'HOMEDRIVE', 'HOMEPATH', 'TEMP', 'TMP', 'XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM', 'GIT_CEILING_DIRECTORIES'] as const;

// `execFileSync('git', ...)` resolves the bare command name against PATH
// — and, since Node chdirs to `cwd` before resolving it, against the
// TARGET directory, not this process's own invocation directory. Every
// probe in this file that accepts an externally-influenced `cwd` (a
// Codex-attached thread's own directory, not this process's own) spawns
// `git` this way. A PATH containing an empty entry (POSIX treats a
// leading, trailing, or doubled `:` as one, per execvp(3)) or a relative
// one (`.`, `bin`) resolves against that target directory — letting a
// file literally named `git` sitting there run instead of the real one,
// under this process's own account. Confirmed by direct repro:
// `execFileSync('git', ..., { cwd: attackerDir, env: { PATH: '' } })`
// ran a planted `./git` script in `attackerDir`, not the real
// executable, with a plain empty PATH — no symlink, no PATH-order trick
// needed. Stripping non-absolute entries here, in the shared allowlist
// builder, is the one fix that reaches every probe in this file built
// from its result, rather than hardening the one call site a review
// happens to read next; a sibling call site outside this file that never
// routes through `minimalGitEnv()` at all (and the pre-existing,
// untouched-by-this-PR `runGit`/`readWorktreeFromGit` site inside this
// same file, which defaults to the full ambient `process.env`) carry a
// RELATED but DISTINCT risk, tracked in tiann/hapi#2993 — that issue is
// about those sites inheriting `GIT_DIR`/`GIT_WORK_TREE`/
// `GIT_COMMON_DIR` unfiltered (ambient env redirects WHICH repo git
// resolves), not this PATH-bare-command-resolution problem, which #2993
// as filed never mentions. Noted there rather than claimed as already
// covered by it: the fix #2993 proposes (an explicit minimal env
// excluding the GIT_DIR family) wouldn't by itself close this PATH
// hazard unless it also strips non-absolute PATH entries the way this
// function does.
// Accepted cost, stated rather than left silent: a setup whose `git` is
// reachable ONLY via a relative or empty PATH entry stops resolving
// entirely — `resolveGitExecutable` (above) does its own candidate
// search in plain JS, with no further OS-level default search path
// behind it the way a bare `'git'` string handed to `execFileSync`
// would have had, so there's nothing left to fall through to once the
// filtered PATH has nothing absolute in it. Not a real configuration
// for a programmatically-invoked subprocess (a human's interactive
// shell might tolerate it; a probe that never prompts can't), and an
// operator actually depending on it has a problem well beyond this probe.
//
// Returns `undefined`, not an empty string, when every entry is
// filtered out: `PATH: ''` is NOT equivalent to omitting the key.
// Confirmed by direct repro before trusting this distinction — an empty
// string is still a *present* PATH value, and Node/the OS still treat it
// as containing exactly the one risk this function exists to remove (an
// empty entry resolves against `cwd`), so a planted `git` in the target
// directory ran under `env: { PATH: '' }` exactly as it did before any
// filtering. Omitting the key, not emptying it, is
// what actually degrades to "stops resolving via the operator's own
// PATH" rather than silently reopening the same hole this filters.
function pathEntriesWithoutRelative(rawPath: string): string | undefined {
    const filtered = rawPath
        .split(delimiter)
        .filter((entry) => isAbsolute(entry))
        .join(delimiter);
    return filtered.length > 0 ? filtered : undefined;
}

// `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_SYSTEM`, `HOME`, `USERPROFILE`, and
// `XDG_CONFIG_HOME` are each a single FILE or directory path, not a
// search list like PATH — so a relative value doesn't need "strip the
// dangerous entries, keep the rest" (there's only ever one entry); it
// needs "anchor it against the right base directory instead of letting
// it resolve wherever the subprocess happens to run." Confirmed by
// direct repro for both `GIT_CONFIG_GLOBAL` and `HOME` before fixing:
// each, left relative, picked up a planted config file from the probe's
// target directory instead of the operator's real one. An earlier
// version of this comment treated this as a residual to defer rather
// than fix, reasoning that no strip-and-keep-rest fix was available —
// true, and not the question that mattered: the available fix was
// resolve-if-relative, not strip, the same answer a correct observation
// to the wrong question kept hiding elsewhere in this file tonight.
// Anchored against `getInvokedCwd()` (this process's own invocation
// directory, already used elsewhere in this file for the identical
// reason) rather than `process.cwd()` directly, for the one case they
// can differ — an explicit `HAPI_INVOKED_CWD` override.
//
// An empty string is passed through UNCHANGED, never anchored. Not
// because empty happens to be safe for all five keys — it isn't the
// same kind of safe twice: confirmed by direct repro that an empty
// `XDG_CONFIG_HOME` specifically means "use the default,
// `$HOME/.config`" (anchoring it to a real directory broke that,
// making git look there instead of applying its own default), while
// an empty `GIT_CONFIG_GLOBAL` means something different again
// ("disabled," same as unset) — and `HOME`/`USERPROFILE` were never
// checked for a third meaning. The property this relies on isn't "we
// verified what empty means for each key and it's fine" — that would
// only be as good as the verification, and a sixth anchored key later
// would need the same check repeated. It's structural: passing a value
// through unchanged preserves WHATEVER it already meant to git, for
// any key, without this function needing a semantic model of each one
// at all. Anchoring a non-empty relative value is still correct and
// still needed (a relative path has no comparably special meaning to
// preserve), but "empty" and "relative-but-present" are genuinely
// different cases this function must not collapse into one.
function anchorIfRelative(value: string): string {
    if (value === '') return value;
    return isAbsolute(value) ? value : resolve(getInvokedCwd(), value);
}

export function minimalGitEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const key of MINIMAL_GIT_ENV_KEYS) {
        const value = process.env[key];
        if (value === undefined) continue;
        if (key === 'PATH') {
            const filtered = pathEntriesWithoutRelative(value);
            if (filtered !== undefined) env[key] = filtered;
            continue;
        }
        if (key === 'HOME' || key === 'USERPROFILE' || key === 'XDG_CONFIG_HOME' || key === 'GIT_CONFIG_GLOBAL' || key === 'GIT_CONFIG_SYSTEM') {
            env[key] = anchorIfRelative(value);
            continue;
        }
        env[key] = value;
    }
    return env;
}

function readWorktreeFromEnv(): WorktreeInfo | null {
    const basePath = process.env.HAPI_WORKTREE_BASE_PATH?.trim();
    const branch = process.env.HAPI_WORKTREE_BRANCH?.trim();
    const name = process.env.HAPI_WORKTREE_NAME?.trim();
    const worktreePath = process.env.HAPI_WORKTREE_PATH?.trim();
    const createdAtRaw = process.env.HAPI_WORKTREE_CREATED_AT?.trim();

    if (!basePath || !branch || !name || !worktreePath || !createdAtRaw) {
        return null;
    }

    const createdAt = Number(createdAtRaw);
    if (!Number.isFinite(createdAt)) {
        return null;
    }

    // Terminals inherit these variables; after a `cd` out of the worktree they describe another checkout.
    const cwd = getInvokedCwd();
    const fromWorktree = relative(normalizePath(worktreePath, cwd), normalizePath(cwd, cwd));
    if (fromWorktree === '..' || fromWorktree.startsWith(`..${sep}`) || isAbsolute(fromWorktree)) {
        return null;
    }

    return {
        basePath,
        branch,
        name,
        worktreePath,
        createdAt
    };
}

function readWorktreeFromGit(): WorktreeInfo | null {
    const env = process.env;
    const start = Date.now();
    let result: WorktreeInfo | null = null;

    try {
        const cwd = physicalDir(getInvokedCwd());
        if (cwd === undefined) {
            return null;
        }

        const isInside = runGit(['rev-parse', '--is-inside-work-tree'], cwd, env);
        if (isInside !== 'true') {
            return null;
        }

        const gitDir = runGit(['rev-parse', '--git-dir'], cwd, env);
        const gitCommonDir = runGit(['rev-parse', '--git-common-dir'], cwd, env);
        if (!gitDir || !gitCommonDir) {
            return null;
        }

        const resolvedGitDir = normalizePath(gitDir, cwd);
        const resolvedGitCommonDir = normalizePath(gitCommonDir, cwd);
        if (resolvedGitDir === resolvedGitCommonDir) {
            return null;
        }

        const worktreeRoot = runGit(['rev-parse', '--show-toplevel'], cwd, env);
        if (!worktreeRoot) {
            return null;
        }
        const worktreePath = normalizePath(worktreeRoot, cwd);
        const basePath = dirname(resolvedGitCommonDir);

        const branch = runGit(['symbolic-ref', '--short', 'HEAD'], cwd, env)
            ?? runGit(['rev-parse', '--short', 'HEAD'], cwd, env);
        if (!branch) {
            return null;
        }

        result = {
            basePath,
            branch,
            name: basename(worktreePath),
            worktreePath,
            createdAt: readCreatedAt(worktreePath)
        };
        return result;
    } finally {
        const elapsedMs = Date.now() - start;
        logger.debug(`[WORKTREE] Git probe ${result ? 'hit' : 'miss'} in ${elapsedMs}ms`);
    }
}

// This spawn deliberately does NOT route through `minimalGitEnv()` (so
// it doesn't get that helper's PATH-stripping fix either) — pre-existing.
// Its GIT_DIR/GIT_WORK_TREE/GIT_COMMON_DIR ambient-inheritance exposure
// (not the PATH one) is tracked in tiann/hapi#2993 alongside four
// sibling call sites outside this file with the identical shape. Do not
// "complete" it here: that fix is one change across all five, not a
// second one-off here, and it wouldn't cover the PATH hazard anyway
// unless deliberately widened to.
function runGit(args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env): string | null {
    try {
        const output = execFileSync('git', args, {
            cwd,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
            env
        });
        // Strip only the trailing record terminator, not every leading and
        // trailing whitespace character: these are path-valued outputs on
        // POSIX, where a trailing space in a directory name is legal. A
        // blanket `.trim()` would silently corrupt that path into a
        // different, truncated one that can itself be a real, existing,
        // unrelated directory — the same risk as the other sites in this
        // field's lifetime, just at the string-handling layer instead of a
        // logic one.
        //
        // Strips a bare `\n` only, never an optional leading `\r` too: git's
        // plumbing commands (rev-parse included) always terminate with a
        // bare LF on every platform, by long-standing design, specifically
        // so scripts can parse the output predictably — never CRLF. So any
        // `\r` immediately before that final `\n` can only be a real,
        // legal-on-POSIX trailing carriage return that's part of the path
        // itself, never git's own line ending. Consuming it as if it were
        // would truncate the path the same way a blanket `.trim()` would.
        const trimmed = output.replace(/\n$/, '');
        return trimmed.length > 0 ? trimmed : null;
    } catch {
        return null;
    }
}

function normalizePath(rawPath: string, cwd: string): string {
    const resolved = isAbsolute(rawPath) ? rawPath : resolve(cwd, rawPath);
    try {
        return realpathSync(resolved);
    } catch {
        return resolved;
    }
}

function readCreatedAt(worktreePath: string): number {
    try {
        const stat = statSync(worktreePath);
        const birthtimeMs = Math.round(stat.birthtimeMs);
        if (Number.isFinite(birthtimeMs) && birthtimeMs > 0) {
            return birthtimeMs;
        }
        const ctimeMs = Math.round(stat.ctimeMs);
        if (Number.isFinite(ctimeMs) && ctimeMs > 0) {
            return ctimeMs;
        }
    } catch {
        return Date.now();
    }
    return Date.now();
}
