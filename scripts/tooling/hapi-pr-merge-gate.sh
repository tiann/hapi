#!/usr/bin/env bash
# hapi-pr-merge-gate — deterministic pre-merge gate.
#
# WHY THIS EXISTS (2026-09-13 incident):
#   @tiann commented on tiann/hapi#1842 "one reproducible UI regression to fix
#   before merging". It was a PLAIN COMMENT, not a "Request changes" review, so
#   GitHub reported mergeStateStatus=CLEAN and reviewDecision="". An agent
#   verified checks-on-SHA + mergeable + diff scope, called it green, and merged
#   13 hours later over the maintainer's explicit objection.
#
#   CI green never meant reviewed. reviewDecision="" means UNREVIEWED, not
#   approved. This gate makes that impossible to get wrong again by machine.
#
# Exit 0 = every condition satisfied. Any non-zero = DO NOT MERGE.
# Called automatically by gh-wrapper.sh on `gh pr merge`; also runnable alone.
#
# WARNING — Lane B grant is single-use and is consumed on every RESULT: PASS,
# including a standalone preview run. Never pre-run this gate against a live
# grant "just to check" and then expect `gh pr merge` to still have the token;
# re-grant with hapi-laneb-authorise, or only run the gate as part of the merge
# wrapper. (Exit-reflection Promote? from #1598 / 2026-11-02.)
#
# Usage:  hapi-pr-merge-gate.sh <pr-number> [--repo owner/name]

set -euo pipefail

REAL_GH="${HAPI_REAL_GH:-/usr/bin/gh}"
PR="${1:-}"
shift || true
REPO=""
while [ $# -gt 0 ]; do
    case "$1" in
        --repo) REPO="${2:-}"; shift 2 ;;
        *) shift ;;
    esac
done

[ -n "$PR" ] || { echo "usage: hapi-pr-merge-gate.sh <pr-number> [--repo owner/name]" >&2; exit 64; }

if [ -z "$REPO" ]; then
    REPO="$("$REAL_GH" repo view --json nameWithOwner -q .nameWithOwner 2>/dev/null || true)"
fi
[ -n "$REPO" ] || { echo "GATE FAIL: cannot resolve repo" >&2; exit 65; }

FAIL=0
note() { printf '  %-6s %s\n' "$1" "$2" >&2; }
fail() { FAIL=1; note "BLOCK" "$1"; }
pass() { note "ok" "$1"; }

echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━" >&2
echo "  PRE-MERGE GATE — $REPO#$PR" >&2
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━" >&2

META="$("$REAL_GH" pr view "$PR" --repo "$REPO" \
    --json isDraft,state,mergeable,reviewDecision,headRefOid,author,files,latestReviews 2>/dev/null || true)"
[ -n "$META" ] || { echo "GATE FAIL: cannot read PR $REPO#$PR" >&2; exit 65; }

STATE=$(jq -r '.state' <<<"$META")
DRAFT=$(jq -r '.isDraft' <<<"$META")
MERGEABLE=$(jq -r '.mergeable' <<<"$META")
REVIEW=$(jq -r '.reviewDecision // ""' <<<"$META")
HEAD=$(jq -r '.headRefOid' <<<"$META")
AUTHOR=$(jq -r '.author.login' <<<"$META")

# 1. open, not draft, mergeable
[ "$STATE" = "OPEN" ] && pass "state OPEN" || fail "state is $STATE"
[ "$DRAFT" = "false" ] && pass "not a draft" || fail "PR is a draft"
# Still fails closed on anything that is not MERGEABLE — a local trial merge
# does not entitle anyone to merge while GitHub disagrees. But the REASON
# matters to whoever reads this: `mergeable` is cached and lags pushes (#238,
# 2026-11-09: CONFLICTING for 4+ minutes after the fixing push, GitHub's own
# merge ref still built on the previous head). "Wait and re-run" and "go
# rebase, here is the conflicting file" are different instructions, and
# guessing wrong wastes a session either way.
if [ "$MERGEABLE" = "MERGEABLE" ]; then
    pass "mergeable"
else
    _mv="$(dirname "$(readlink -f "$0")")/hapi-pr-merge-verdict.sh"
    _hint=""
    # Trial-merge against the PR's OWN base. hapi-pr-merge-verdict.sh defaults
    # to origin/main (the FORK's main, ~1,674 commits divergent), so for an
    # upstream PR this compared against a base the PR was never written for.
    # Observed 2026-11-23 on #945: GitHub said CONFLICTING and this rescue
    # replied "trial merge is CLEAN, so this verdict is STALE: do not rebase" —
    # advising against the exact merge required. Same bug fixed in
    # hapi-pr-emoji-batch.sh; this copy was missed.
    _vb="origin/main"
    if [ "${REPO%%/*}" != "heavygee" ]; then
        if git -C "${HAPI_PRIMARY:-$HOME/coding/hapi}" rev-parse --verify --quiet \
            refs/remotes/upstream/main >/dev/null 2>&1; then
            _vb="refs/remotes/upstream/main"
        else
            _vb=""
        fi
    fi
    if [ -n "$_vb" ] && [ -x "$_mv" ]; then
        if _out="$("$_mv" --repo "$REPO" --base "$_vb" "$PR" 2>&1)"; then
            _hint=" — local trial merge is CLEAN, so this verdict is STALE: wait and re-run, do not rebase"
        else
            [ "$?" = "2" ] || _hint=" — local trial merge CONFLICTS too: $(printf '%s' "$_out" | grep -A2 'conflicting path' | tail -n +2 | tr -s ' \n' ' ')"
        fi
    fi
    fail "mergeable=$MERGEABLE (UNKNOWN means GitHub is still computing — re-run)$_hint"
fi

# 2. checks green ON THE HEAD SHA (not the PR-level summary, which can lag a push)
#
# Two surfaces, not one. GitHub Actions writes CHECK-RUNS; the Statuses API is a
# separate surface that check-runs never reflects. heavygee/hapi has had Actions
# disabled since 2026-10-08 (#301 / #243), so its only real signal arrives as a
# commit STATUS posted by the estate bridge (hapi-local-ci.sh:98, context
# oos-linux/test). Reading check-runs alone made this gate report "no check-runs
# found" on PRs that were genuinely verified — refusing for a reason that was
# factually wrong, which is the fastest way to teach people to route around a gate.
#
# Still fails closed: a trusted-context allowlist (NOT "any status"), every
# accepted context must be success, and NEITHER surface having anything is a
# refusal exactly as before.
TRUSTED_STATUS_CONTEXTS="${HAPI_GATE_TRUSTED_STATUS_CONTEXTS:-oos-linux/test}"

# OPTIONAL (non-required) check-runs that must not block a merge.
#
# Why this exists as a sanctioned mechanism: on #1424 the gate blocked on the
# optional `mention-response` workflow (hardcoded `ref: dev`), and the operator
# merged via `/usr/bin/gh` after the dogfood window had elapsed. The retro
# recorded that as a "known false alarm class" and checked off the fix as a
# promote item. Reaching for a raw gh to defeat a fail-closed gate is a bad
# habit to need; an explicit, named, auditable exemption is not.
#
# It is NOT derivable from the API at our permission level: branch protection on
# tiann/hapi returns 404 (no admin) and statusCheckRollup carries no isRequired
# field, so the gate cannot tell required from optional by itself.
#
# DEFAULTS TO EMPTY — nothing is exempt until a human names it, so behaviour is
# unchanged until someone takes that decision deliberately. Prefer fixing the
# upstream workflow over adding a name here; the retro's own first choice was
# `ref: dev` → `main`.
OPTIONAL_CHECKS="${HAPI_GATE_OPTIONAL_CHECKS:-}"
CR="$("$REAL_GH" api "repos/$REPO/commits/$HEAD/check-runs" --jq '.check_runs[] | "\(.name)\t\(.status)\t\(.conclusion)"' 2>/dev/null || true)"
if [ -n "$CR" ]; then
    # A `cancelled` run is ignorable ONLY when another run of the SAME name on
    # the SAME head concluded success — i.e. it was superseded by a re-run.
    # Observed on #2544: pr-review cancelled at 08:22:20 after 16s, a second
    # pr-review started 08:22:22 and succeeded at 08:24:42, every other check
    # green. Blocking on the corpse of a superseded run blocks a genuinely
    # ready PR, and a gate that false-blocks is how people learn to route
    # around it (cf. the #1424 override). Narrow by construction: it cannot
    # turn a real failure green, and an unsuperseded cancellation still blocks.
    BAD=$(awk -F'\t' -v optional_list="$OPTIONAL_CHECKS" '
        BEGIN { n = split(optional_list, o, /[[:space:]]+/); for (i = 1; i <= n; i++) if (o[i] != "") optional[o[i]] = 1 }
        {
            line[NR] = $0; nm[NR] = $1; st[NR] = $2; cc[NR] = $3
            if ($2 == "completed" && $3 == "success") ok[$1] = 1
        }
        END {
            for (i = 1; i <= NR; i++) {
                if (st[i] != "completed" || (cc[i] != "success" && cc[i] != "neutral" && cc[i] != "skipped")) {
                    if (cc[i] == "cancelled" && (nm[i] in ok)) continue
                    if (nm[i] in optional) { print "OPTIONAL\t" line[i] > "/dev/stderr"; continue }
                    print line[i]
                }
            }
        }' <<<"$CR" | head -5)
    [ -z "$BAD" ] && pass "all checks green on head ${HEAD:0:9}" \
        || fail "checks not green on head ${HEAD:0:9}: $(tr '\n' ' ' <<<"$BAD")"
else
    # No check-runs. Fall back to commit statuses, trusted contexts only.
    ST="$("$REAL_GH" api "repos/$REPO/commits/$HEAD/status" --jq '.statuses[] | "\(.context)\t\(.state)"' 2>/dev/null || true)"
    if [ -z "$ST" ]; then
        fail "no check-runs and no commit statuses found for head $HEAD"
    else
    TRUSTED=""
    while IFS=$'\t' read -r ctx state; do
        [ -n "$ctx" ] || continue
        for want in $TRUSTED_STATUS_CONTEXTS; do
            [ "$ctx" = "$want" ] && TRUSTED="${TRUSTED}${ctx}\t${state}\n"
        done
    done <<<"$ST"
    # `fail` records and continues rather than exiting, so guard the green check
    # behind a non-empty TRUSTED — otherwise an empty set passes the awk filter
    # vacuously and prints a bogus "ok" line underneath the refusal.
    if [ -z "$TRUSTED" ]; then
        fail "no check-runs, and no TRUSTED commit status on head ${HEAD:0:9} (saw: $(cut -f1 <<<"$ST" | tr '\n' ' ')); trusted = $TRUSTED_STATUS_CONTEXTS"
    else
        BADST=$(printf '%b' "$TRUSTED" | awk -F'\t' 'NF && $2!="success"' | head -5)
        [ -z "$BADST" ] && pass "no check-runs; trusted commit status green on head ${HEAD:0:9} ($(printf '%b' "$TRUSTED" | cut -f1 | tr '\n' ' '))" \
            || fail "trusted commit status not green on head ${HEAD:0:9}: $(printf '%b' "$BADST" | tr '\n' ' ')"
    fi
    fi
fi

# 2b. TRUSTED COMMIT STATUSES, when check-runs ALSO exist.
#
# The block above reads commit statuses only in its `else` — i.e. when there are
# NO check-runs at all. So the moment a repo produces check-runs, a trusted
# status is never looked at again. Reported by the flake-quarantine seat off
# heavygee/hapi#275: "the gate only reads check-runs, never the local-CI-bridge's
# status API." Correct, and my earlier fallback patch did not cover it — that
# fixed "no check-runs", not "statuses ignored when check-runs are present".
#
# Latent until now and about to go live: fork PRs currently have ZERO check-runs
# (heavygee#275: check-runs=0, status oos-linux/test=success), so the else branch
# still reads them. Actions on the fork was dead for 32 days and the operator has
# just re-enabled it, so check-runs will start appearing there — and on that day
# the bridge's verdict would silently stop being read.
#
# Blocks only on a trusted context that is PRESENT and not success. Absence does
# not block: the bridge legitimately never runs on upstream PRs (all three I
# checked have zero statuses), so requiring one would refuse every upstream merge.
if [ -n "$CR" ]; then
    ST2="$("$REAL_GH" api "repos/$REPO/commits/$HEAD/status" --jq '.statuses[] | "\(.context)\t\(.state)"' 2>/dev/null || true)"
    BADTRUST=""
    if [ -n "$ST2" ]; then
        while IFS=$'\t' read -r ctx state; do
            [ -n "$ctx" ] || continue
            for want in $TRUSTED_STATUS_CONTEXTS; do
                [ "$ctx" = "$want" ] && [ "$state" != "success" ] \
                    && BADTRUST="${BADTRUST}${ctx}=${state} "
            done
        done <<<"$ST2"
    fi
    if [ -n "$BADTRUST" ]; then
        fail "trusted commit status not green alongside check-runs on head ${HEAD:0:9}: $BADTRUST"
    else
        pass "trusted commit statuses ok (or absent) alongside check-runs"
    fi
fi


# 3. review decision must not be a rejection
[ "$REVIEW" = "CHANGES_REQUESTED" ] && fail "reviewDecision=CHANGES_REQUESTED" || pass "no CHANGES_REQUESTED"

# 3b. THE BOT VERDICT ITSELF — reviewDecision does NOT carry it.
#
# This gate exists because "CI green never meant reviewed" (#1842): tiann's
# "fix before merging" was a plain comment, so GitHub reported CLEAN and
# reviewDecision="". The bot posts COMMENTED reviews, which leave reviewDecision
# empty exactly the same way — so step 3 says "ok" while the tip-matched verdict
# reads "⚠️ Needs changes" with Majors standing. Observed 2026-11-20 on #2147:
# five standing Majors, every thread resolved, step 3 and step 4 both ok, and
# the only BLOCKs were CI-in-progress and the absent lane B grant. Resolving
# threads does not change a verdict the bot re-derives from the diff.
#
# Bound to the tip by the review's own commit_id — never scraped from the body.
# A verdict for an older head is not a verdict for this one, so it fails closed;
# a tip-fresh cold-review-clean label is the sanctioned human attestation and
# satisfies this step (same contract as the chip classifier).
BOT_STEP_LIB="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)/lib/pr-emoji-core.sh"
if [ -r "$BOT_STEP_LIB" ]; then
    # shellcheck source=lib/pr-emoji-core.sh
    . "$BOT_STEP_LIB"
    CRC_AT="$("$REAL_GH" api "repos/$REPO/issues/$PR/timeline" --paginate --slurp 2>/dev/null \
        | jq -r 'add | [.[] | select(.event == "labeled" and .label.name == "cold-review-clean")]
                 | last | .created_at // empty' 2>/dev/null || echo "")"
    HEAD_AT="$("$REAL_GH" api "repos/$REPO/pulls/$PR/commits" --paginate --slurp 2>/dev/null \
        | jq -r 'add | last | .commit.committer.date // empty' 2>/dev/null || echo "")"
    if [ -n "$CRC_AT" ] && ! pec_attestation_is_stale "$CRC_AT" "$HEAD_AT"; then
        pass "cold-review-clean attests this head (labelled $CRC_AT)"
    else
        BOT_JSON="$("$REAL_GH" api "repos/$REPO/pulls/$PR/reviews" --paginate --slurp 2>/dev/null || echo "")"
        BOT_CID="$(printf '%s' "$BOT_JSON" | jq -r '(if (.[0]|type)=="array" then flatten else . end)
            | [.[] | select(.user.login == "github-actions[bot]")] | last | .commit_id // empty' 2>/dev/null || echo "")"
        BOT_BODY="$(printf '%s' "$BOT_JSON" | jq -r '(if (.[0]|type)=="array" then flatten else . end)
            | [.[] | select(.user.login == "github-actions[bot]")] | last | .body // empty' 2>/dev/null || echo "")"
        if [ -z "$BOT_CID" ]; then
            fail "no bot review found for head ${HEAD:0:9} — absence is not a clean verdict (attest with cold-review-clean)"
        elif [ "$BOT_CID" != "$HEAD" ]; then
            fail "bot verdict is for ${BOT_CID:0:9}, not head ${HEAD:0:9} — stale verdict is not a clean verdict"
        elif echo "$BOT_BODY" | grep -qiE '\[Major\]|\[Blocker\]'; then
            fail "tip-matched bot verdict has Major/Blocker findings: $(printf '%s' "$BOT_BODY" | head -1)"
        elif ! pec_bot_body_findings_clean "$BOT_BODY"; then
            fail "tip-matched bot verdict is not clean: $(printf '%s' "$BOT_BODY" | head -1)"
        else
            pass "tip-matched bot verdict clean ($(printf '%s' "$BOT_BODY" | head -1))"
        fi
    fi
else
    fail "cannot read lib/pr-emoji-core.sh — bot-verdict step cannot run (gate fails closed)"
fi

# 4. UNRESOLVED REVIEW THREADS — the thing status APIs hide
#
# Paginated via the shared helper. A bare `first:100` silently returns a prefix
# on a PR with more threads than that, and an under-count here reads as "clean"
# and lets a merge through. Same shape that made tiann/hapi#2147 look like it
# had 0 unresolved threads when it had 2 (2026-11-12).
#
# The helper's predicate is `isOutdated != true`, not the `== false` this used
# to carry: a null isOutdated means unknown, and a gate must count an unknown
# rather than wave it through.
# Source before first use (was previously sourced only after dogfood check —
# exit 127 / empty THREADS on every merge).
# readlink -f, NOT a bare dirname: ${BASH_SOURCE[0]} is the path as INVOKED, so
# under a PATH symlink (~/.local/bin/hapi-pr-merge-gate.sh) a bare dirname
# resolves to the bin directory, the lib is not found, and THREADS comes back
# empty. That is why this script was installed as a 268-line plain COPY rather
# than a symlink like hapi-kitchen-status — and the copy then froze at an old
# vintage, 215 lines behind this file, still carrying the un-paginated
# `reviewThreads(first:100)` query that silently passes a PR with >100 threads.
# Reported on tiann/hapi#2659 (~184 threads). Resolving the symlink here is what
# lets the installed entry point be a symlink and stay current.
# shellcheck source=/dev/null
source "$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)/lib/pr-review-threads.sh"
THREADS="$(
    PRT_GH_BIN="$REAL_GH" prt_fetch_threads \
        "${REPO%%/*}" "${REPO##*/}" "$PR" \
        'isResolved isOutdated comments(first:1){ nodes { author{login} body } }' \
        2>/dev/null | prt_count_blocking 2>/dev/null
)"
[ -n "$THREADS" ] || THREADS="ERR"
if [ "$THREADS" = "ERR" ]; then
    fail "could not read review threads (treating as blocking — empty is not absence)"
elif [ "$THREADS" -gt 0 ] 2>/dev/null; then
    fail "$THREADS unresolved review thread(s)"
else
    pass "no unresolved review threads"
fi

# 5. THE 1842 CASE: any comment by someone other than the author, not yet answered
#    by a later push. A maintainer's plain comment is blocking even though GitHub
#    gives it no mechanical weight.
#    Ignore ChatGPT Codex connector noise (usage-limit replies are not review asks).
#    Ignore `dogfooded since …` stamps (#2083) — those are merge-intent receipts,
#    not asks; blocking on them breaks fire-and-forget dogfood merges.
PUSHED_AT="$("$REAL_GH" api "repos/$REPO/commits/$HEAD" --jq '.commit.committer.date' 2>/dev/null || echo "")"
CMTS_JSON="$("$REAL_GH" pr view "$PR" --repo "$REPO" --json comments 2>/dev/null || echo "")"
if [ -z "$CMTS_JSON" ]; then
    OTHERS="ERR"
else
    OTHERS="$(jq -r --arg me "$AUTHOR" --arg since "${PUSHED_AT:-1970-01-01T00:00:00Z}" \
        '[.comments[]?
          | select(.author.login != $me)
          | select(.createdAt > $since)
          | select(.author.login != "chatgpt-codex-connector")
          | select(.body | test("usage limits for code reviews") | not)
          | select(.body | test("dogfooded since"; "i") | not)
          | select(.body | test("New tracker: #|Related tracker: #"; "i") | not)
          | select(.body | test("plan to merge this after"; "i") | not)
          # MaintainerCanModify push receipts (posted after the push they announce)
          # are not asks — same class as dogfood stamps.
          | select(.body | test("Pushed a refresh via maintainer|Merged current .main. into this branch"; "i") | not)
          | .author.login] | unique | join(", ")' \
        <<<"$CMTS_JSON" 2>/dev/null || echo "ERR")"
fi
if [ "$OTHERS" = "ERR" ]; then
    fail "could not read PR comments (treating as blocking)"
elif [ -n "$OTHERS" ]; then
    fail "unanswered comment(s) since last push from: $OTHERS — read the thread, address or reply, then push"
else
    pass "no unanswered comments since last push"
fi

# 6. operator-private paths must never reach an UPSTREAM PR (fork main may keep them)
UPSTREAM_REPO="${HAPI_UPSTREAM_REPO:-tiann/hapi}"
if [ "$REPO" = "$UPSTREAM_REPO" ]; then
    LEAK=$(jq -r '.files[].path' <<<"$META" | grep -E '^(docs/operator/|docs/plans/|CLAUDE\.md$)' | head -3 || true)
    [ -z "$LEAK" ] && pass "no operator-private paths in upstream diff" \
        || fail "operator-private paths in upstream diff: $(tr '\n' ' ' <<<"$LEAK")"
else
    pass "fork repo — operator docs/plans allowed on $REPO"
fi

# 7. DOGFOODED 48h OPT-OUT WINDOW (discussions/2083)
# Attaching `dogfooded` starts a 48h UTC countdown. Merge is blocked until the
# window elapses — even with a valid lane B grant. low-impact-only PRs skip this.
# shellcheck source=lib/dogfood-countdown.sh
_GATE_DIR="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
_DF_LIB=""
for _cand in "$_GATE_DIR/lib/dogfood-countdown.sh" \
             "${HOME}/coding/hapi/scripts/tooling/lib/dogfood-countdown.sh" \
             "/work/coding/hapi/scripts/tooling/lib/dogfood-countdown.sh"; do
    if [ -f "$_cand" ]; then _DF_LIB="$_cand"; break; fi
done
[ -n "$_DF_LIB" ] || { echo "GATE FAIL: dogfood-countdown.sh not found" >&2; exit 2; }
# shellcheck source=/dev/null
source "$_DF_LIB"
# shellcheck source=/dev/null
source "$(dirname "$(readlink -f "$0")")/lib/pr-review-threads.sh"
LABELS_CSV="$("$REAL_GH" pr view "$PR" --repo "$REPO" --json labels -q '[.labels[].name]|join(",")' 2>/dev/null || echo "")"
DF_STATUS=""
if [ "$REPO" = "$UPSTREAM_REPO" ] && dogfood_has_label "$LABELS_CSV"; then
    DF_LINE="$(dogfood_status_for_pr "$REPO" "$PR" "$LABELS_CSV")"
    DF_STATUS="${DF_LINE%%$'\t'*}"
    case "$DF_STATUS" in
        waiting)
            DF_HUMAN="$(printf '%s' "$DF_LINE" | cut -f3)"
            fail "dogfooded countdown: ${DF_HUMAN} remaining (48h UTC from label; see discussions/2083)"
            ;;
        ready)
            pass "dogfooded window elapsed (48h UTC)"
            ;;
        unknown)
            fail "dogfooded label present but no labeled-at stamp (events API / 'dogfooded since' comment)"
            ;;
        *)
            fail "dogfooded status unreadable: $DF_STATUS"
            ;;
    esac
else
    pass "no dogfooded label — 48h window N/A"
fi

# 8. LANE POLICY — upstream merges need operator authorisation
#
# Two fire-and-forget-compatible paths (2026-11-03):
#
#   A. **dogfooded ready** — attaching `dogfooded` + stamp *is* merge intent
#      (discussions/2083). After the 48h UTC window (check 7 already passed
#      `ready`), that intent is sufficient lane-B auth. Opt-out = remove the
#      label (+ rationale on #2083). No second TTY `hapi-laneb-authorise`.
#      Tip may move during the window; three-dim CLEAN on the merge tip still
#      required by checks above.
#
#   B. **hapi-laneb-authorise** — single-use, SHA-bound, short TTL. Still used
#      for `low-impact` / allowlist / immediate merges without a dogfood window.
#
# The operator may grant (B) on oos-linux or homelab while merge runs from an
# agent on oos-linux. Check local first, then SSH peer hosts. Fails closed.
TOKDIR="${HAPI_LANEB_DIR:-$HOME/.config/hapi/laneb}"
LANEB_REMOTE_HOSTS="${HAPI_LANEB_REMOTE_HOSTS:-homelab}"
LANEB_VIA_DOGFOOD=0

# Sets LANEB_GRANT_CONTENT and LANEB_GRANT_HOST ("" = local) on success; returns 1 if not found anywhere.
_laneb_find_grant() {
    local pr="$1"
    if [ -f "$TOKDIR/$pr.auth" ]; then
        LANEB_GRANT_CONTENT="$(cat "$TOKDIR/$pr.auth")"
        LANEB_GRANT_HOST=""
        return 0
    fi
    local h content
    for h in $LANEB_REMOTE_HOSTS; do
        content="$(ssh -o ConnectTimeout=5 -o BatchMode=yes "$h" "cat '$TOKDIR/$pr.auth' 2>/dev/null" 2>/dev/null || true)"
        if [ -n "$content" ]; then
            LANEB_GRANT_CONTENT="$content"
            LANEB_GRANT_HOST="$h"
            return 0
        fi
    done
    return 1
}

if [ "$REPO" = "$UPSTREAM_REPO" ]; then
    # Reuse DF_STATUS from check 7 when present (dogfooded ready ≡ laneb).
    if [ "${DF_STATUS:-}" = "ready" ]; then
        LANEB_VIA_DOGFOOD=1
        pass "LANE B via dogfooded (window elapsed; label-as-intent — discussions/2083)"
    elif ! _laneb_find_grant "$PR"; then
        fail "LANE B: no operator authorisation for $UPSTREAM_REPO#$PR (agents are prepare-only)"
        echo "         dogfooded: wait for 48h window, or grant: hapi-laneb-authorise $PR $HEAD" >&2
    else
        TOKSHA=$(awk -F= '/^head=/{print $2}' <<<"$LANEB_GRANT_CONTENT")
        TOKEXP=$(awk -F= '/^expires=/{print $2}' <<<"$LANEB_GRANT_CONTENT")
        NOW=$(date -u +%s)
        WHERE="${LANEB_GRANT_HOST:-local}"
        if [ "$TOKSHA" != "$HEAD" ]; then
            fail "LANE B: authorisation on $WHERE was for ${TOKSHA:0:9}, head is now ${HEAD:0:9} — re-authorise after a push"
        elif [ -n "$TOKEXP" ] && [ "$NOW" -gt "$TOKEXP" ]; then
            fail "LANE B: authorisation on $WHERE expired"
        else
            pass "LANE B authorisation valid for ${HEAD:0:9} (granted on $WHERE)"
        fi
    fi
else
    pass "not $UPSTREAM_REPO — lane policy N/A"
fi

echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━" >&2
if [ "$FAIL" -ne 0 ]; then
    echo "  RESULT: BLOCKED — do not merge. Fix the items above." >&2
    echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━" >&2
    exit 3
fi
echo "  RESULT: PASS" >&2
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━" >&2
# single-use: consume the lane B token so one grant cannot merge twice — wherever it was granted
# (standalone preview PASS also consumes — see header WARNING).
# Dogfood-ready path has no laneb token to consume (label-as-intent).
if [ "$REPO" = "$UPSTREAM_REPO" ] && [ "${LANEB_VIA_DOGFOOD:-0}" -ne 1 ]; then
    if [ -n "${LANEB_GRANT_HOST:-}" ]; then
        if ssh -o ConnectTimeout=5 -o BatchMode=yes "$LANEB_GRANT_HOST" \
            "test -f '$TOKDIR/$PR.auth'" 2>/dev/null; then
            echo "  note: consuming lane B grant for #$PR (single-use; re-grant if this was only a preview)" >&2
        fi
        ssh -o ConnectTimeout=5 -o BatchMode=yes "$LANEB_GRANT_HOST" \
            "mv '$TOKDIR/$PR.auth' '$TOKDIR/$PR.auth.used' 2>/dev/null" 2>/dev/null || true
    elif [ -f "$TOKDIR/$PR.auth" ]; then
        echo "  note: consuming lane B grant for #$PR (single-use; re-grant if this was only a preview)" >&2
        mv "$TOKDIR/$PR.auth" "$TOKDIR/$PR.auth.used" 2>/dev/null || true
    fi
fi
exit 0
