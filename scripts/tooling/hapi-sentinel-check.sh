#!/usr/bin/env bash
# hapi-sentinel-check — assert a layer's BEHAVIOUR survived into the composed tree.
#
# WHY: ancestry containment is not presence. A layer can be a provable ancestor
# of the tip (`git rev-list --count <layer> ^<tip>` = 0) while a later
# conflict-resolution-by-rewrite has silently deleted its code. Three confirmed
# losses in four days, every one found by accident when somebody tried to USE
# the missing thing:
#
#   2026-11-05  pingPeer.ts      resolve-by-agentSessionId (#1203) deleted by a
#                                "clear remat verify failures" rewrite. Invisible
#                                for three days; surfaced as agents unable to
#                                cite each other by durable id.
#   2026-11-09  RenameSessionDialog.tsx  upstream #2072's title-lock gone; its
#                                commit IS an ancestor. Found by a peer with
#                                nothing to attach an FUE callout to.
#   2026-11-09  startHappyServer.ts  search_content nearly dropped from the
#                                advertised tool list mid-merge — caught only
#                                because an unrelated typecheck failed.
#
# Tests cannot catch this class: the 11-05 loss passed `--verify` because no
# test covered the deleted feature. Typecheck cannot either — nothing breaks
# when a feature stops being offered. So assert the symbol directly.
#
# Manifest syntax (optional, per layer; unknown keys are ignored by
# parse-driver-manifest.mjs, so this cannot break a remat):
#
#   - branch: driver/foo
#     sentinel: someSymbolOnTheCallPath
#     sentinel_path: cli/src/modules/foo/foo.ts     # optional, narrows the grep
#
# Prefer a symbol on the CALL PATH over a declaration: a declaration can survive
# while its only caller is deleted, which is the same adjacent-question trap.
#
# Usage:
#   hapi-sentinel-check [--tree <dir>] [--manifest <file>] [--quiet]
#
# Exit: 0 all declared sentinels present · 1 one or more missing · 2 usage error.
set -euo pipefail

err() { echo "hapi-sentinel-check: $*" >&2; }
die() { err "$*"; exit 2; }
say() { [[ "$QUIET" == "1" ]] || echo "$*"; }

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TREE="${HAPI_DRIVER:-$HOME/coding/hapi/driver}"
MANIFEST=""
QUIET=0
AUTO=0
REQUIRED=0
REQFILE=""
SINGLE_PARENT=""
AUTO_PARENTS=""
ADJUDICATIONS=""
ALLOW_DIRTY=0

while [[ $# -gt 0 ]]; do
    case "$1" in
        --tree) TREE="$2"; shift 2 ;;
        --manifest) MANIFEST="$2"; shift 2 ;;
        --quiet) QUIET=1; shift ;;
        --auto) AUTO=1; shift ;;
        --required) REQUIRED=1; shift ;;
        --required-file) REQFILE="$2"; shift 2 ;;
        --single-parent) SINGLE_PARENT="$2"; shift 2 ;;
        --parents) AUTO_PARENTS="$2"; shift 2 ;;
        --adjudications) ADJUDICATIONS="$2"; shift 2 ;;
        --allow-dirty) ALLOW_DIRTY=1; shift ;;
        # --auto-sample is gone: --auto now reads every identifier, so there is
        # nothing to size. Accepted and ignored so an older caller still runs.
        --auto-sample) err "--auto-sample is obsolete (coverage is complete); ignoring"; shift 2 ;;
        -h|--help) sed -n '2,38p' "$0"; exit 0 ;;
        *) die "unexpected arg: $1" ;;
    esac
done

[[ -d "$TREE" ]] || die "tree not found: $TREE"

# --single-parent: a file that exists on only ONE side of a merge had nothing to
# conflict with, so the resolution should be that parent's copy BYTE-FOR-BYTE.
# Any drift is a resolution error rather than a judgement call, which makes this
# the cheapest sentinel in the file: no declaration, no foresight, no sampling.
#
# It earned its place. On the 11-22 absorb it was the check that found
# cli/src/modules/common/opencodeSessions.test.ts had silently lost one line of
# its subprocess preamble (`import { join } from 'node:path'`) — 14 failures
# from a file nobody had reason to suspect, because it only ever existed on one
# side. It also found a 39-line import block collapsed to a single
# 1,400-character line in hub/src/sync/overseerEntity.ts.
#
# Drift is reported, not judged: adapting a single-parent file to the merged
# APIs around it is legitimate, and so is an intentional reformat. The check
# says "justify this", the same contract as presence-audit.
if [[ -n "$SINGLE_PARENT" ]]; then
    git -C "$TREE" rev-parse --verify "${SINGLE_PARENT}^2" >/dev/null 2>&1 \
        || die "--single-parent needs a MERGE commit (no second parent on $SINGLE_PARENT)"
    sp_tmp="$(mktemp -d)"
    trap 'rm -rf "$sp_tmp"' EXIT
    git -C "$TREE" ls-tree -r --name-only "${SINGLE_PARENT}^1" | sort > "$sp_tmp/p1"
    git -C "$TREE" ls-tree -r --name-only "${SINGLE_PARENT}^2" | sort > "$sp_tmp/p2"
    git -C "$TREE" ls-files | sort > "$sp_tmp/mine"
    sp_checked=0; sp_drift=0
    for side in 1 2; do
        other=$(( side == 1 ? 2 : 1 ))
        comm -23 "$sp_tmp/p$side" "$sp_tmp/p$other" | comm -12 - "$sp_tmp/mine" > "$sp_tmp/only$side"
        while IFS= read -r f; do
            [[ -n "$f" ]] || continue
            [[ -f "$TREE/$f" ]] || continue
            sp_checked=$((sp_checked+1))
            if ! git -C "$TREE" show "${SINGLE_PARENT}^${side}:$f" 2>/dev/null \
                 | diff -q - "$TREE/$f" >/dev/null 2>&1; then
                # `|| true` is load-bearing: diff exits 1 when the files differ,
                # pipefail propagates that out of the command substitution, and
                # set -e then killed the whole run at the FIRST drift it found —
                # reporting nothing and exiting 1, which reads exactly like a
                # clean-but-failing check.
                n=$( { git -C "$TREE" show "${SINGLE_PARENT}^${side}:$f" 2>/dev/null | diff - "$TREE/$f" || true; } | wc -l)
                echo "DRIFT    $f" >&2
                echo "         present only on parent $side, but differs from it ($n diff line(s))" >&2
                sp_drift=$((sp_drift+1))
            fi
        done < "$sp_tmp/only$side"
    done
    say ""
    say "single-parent: $sp_checked file(s) checked, $sp_drift diverged"
    if [[ "$sp_drift" -gt 0 ]]; then
        err "$sp_drift single-parent file(s) differ from the only parent that had them."
        err "Each is either a resolution error or a deliberate adaptation — say which."
        exit 1
    fi
    exit 0
fi
# Default to the manifest INSIDE the composed tree: that is the one the remat
# actually used, not whatever the mirror happens to have checked out.
[[ -n "$MANIFEST" ]] || MANIFEST="$TREE/config/driver-manifest.yaml"
# --required asserts the required SURFACE and is documented as independent of
# any layer, so it must not need a manifest. It used to die here first, which
# meant a required-surface run against a tree without a manifest failed for a
# reason that had nothing to do with the surface — the kind of wrong-reason
# non-zero that reads as a real verdict.
if [[ "$REQUIRED" -ne 1 ]]; then
    [[ -f "$MANIFEST" ]] || die "manifest not found: $MANIFEST"
fi



# --auto: derive the check from each layer's own diff instead of a declaration.
#
# Declared sentinels only protect features somebody already thought to protect,
# and every real loss so far was one nobody imagined. This mode needs no
# foresight: take the identifiers the layer ADDED relative to its base, and
# assert they are still present in the composed tree. If a conflict resolution
# deleted the layer's code, its own identifiers go missing and this says so.
#
# COVERAGE IS COMPLETE, AND THAT MATTERS. The first implementation sampled
# `sort -u | head -40` per layer "to bound remat cost". That was not a sample,
# it was an ALPHABETICAL PREFIX: it over-weighted SCREAMING_CASE constants and
# never reached the tail of the alphabet, and because it reported `ok` on the
# layers it had only partly read, the blindness was invisible. Two consecutive
# sweeps over the SAME tip returned different real losses, purely because an
# unrelated change shifted where the cut line fell. A cap that is also an
# ordering silently decides what you never look at.
#
# The fix was to stop sampling. One `git grep -o` pass extracts every
# identifier in the composed tree (~1.6s for 43k names across a 90-layer soup);
# each layer is then a `comm` against that set, which costs nothing. Full
# coverage is now cheaper than the sample was.
#
# KNOWN NOISE, and what is deliberately NOT filtered. Hex-looking tokens are
# dropped — `driver/job-complete-wake` was flagged for `c88c8925` and
# `eb72fcacc7c8`, two halves of a UUID in a test fixture. English words inside
# string literals are NOT dropped (`Adopting`, `Likely`, from a changed log
# message) even though they are noise, because the same filter would blind the
# tool to quoted identifiers like `'search_content'` — and a tool name silently
# dropped from an advertised list is exactly the loss this exists to catch.
# Prefer a few readable false positives over a silent hole.
#
# COMMENT LINES ARE EXCLUDED. First run over 90 layers: 5 flagged, 3 false
# positives, and two of those three were identifiers that only ever appeared in
# PROSE — `driver/a2a-2251-strict-delta` named `pingPeerOptions` in a comment
# explaining a test it was DELETING, and `driver/247-deliberate-fleet-push`
# used the word `Unattended` in a doc comment that was later reworded (all four
# of its exported functions are present). Neither was ever behaviour, so
# neither could be lost. Dropping `//`, `/*`, `*` and `#` lines takes precision
# from 2/5 to 2/3 for free.
#
# The irreducible false positive is a RENAME: `feat/tier-b-reattach-orphan-
# runner-children` declared `adoptedSession`, which a later refactor renamed to
# `adopted` while strengthening the behaviour. Treat every flag as "go look",
# never as "this is broken" — see the triage in
# docs/plans/2026-11-09-sentinel-auto-first-sweep-triage.md.
# Identifiers added by a ref relative to a base, code lines only.
#
# $3 selects the scope: 'all' (default) or 'src'. The split matters for the
# verdict. On the 11-23 sweep, 12 of 79 layers reported absent content and
# almost every named identifier turned out to have been TEST-ONLY on the layer
# — mock names, fixture strings, local consts in a `.test.ts`. A layer whose
# tests were merged or rewritten is not a layer whose feature was dropped, but
# the sweep called both "LOST" and so could not be used as a gate: too noisy to
# act on, which is the same way the alphabetical-prefix sampling failed.
# Source-scope absence is the feature signal; test-scope absence is reported
# but does not fail the run.
_sentinel_pool() {
    local scope="${3:-all}"
    local -a paths=('*.ts' '*.tsx' '*.mjs' '*.js')
    if [[ "$scope" == "src" ]]; then
        paths+=(':(exclude)*.test.ts' ':(exclude)*.test.tsx'
                ':(exclude)*.spec.ts' ':(exclude)*.spec.tsx'
                ':(exclude)*/test/*' ':(exclude)*/__tests__/*'
                ':(exclude)e2e/*' ':(exclude)*/e2e/*'
                ':(exclude)*-fixture.ts' ':(exclude)*-fixture.tsx')
    fi
    git -C "$TREE" diff "$1" "$2" -- "${paths[@]}" 2>/dev/null \
        | grep "^+" | grep -v "^+++" \
        | grep -vE "^\+[[:space:]]*(//|/\*|\*|#)" \
        | grep -oE "\b[A-Za-z_][A-Za-z0-9_]{5,}\b" \
        | grep -vE "^[0-9a-f]*[0-9][0-9a-f]*$" \
        | sort -u
}

run_auto() {
    local tip="$1" layers=0 flagged=0
    # Identifiers that exist in either merge parent's tip. Anything absent from
    # both was already gone before the merge (see the filter below).
    # Adjudicated supersessions. An identifier legitimately disappears when the
    # other side RENAMED or RELOCATED the thing that carries it — upstream moved
    # selectForkTranscriptPrefix into forkBoundary.ts in #2421 and deleted the
    # old module; the fork renamed restart_unsupported to restart_unavailable
    # because its guard covers a second case. Neither is lost content, but both
    # look identical to loss from a set difference. They are listed explicitly,
    # with a reason, and still PRINTED on every run — an adjudication that goes
    # quiet is just a suppression, and the first absorb was promoted green
    # precisely because its losses had gone quiet.
    local adjudicated="" adjused=""
    if [[ -n "$ADJUDICATIONS" ]]; then
        [[ -f "$ADJUDICATIONS" ]] || die "no such adjudications file: $ADJUDICATIONS (tool failure, not a finding)"
        adjudicated="$ADJUDICATIONS"
        adjused="$(mktemp)"
    fi
    local parentsyms=""
    if [[ -n "$AUTO_PARENTS" ]]; then
        parentsyms="$(mktemp)"
        local pref
        for pref in ${AUTO_PARENTS//,/ }; do
            git -C "$TREE" grep -h -oE "\b[A-Za-z_][A-Za-z0-9_]{5,}\b" "$pref" \
                -- '*.ts' '*.tsx' '*.mjs' '*.js' 2>/dev/null
        done | sort -u > "$parentsyms"
        [[ -s "$parentsyms" ]] || die "no identifiers extracted from --parents $AUTO_PARENTS (tool failure, not a finding)"
    fi
    # One pass over the composed tree yields every identifier in it (~1.6s for
    # 43k names on a 90-layer soup). Every layer is then a set difference, which
    # is free — so there is no sample and no cap, and the earlier
    # `sort -u | head -40` lottery is gone. See the header note.
    local tipsyms; tipsyms="$(mktemp)"
    trap 'rm -f "$tipsyms"' RETURN
    git -C "$TREE" grep -h -oE "\b[A-Za-z_][A-Za-z0-9_]{5,}\b" "$tip" \
        -- '*.ts' '*.tsx' '*.mjs' '*.js' 2>/dev/null | sort -u > "$tipsyms"
    [[ -s "$tipsyms" ]] || die "no identifiers extracted from $tip (tool failure, not a finding)"
    while IFS= read -r line; do
        [[ "$line" =~ ^[[:space:]]*-[[:space:]]*branch:[[:space:]]*(.+)$ ]] || continue
        local br; br="$(echo "${BASH_REMATCH[1]}" | sed 's/[[:space:]]*$//')"
        local ref="origin/$br"
        git -C "$TREE" rev-parse --verify --quiet "$ref" >/dev/null 2>&1 || ref="$br"
        git -C "$TREE" rev-parse --verify --quiet "$ref" >/dev/null 2>&1 || continue
        local base; base="$(git -C "$TREE" rev-list --max-count=1 "${ref}^" 2>/dev/null || true)"
        [[ -n "$base" ]] || continue
        # A SKIPPED layer (fat-tip gate) is legitimately absent from the tip.
        # Only an ABSORBED layer losing its content is the bug we are hunting.
        [[ "$(git -C "$TREE" rev-list --count "$ref" ^"$tip" 2>/dev/null || echo 1)" == "0" ]] || continue
        layers=$((layers+1))
        local pool; pool="$(_sentinel_pool "$base" "$ref")"
        local pool_n; pool_n="$(printf '%s\n' "$pool" | grep -c . || true)"
        [[ "$pool_n" -gt 0 ]] || { say "ok       $br  (no code identifiers added — nothing to lose)"; continue; }
        local names; names="$(comm -23 <(printf '%s\n' "$pool" | grep .) "$tipsyms" | tr '\n' ' ')"
        local absent; absent="$(printf '%s\n' "$names" | tr ' ' '\n' | grep -c . || true)"
        # Split the verdict by scope. Only a SOURCE-file identifier going
        # missing is a feature signal; a test-only one usually means the
        # layer's tests were merged or rewritten, which is expected during an
        # absorb and must not fail the gate.
        local srcpool; srcpool="$(_sentinel_pool "$base" "$ref" src)"
        local srcnames; srcnames="$(comm -12 \
            <(printf '%s\n' "$names" | tr ' ' '\n' | grep . | sort -u) \
            <(printf '%s\n' "$srcpool" | grep . | sort -u) | tr '\n' ' ')"
        # An identifier that is absent from BOTH merge parents' tips was already
        # gone before this merge — superseded or renamed by a later layer in the
        # fork's own history — so it cannot be a loss THIS merge caused. Without
        # this, the 11-23 sweep reported 10 layers lost and nearly every named
        # identifier (PerSessionSettingsButton, voiceFue, adoptedSession,
        # synthesizeTurnFallback, sessionStartCommand, clearStateDir) turned out
        # to be missing from the live fork tip as well. Flagging those makes the
        # sweep unusable as a gate: it cries wolf on the fork's own refactors.
        if [[ -n "$parentsyms" ]]; then
            srcnames="$(comm -12 \
                <(printf '%s\n' "$srcnames" | tr ' ' '\n' | grep . | sort -u) \
                "$parentsyms" | tr '\n' ' ')"
        fi
        if [[ -n "$adjudicated" ]]; then
            local keep="" nm
            for nm in $srcnames; do
                local row
                row="$(awk -F'\t' -v l="$br" -v n="$nm" \
                    '$1==l && $2==n { print; exit }' "$adjudicated")"
                if [[ -n "$row" ]]; then
                    say "adjudged $br  $nm — $(printf '%s' "$row" | cut -f3-)"
                    printf '%s\t%s\n' "$br" "$nm" >> "$adjused"
                else
                    keep="$keep $nm"
                fi
            done
            srcnames="$keep"
        fi
        local srcabsent; srcabsent="$(printf '%s\n' "$srcnames" | tr ' ' '\n' | grep -c . || true)"
        if [[ "$srcabsent" -gt 0 ]]; then
            echo "LOST     $br" >&2
            echo "         $srcabsent of $pool_n identifier(s) the layer added in SOURCE are absent from the composed tree:" >&2
            echo "         $srcnames" >&2
            if [[ "$absent" -gt "$srcabsent" ]]; then
                echo "         (plus $((absent - srcabsent)) test-only identifier(s) absent — not counted)" >&2
            fi
            # A layer whose diff-vs-parent is huge is not thin: its first parent
            # is not its real base, so the finding is real but the ATTRIBUTION
            # is coarse — the missing code may belong to a neighbour in the
            # range rather than to this branch's own commit.
            local fat; fat="$(git -C "$TREE" diff --shortstat "$base" "$ref" 2>/dev/null)"
            if [[ "$fat" =~ ([0-9]+)\ insertion ]] && [[ "${BASH_REMATCH[1]}" -gt 500 ]]; then
                echo "         note: fat diff vs first parent (${BASH_REMATCH[1]} insertions) — attribution to this branch is approximate" >&2
            fi
            flagged=$((flagged+1))
        elif [[ "$absent" -gt 0 ]]; then
            say "ok       $br  (all source identifiers intact; $absent test-only identifier(s) absent)"
        else
            say "ok       $br  (all $pool_n layer identifiers intact)"
        fi
    done < "$MANIFEST"
    say ""
    # A stale adjudication is worse than no adjudication: it is a standing
    # permission for an identifier to vanish, and it keeps that permission after
    # the reason for it is gone. If an entry matched nothing this run, the
    # identifier is back (or the layer was renamed) and the entry must go.
    local stale=0
    if [[ -n "$adjudicated" ]]; then
        local line layer ident
        while IFS=$'\t' read -r layer ident _; do
            [[ -z "$layer" || "$layer" == \#* ]] && continue
            if ! grep -qxF "$(printf '%s\t%s' "$layer" "$ident")" "$adjused" 2>/dev/null; then
                say "STALE    $layer  $ident — adjudication no longer applies; delete this entry"
                stale=$((stale + 1))
            fi
        done < "$adjudicated"
        rm -f "$adjused"
        [[ "$stale" -eq 0 ]] || say ""
    fi
    say "auto: $layers layer(s) checked in full against their own diffs, $flagged with missing content"
    [[ "$stale" -eq 0 ]] || say "auto: $stale stale adjudication(s) — the list is granting permission it no longer needs"
    [[ "$flagged" -eq 0 && "$stale" -eq 0 ]]
}


# --required: assert the soup's REQUIRED SURFACE, independent of any layer.
#
# A layer sentinel asks "did this layer survive". That cannot protect a symbol
# whose owning layer was re-cut away or that predates every current layer —
# which is precisely how `link_pr` vanished: carried for months by #1163, then
# dropped by a "restore fork tools" commit whose inventory simply omitted it,
# with no layer left claiming it.
#
# Entries live in config/soup-required-surface.yaml. Each is a promise that the
# symbol must be present on :3006 after a remat; a miss fails the rebuild.
run_required() {
    local file="$1" total=0 gone=0 sym path
    # Validate the file as YAML before trusting the line loop below.
    #
    # The loop is a tolerant line matcher: on 2026-11-22 a set of entries was
    # inserted one level too deep, which made them a nested sequence inside the
    # previous entry's mapping. yaml.safe_load threw; this loop happily counted
    # all 30. A gate that passes on a file every other consumer rejects is worse
    # than no gate, so parse it for real when a parser is available.
    if command -v python3 >/dev/null 2>&1; then
        local yaml_err
        if ! yaml_err="$(python3 -c '
import sys
try:
    import yaml
except ImportError:
    sys.exit(0)   # no parser here: fall through to the tolerant line loop
try:
    d = yaml.safe_load(open(sys.argv[1]))
except yaml.YAMLError as exc:
    mark = getattr(exc, "problem_mark", None)
    where = " at line %d col %d" % (mark.line + 1, mark.column + 1) if mark else ""
    sys.exit("%s%s" % (getattr(exc, "problem", None) or exc, where))
r = d.get("required") if isinstance(d, dict) else d
if not isinstance(r, list) or not r:
    sys.exit("required-surface file parsed to no entries")
for i, e in enumerate(r):
    if not isinstance(e, dict):
        sys.exit("entry %d is not a mapping (indentation?): %r" % (i, e))
    if not e.get("symbol") or not e.get("path"):
        sys.exit("entry %d missing symbol or path: %r" % (i, e))
' "$file" 2>&1)"; then
            err "required-surface file is malformed: ${yaml_err##*SystemExit: }"
            err "  $file"
            REQ_GONE=$((REQ_GONE + 1))
            return 1
        fi
    fi
    while IFS= read -r line; do
        if [[ "$line" =~ ^[[:space:]]*-[[:space:]]*symbol:[[:space:]]*(.+)$ ]]; then
            [[ -n "${sym:-}" ]] && { _req_one "$sym" "${path:-}"; }
            sym="$(echo "${BASH_REMATCH[1]}" | sed 's/[[:space:]]*$//; s/^"//; s/"$//')"
            path=""
            total=$((total+1))
            continue
        fi
        if [[ "$line" =~ ^[[:space:]]+path:[[:space:]]*(.+)$ ]]; then
            path="$(echo "${BASH_REMATCH[1]}" | sed 's/[[:space:]]*$//')"
        fi
    done < "$file"
    [[ -n "${sym:-}" ]] && _req_one "$sym" "${path:-}"
    say ""
    say "required surface: $total entr(ies) checked, $REQ_GONE missing"
    [[ "$REQ_GONE" -eq 0 ]]
}

REQ_GONE=0

# Name the layer(s) that SUPPLY a missing surface.
#
# Why this exists: on 2026-11-28 a remat lost 10 required surfaces at once
# (search_peers, archive_peer, link_issue, display_links, set_voice_mode,
# github_issue...). The gate correctly refused to promote, but it reported only
# "absent from <path>", so working out WHY cost a long manual hunt across the
# manifest. The answer turned out to be mechanical: the fat-tip gate had
# refused `feat/archive-peer-2020` ("88 non-merge commits, max 20"), so the sole
# supplier of those surfaces never replayed, and the composed file came out
# byte-identical to origin/main.
#
# That is the general shape of this failure — a required surface disappears
# because the ONE layer carrying it was skipped — so the gate should say so
# instead of leaving the next person to rediscover it. Runs only on the GONE
# path, which already means a rollback, so the per-layer git reads are not in
# the hot path.
#
# CRITICAL: only layers that did NOT land are reported. The first cut of this
# function listed every manifest layer whose tree merely CONTAINS the symbol,
# and that is a useless signal — most layer branches are cut from a soup tip
# that already carried the surface, so ~40 of them "contain" it. It confidently
# blamed driver/1931-spawn-machine-delta for losses actually caused by
# feat/archive-peer-2020. Containment is not authorship.
#
# A layer that IS an ancestor of the composed tree was merged, so by
# construction it cannot explain a surface missing from that tree. Filtering to
# non-ancestors leaves exactly the candidates that can: the layers this remat
# skipped or refused.
_req_attribute() {
    local sym="$1" path="$2" manifest="$TREE/config/driver-manifest.yaml" b found=0 contained=0
    [[ -f "$manifest" ]] || return 0
    while read -r b; do
        [[ -n "$b" ]] || continue
        git -C "$TREE" rev-parse -q --verify "origin/$b" >/dev/null 2>&1 || continue
        if [[ -n "$path" ]]; then
            git -C "$TREE" show "origin/$b:$path" 2>/dev/null | grep -qF -- "$sym" || continue
        else
            git -C "$TREE" grep -qF -- "$sym" "origin/$b" >/dev/null 2>&1 || continue
        fi
        contained=$((contained+1))
        # Fully landed ⇒ cannot be why the surface is absent.
        local outside
        outside="$(git -C "$TREE" rev-list --count "origin/$b" --not HEAD 2>/dev/null || echo 0)"
        [[ "${outside:-0}" -eq 0 ]] && continue
        # Report the MAGNITUDE, and claim only candidacy. A layer sitting 1
        # commit outside the tree almost certainly landed and was then advanced
        # by a concurrent push (observed on driver/hub-upstream-seal-url while
        # diagnosing this very failure); a layer 89 or 279 commits outside is a
        # real suspect. Printing the count lets the reader tell those apart
        # instead of trusting a blunt ancestor test that cannot.
        echo "         candidate cause — carried by layer origin/$b ($outside commit(s) not in the composed tree)" >&2
        found=$((found+1))
        [[ "$found" -ge 4 ]] && { echo "         (further carriers not listed)" >&2; break; }
    done < <(awk '/^[[:space:]]*-[[:space:]]*branch:[[:space:]]*/{print $3}' "$manifest")
    if [[ "$found" -eq 0 ]]; then
        if [[ "$contained" -eq 0 ]]; then
            echo "         no manifest layer carries it — lost at the base, not by a skipped layer" >&2
        else
            echo "         every layer carrying it fully landed — so the loss came from the base merge or a heal, not a skipped layer" >&2
        fi
    fi
}

_req_one() {
    local sym="$1" path="$2"
    if [[ -n "$path" ]]; then
        if [[ ! -e "$TREE/$path" ]]; then
            echo "GONE     $sym" >&2
            echo "         required path missing from the composed tree: $path" >&2
            _req_attribute "$sym" "$path"
            REQ_GONE=$((REQ_GONE+1)); return
        fi
        if grep -qF -- "$sym" "$TREE/$path" 2>/dev/null; then
            say "ok       $sym  ($path)"
        else
            echo "GONE     $sym" >&2
            echo "         required surface absent from $path — remat produced a quietly reduced estate" >&2
            _req_attribute "$sym" "$path"
            REQ_GONE=$((REQ_GONE+1))
        fi
    else
        if git -C "$TREE" grep -qF -- "$sym" 2>/dev/null; then
            say "ok       $sym"
        else
            echo "GONE     $sym" >&2
            echo "         required surface absent from the composed tree" >&2
            _req_attribute "$sym" ""
            REQ_GONE=$((REQ_GONE+1))
        fi
    fi
}

if [[ "$REQUIRED" -eq 1 ]]; then
    [[ -n "$REQFILE" ]] || REQFILE="$TREE/config/soup-required-surface.yaml"
    [[ -f "$REQFILE" ]] || die "required-surface file not found: $REQFILE"
    if run_required "$REQFILE"; then exit 0; fi
    err "the composed tree is missing surface the fork promises to keep"
    err "see config/soup-required-surface.yaml"
    exit 1
fi

if [[ "$AUTO" -eq 1 ]]; then
    command -v git >/dev/null 2>&1 || die "git not on PATH (tool failure, not a finding)"
    TIP="$(git -C "$TREE" rev-parse HEAD 2>/dev/null)" || die "cannot resolve HEAD in $TREE (tool failure, not a finding)"
    # Every comparison below is against the COMMIT at HEAD, because a layer pool
    # is a commit-to-commit diff. A promote ships the WORKING TREE. If those two
    # differ, this gate is answering a question nobody asked — and it answers it
    # green, which is the single failure mode the gate exists to prevent. (Found
    # 11-23: a control that renamed an identifier in the worktree and expected
    # LOST got a pass, because HEAD still had the old name.)
    dirty="$(git -C "$TREE" status --porcelain --untracked-files=no 2>/dev/null | grep -c . || true)"
    if [[ "$dirty" -gt 0 && "$ALLOW_DIRTY" -ne 1 ]]; then
        die "$dirty tracked file(s) modified — this gate reads HEAD ($(git -C "$TREE" rev-parse --short HEAD)), so a dirty tree would be scored on bytes you are not promoting. Commit first, or pass --allow-dirty for an interim read."
    fi
    [[ "$dirty" -eq 0 ]] || say "WARN     --allow-dirty: scoring HEAD, NOT the $dirty modified file(s) in the working tree"
    if run_auto "$TIP"; then
        exit 0
    fi
    err "layer content lost despite being composed in — ancestry is not presence"
    err "see docs/plans/2026-11-08-ancestry-vs-presence-verification-gap.md"
    exit 1
fi

# Walk the manifest line by line, same shape as parse-driver-manifest.mjs, so a
# sentinel always binds to the branch entry directly above it.
declared=0; missing=0; checked=0; queued=0; current=""; sentinels=(); spath=""

# One layer may declare MANY sentinels. The operator's standing rule (2026-11-11)
# is that everything the manifest claims to keep on the soup gets one, so a
# single `sentinel:` per entry is not expressive enough — a layer that ships
# four MCP tools needs four assertions, not whichever one happened to be last.
# (The previous loop overwrote: a second `sentinel:` line silently replaced the
# first, so only the last was ever checked. That is the same silent-pass class
# this tool exists to close, in the tool itself.)
# Is this layer actually composed into the tree under test?
#
# The MISSING messages below assert "the layer is an ancestor but its behaviour
# is gone" — a claim this tool never verified. A QUEUED layer (declared in the
# manifest, not yet merged into the tip) has no behaviour to lose, so flagging
# it is a false red, and false reds are precisely how a gate stops being read.
# On 2026-11-22 `driver/agent-title-name-once` failed this way against a tip it
# was never merged into. Unknown ancestry stays FAIL-CLOSED: only a branch we
# can prove is NOT an ancestor is downgraded to "queued".
layer_is_ancestor() {
    local branch="$1" ref=""
    [[ -n "$branch" ]] || return 0
    for ref in "$branch" "refs/heads/$branch" "origin/$branch"; do
        if git -C "$TREE" rev-parse --verify --quiet "$ref" >/dev/null 2>&1; then
            git -C "$TREE" merge-base --is-ancestor "$ref" HEAD 2>/dev/null && return 0
            return 1
        fi
    done
    return 0   # branch not resolvable here — cannot disprove, so keep asserting
}

check_one() {
    local layer="$1" sym="$2" path="$3"
    if ! layer_is_ancestor "$layer"; then
        say "queued   $layer  ($sym not expected yet — branch is not an ancestor of HEAD)"
        queued=$((queued+1))
        return
    fi
    checked=$((checked+1))
    if [[ -n "$path" ]]; then
        if [[ ! -e "$TREE/$path" ]]; then
            echo "MISSING  $layer" >&2
            echo "         sentinel_path does not exist in the composed tree: $path" >&2
            missing=$((missing+1))
        elif grep -q -- "$sym" "$TREE/$path" 2>/dev/null; then
            say "ok       $layer  ($sym in $path)"
        else
            echo "MISSING  $layer" >&2
            echo "         '$sym' absent from $path — the layer is an ancestor but its behaviour is gone" >&2
            missing=$((missing+1))
        fi
    else
        if git -C "$TREE" grep -q -- "$sym" 2>/dev/null; then
            say "ok       $layer  ($sym present)"
        else
            echo "MISSING  $layer" >&2
            echo "         '$sym' absent from the composed tree — the layer is an ancestor but its behaviour is gone" >&2
            missing=$((missing+1))
        fi
    fi
}

flush_sentinels() {
    local sym
    for sym in ${sentinels+"${sentinels[@]}"}; do
        check_one "$current" "$sym" "$spath"
    done
    sentinels=(); spath=""
}

while IFS= read -r line; do
    if [[ "$line" =~ ^[[:space:]]*-[[:space:]]*branch:[[:space:]]*(.+)$ ]]; then
        flush_sentinels
        current="$(echo "${BASH_REMATCH[1]}" | sed 's/[[:space:]]*$//')"
        continue
    fi
    if [[ "$line" =~ ^[[:space:]]+sentinel:[[:space:]]*(.+)$ ]]; then
        sym="$(echo "${BASH_REMATCH[1]}" | sed 's/[[:space:]]*$//; s/^["'"'"']//; s/["'"'"']$//')"
        [[ -n "$current" ]] || { err "sentinel with no preceding branch entry: $sym"; exit 2; }
        # comma-separated list is accepted too, so one line can carry a set
        local_ifs="$IFS"; IFS=','
        for part in $sym; do
            part="$(echo "$part" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')"
            [[ -n "$part" ]] && { sentinels+=("$part"); declared=$((declared+1)); }
        done
        IFS="$local_ifs"
        continue
    fi
    if [[ "$line" =~ ^[[:space:]]+sentinel_path:[[:space:]]*(.+)$ ]]; then
        spath="$(echo "${BASH_REMATCH[1]}" | sed 's/[[:space:]]*$//')"
        continue
    fi
done < "$MANIFEST"
flush_sentinels

total_layers="$(grep -c '^[[:space:]]*-[[:space:]]*branch:' "$MANIFEST" || echo 0)"
say ""
say "sentinels: $checked checked, $missing missing, $queued queued (not yet composed), $((total_layers - declared)) of $total_layers layers undeclared"

if [[ "$missing" -gt 0 ]]; then
    err "$missing layer(s) lost their behaviour despite being composed in."
    err "This is the ancestry-vs-presence class — see docs/plans/2026-11-08-ancestry-vs-presence-verification-gap.md"
    exit 1
fi
exit 0
