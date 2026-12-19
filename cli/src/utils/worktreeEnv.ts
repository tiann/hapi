import { execFileSync } from 'node:child_process';
import { lstatSync, realpathSync, statSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';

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
    // or bare candidate can. And even for the directory/bare shapes that
    // DO need the fence, there's a cheaper path than omitting outright:
    // run the probe unfenced (same as bareRepoCandidateIsValid already
    // does) and validate the result against what `gitEntry.at`'s own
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
    // `resolveWithoutCeiling`'s directory/bare branch: the ceiling
    // already bounds discovery to at-or-within `gitEntry.at`, and git
    // validates a candidate's own structural correctness (HEAD, for a
    // `.git` directory or bare repo) *before* it ever reads that
    // candidate's `commondir` file — confirmed by direct repro, including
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
    return normalizePath(gitCommonDir, resolvedDir);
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
// - A `.git` *directory* or bare candidate needs a *separate* validation
//   probe, `--absolute-git-dir`, rather than comparing `--git-common-dir`
//   against `gitEntry.at`'s own entry directly: a `.git` directory (or a
//   bare repo) can legitimately carry its own `commondir` file
//   redirecting the shared object store elsewhere, in which case
//   `--git-common-dir`'s CORRECT answer is that redirected location, not
//   `gitEntry.at/.git` — confirmed by direct repro before trusting it,
//   including that `--absolute-git-dir` still correctly reports
//   `gitEntry.at`'s own administrative directory in that case (it answers
//   "which gitdir is git using", not "where does its shared data live"),
//   and that it ALSO still correctly escapes to the enclosing repository
//   for the already-covered broken-checkout case. So `--absolute-git-dir`
//   is what confirms git didn't skip past the candidate; `--git-common-dir`
//   is the value actually trusted once that's confirmed, even when the
//   two differ.
function resolveWithoutCeiling(resolvedDir: string, gitEntry: { at: string; kind: GitEntryKind }, env: NodeJS.ProcessEnv): string | undefined {
    const result = runCanonicalKeyProbe(['rev-parse', '--git-common-dir'], resolvedDir, env, 'git-common-dir-unfenced');
    if (!result) return undefined;
    let resolved: string;
    try {
        resolved = normalizePath(result, resolvedDir);
    } catch {
        return undefined;
    }
    if (gitEntry.kind === 'file') return resolved;
    let expected: string;
    try {
        expected = gitEntry.kind === 'bare' ? realpathSync(gitEntry.at) : realpathSync(join(gitEntry.at, '.git'));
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
// 3. A dangling `.git` symlink can't simply be treated as "found, let the
//    git subprocess sort it out": for a directory that's its own repo
//    with nothing above it, git's probe does fail there, landing on the
//    omit path correctly — but for a directory NESTED inside another
//    checkout, git's own setup code treats the failed stat as nonfatal
//    and keeps walking upward, landing on the ENCLOSING repository's real
//    identity instead of failing at all (confirmed against git's own
//    source: https://github.com/git/git/blob/v2.47.3/setup.c#L1491-L1565,
//    and by direct repro — `git rev-parse --git-common-dir` from inside a
//    nested checkout whose own `.git` symlink is dangling returns the
//    *outer* repo's common dir, exit 0, not a failure). That's a present,
//    wrong key — the outer's, for a directory that has (or will again
//    have) its own identity the moment the symlink target returns — not
//    the safe, weaker omission this mechanism exists to prefer. So a
//    `.git` entry that's specifically a symlink must have its *target*
//    checked for reachability before this walk trusts "found" at all;
//    a file or directory `.git` has no such target to check.
// Only needed to pick a validation strategy when the ceiling itself
// can't be represented (see resolveWithoutCeiling): a `.git` FILE's
// expected common-dir can be anywhere (it names the primary checkout,
// which this walk never visits), but a `.git` DIRECTORY's or a bare
// repo's expected common-dir is derivable purely from `at` itself.
type GitEntryKind = 'file' | 'directory' | 'bare';

type GitEntrySearchResult =
    | { state: 'found'; at: string; kind: GitEntryKind }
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
        const gitPath = join(current, '.git');
        const gitEntry = lstatEntryExists(gitPath);
        if (gitEntry === 'indeterminate') return { state: 'indeterminate' };
        if (gitEntry) {
            const dangling = dotGitSymlinkIsDangling(gitPath);
            if (dangling === 'indeterminate') return { state: 'indeterminate' };
            // Don't let 'found' stand for a dangling symlink: see point 3
            // in this function's own doc comment above. The caller also
            // fences git's own subprocess at this directory regardless
            // (see withDiscoveryCeiling), covering invalidity shapes this
            // filesystem-only check can't enumerate up front — a `.git`
            // directory missing HEAD, for one — but the dangling-symlink
            // case is cheap to catch here without ever spawning git at all.
            if (dangling) return { state: 'indeterminate' };
            const kind = gitEntryKind(gitPath);
            if (kind === 'indeterminate') return { state: 'indeterminate' };
            return { state: 'found', at: current, kind };
        }
        const bareSignature = bareRepoSignatureAt(current);
        if (bareSignature === 'indeterminate') return { state: 'indeterminate' };
        if (bareSignature === 'found') {
            const validity = bareRepoCandidateIsValid(current);
            if (validity === 'indeterminate') return { state: 'indeterminate' };
            if (validity === 'valid') return { state: 'found', at: current, kind: 'bare' };
            // 'not-valid' falls through to continue the walk upward,
            // exactly as if bareRepoSignatureAt itself had returned
            // 'not-found' — see bareRepoCandidateIsValid's own doc
            // comment for why a structurally plausible candidate still
            // needs this.
        }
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

// A bare repository has no `.git` entry anywhere — the directory *is* the
// repository, with `HEAD`, `objects`, and `refs` directly inside it. Real
// git's own discovery recognizes being invoked directly inside one of
// these (that's how `cd some.git && git log` works on a bare clone
// without GIT_DIR ever being set), so a `.git`-entry-only check
// incorrectly treats a session whose directory is a bare repo the same
// as a plain, non-git folder — silently omitting a key for a directory
// that genuinely has a git identity. Checked at every level of the walk
// in `hasGitEntryAtOrAbove`, alongside the `.git`-entry check right next
// to it, for the same reason the rest of this walk mirrors git's own
// discovery rather than a narrower approximation of it.
//
// Existence alone isn't enough: an ordinary checkout subdirectory that
// happens to contain its own files or folders literally named `HEAD`,
// `objects`, and `refs` would pass a bare-existence check — and once
// treated as a bare-repo candidate, this walk's caller fences discovery
// there, confirmed by direct repro to make git refuse to find the REAL
// enclosing checkout it should have resolved to instead (losing a valid
// key, not persisting a wrong one — still a regression this check must
// not cause). Checking each entry's *type* (`HEAD` a file, `objects` and
// `refs` directories — the shape every real bare repo and non-bare
// `.git` directory share) is enough to reject that false positive and
// let the walk continue upward to the real repository, without needing
// to parse `HEAD`'s content or validate the object store itself.
//
// A bare repository can ALSO carry its own `commondir` file redirecting
// its shared object store elsewhere — the same legitimate redirect
// `resolveWithoutCeiling` validates for a `.git` *directory* candidate,
// just without a `.git` wrapper around it. When that's the layout,
// `objects`/`refs` genuinely don't exist directly under `dir` at all —
// they live at the redirected location — so requiring them unconditionally
// loses the key before git is ever invoked, not merely before the
// semantic validation step below runs. A `commondir` *file* present
// alongside `HEAD` is accepted as an alternative structural signature for
// exactly this reason; `bareRepoCandidateIsValid` still does the real
// semantic check against git itself afterward, so accepting this shape
// here doesn't weaken the false-positive protection above — an unrelated
// subdirectory that happens to contain files literally named `HEAD` and
// `commondir` still gets caught there, the same way a garbage `HEAD`
// content candidate already is.
function bareRepoSignatureAt(dir: string): 'found' | 'not-found' | 'indeterminate' {
    const head = entryIsExpectedType(join(dir, 'HEAD'), 'file');
    if (head !== 'found') return head;
    const commondir = entryIsExpectedType(join(dir, 'commondir'), 'file');
    if (commondir === 'indeterminate') return 'indeterminate';
    if (commondir === 'found') return 'found';
    for (const name of ['objects', 'refs']) {
        const entry = entryIsExpectedType(join(dir, name), 'directory');
        if (entry !== 'found') return entry;
    }
    return 'found';
}

// Structurally plausible isn't semantically valid: HEAD existing as a
// file doesn't mean its *content* is a valid ref or SHA. Confirmed by
// direct repro: git correctly skips a candidate with garbage HEAD
// content and resolves the enclosing repository's identity on its own,
// unfenced, no ceiling involved at all — so trusting bareRepoSignatureAt's
// structural "found" and fencing discovery there (as every other 'found'
// case in this file does) would block that correct behavior instead of
// helping it. Validated here against git itself, unfenced, scoped to
// exactly this directory: only if git's own unconstrained answer agrees
// the candidate IS the repository (not an ancestor it fell through to)
// does the caller trust 'found' and go on to fence the real probe there.
//
// Same two-probe shape as `resolveWithoutCeiling`'s directory-candidate
// validation, for the same reason: `--git-common-dir`'s correct answer
// for a bare repo carrying its own `commondir` redirect is that
// redirected location, not `dir` itself, so comparing it directly against
// `realDir` would reject a legitimate redirect exactly like it would
// reject a genuine upward escape — the two can't be told apart from
// `--git-common-dir` alone. `--absolute-git-dir` answers "is `dir` itself
// the administrative directory git is using" independently of where its
// shared store lives, so it's what confirms no escape happened;
// `--git-common-dir` is the value actually trusted as the key once that's
// confirmed, even when the two differ.
function bareRepoCandidateIsValid(dir: string): 'valid' | 'not-valid' | 'indeterminate' {
    const result = runCanonicalKeyProbe(['rev-parse', '--git-common-dir'], dir, minimalGitEnv(), 'bare-repo-candidate-validation');
    if (!result) return 'indeterminate';
    let resolved: string;
    let realDir: string;
    try {
        resolved = normalizePath(result, dir);
        realDir = realpathSync(dir);
    } catch {
        return 'indeterminate';
    }
    const absoluteGitDir = runCanonicalKeyProbe(['rev-parse', '--absolute-git-dir'], dir, minimalGitEnv(), 'bare-repo-absolute-git-dir-validation');
    if (!absoluteGitDir) return 'indeterminate';
    let resolvedAbsoluteGitDir: string;
    try {
        resolvedAbsoluteGitDir = normalizePath(absoluteGitDir, dir);
    } catch {
        return 'indeterminate';
    }
    return resolvedAbsoluteGitDir === realDir ? 'valid' : 'not-valid';
}

// Follows symlinks deliberately (statSync, not lstatSync): a bare repo's
// HEAD/objects/refs being symlinks to the expected type is still a
// plausible layout, and what matters here is the effective type git
// itself would see, not whether a layer of indirection is involved.
function entryIsExpectedType(path: string, expected: 'file' | 'directory'): 'found' | 'not-found' | 'indeterminate' {
    let stat;
    try {
        stat = statSync(path);
    } catch (error) {
        const code = typeof error === 'object' && error !== null && 'code' in error ? (error as { code?: unknown }).code : undefined;
        return code === 'ENOENT' ? 'not-found' : 'indeterminate';
    }
    const matches = expected === 'file' ? stat.isFile() : stat.isDirectory();
    return matches ? 'found' : 'not-found';
}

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

// Only a `.git` *symlink* can be "dangling" — a file or directory `.git`
// has no separate target to lose. `lstatSync` first (never follows),
// then `statSync` (always follows) only if that confirms it's actually a
// symlink: calling `statSync` on a `.git` file or directory would be
// harmless but pointless, since there's nothing for it to resolve.
function dotGitSymlinkIsDangling(path: string): boolean | 'indeterminate' {
    let isSymlink: boolean;
    try {
        isSymlink = lstatSync(path).isSymbolicLink();
    } catch (error) {
        const code = typeof error === 'object' && error !== null && 'code' in error ? (error as { code?: unknown }).code : undefined;
        return code === 'ENOENT' ? false : 'indeterminate';
    }
    if (!isSymlink) return false;
    try {
        statSync(path);
        return false;
    } catch (error) {
        const code = typeof error === 'object' && error !== null && 'code' in error ? (error as { code?: unknown }).code : undefined;
        return code === 'ENOENT' ? true : 'indeterminate';
    }
}

// Called only once the caller has already confirmed the entry exists
// and (if a symlink) isn't dangling — statSync here reports the
// effective type git itself would see, following any indirection, the
// same reasoning entryIsExpectedType uses below.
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

// Captures stderr purely for the debug log below, never to branch on: see
// discoverGitCommonDir's doc comment for why classifying this text
// stopped being worth its unbounded, version/locale-dependent upkeep.
function runCanonicalKeyProbe(args: string[], dir: string, env: NodeJS.ProcessEnv, label: string): string | null {
    try {
        const output = execFileSync('git', args, {
            cwd: dir,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
            env
        });
        const trimmed = output.replace(/\n$/, '');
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

export function minimalGitEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const key of MINIMAL_GIT_ENV_KEYS) {
        const value = process.env[key];
        if (value !== undefined) env[key] = value;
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

    return {
        basePath,
        branch,
        name,
        worktreePath,
        createdAt
    };
}

function readWorktreeFromGit(): WorktreeInfo | null {
    const cwd = getInvokedCwd();
    const env = process.env;
    const start = Date.now();
    let result: WorktreeInfo | null = null;

    try {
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
