import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { isCleartextOrigin } from '@/api/authProxy'
import { apiErrorMessage, type GithubCredentialCheckResult, type GithubCredentialStatus } from '@/api/client'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/Spinner'
import { SettingsPageContent, SettingsSection } from '@/components/settings/SettingsPrimitives'
import { getNamespaceFromToken } from '@/components/settings/SettingsNav'
import { useAppContext } from '@/lib/app-context'
import { queryKeys } from '@/lib/query-keys'
import { useTranslation } from '@/lib/use-translation'

const GITHUB_TOKEN_CREATE_URL = 'https://github.com/settings/personal-access-tokens/new'

// Re-read the hub's stored status every 5 min while the page is mounted —
// this hits the hub's own GET (a settings read, no GitHub call), never a
// fresh validation, so an open tab doesn't become a background consumer of
// GitHub's rate budget. Catches the gap between this and the hub's own 6h
// recheck timer; a left-open tab shouldn't show hours-stale "Working".
const STATUS_POLL_INTERVAL_MS = 5 * 60 * 1000

// Ticks a local re-render once a minute while the stored check is still
// 'valid' with a known future expiry -- the expiry-vs-clock comparison
// below is only evaluated at render time, and TanStack Query's structural
// sharing means a poll that returns byte-identical status data need not
// re-render this component at all. Without an independent tick, "Working"
// could stay on screen on an otherwise-idle tab for however long it takes
// something else to trigger a render, well past the moment the page
// already had enough information to know better.
const EXPIRY_WATCH_INTERVAL_MS = 60 * 1000

const RESULT_COLOR: Record<GithubCredentialCheckResult, string> = {
    valid: 'text-green-600',
    expired: 'text-red-500',
    invalid: 'text-red-500',
    rate_limited: 'text-amber-600',
    error: 'text-amber-600',
}

export default function SettingsGithubPage() {
    const { t } = useTranslation()
    const { api, token, baseUrl } = useAppContext()
    const queryClient = useQueryClient()
    const [tokenInput, setTokenInput] = useState('')
    const [formError, setFormError] = useState<string | null>(null)
    const [actionError, setActionError] = useState<string | null>(null)
    // Snapshot of the token the owner actually confirmed by clicking Save --
    // a plain ref, not state, so an edit to the (still-interactive) input
    // after confirming cannot change what a PAUSED mutation sends once it
    // resumes. mutate() with no argument (see save.mutationFn) means the
    // alternative -- reading tokenInput live -- would use whatever is in
    // the field at RESUME time, not what was CONFIRMED, if the mutation
    // pauses on a network drop (the default networkMode) and the owner
    // edits the field during that window.
    const confirmedTokenRef = useRef('')

    // Scoped by namespace AND baseUrl, not just a fixed key. Namespace: a
    // same-tab account swap without a full reload must get a fresh cache
    // entry, never render a prior owner's cached repo names to whoever is
    // authenticated now (the hub's own GET already 403s a non-owner;
    // `enabled` stops this page from even asking on their behalf).
    // baseUrl: a same-tab HUB switch is similar but sharper -- App.tsx
    // already calls `queryClient.clear()` on a baseUrl change, but that
    // can't cancel a request already in flight. Without baseUrl in the
    // key, a slow "Check now" started against hub A that resolves AFTER
    // switching to hub B would write hub A's private repo names and
    // revision into the SAME cache entry hub B's page reads, because both
    // hubs' owners share the `default` namespace. Including baseUrl means
    // that late write lands on a key nothing currently subscribes to --
    // and since each mutation's onSuccess closes over the statusQueryKey
    // from the render where it started, this falls out for free without
    // needing to track "which hub started this mutation" separately.
    const namespace = getNamespaceFromToken(token)
    const isOwner = namespace === 'default'
    // Checked against THIS page's own serving origin, not the hub's
    // (buildUrl's) resolved destination -- a cross-hub baseUrl switch means
    // those can legitimately differ (see the key comment above), and the
    // risk here is different too: an attacker able to alter the page's own
    // HTML/JS in transit (because the page itself was served over
    // cleartext) can read a token as it's typed, independent of whatever
    // the eventual PUT's own destination check (requestCredential) allows.
    // Hiding the field is the only remedy for that -- refusing the submit
    // afterward, as that check already does, is too late.
    const pageIsCleartext = isCleartextOrigin(new URL(window.location.href))
    const statusQueryKey = [...queryKeys.githubCredential, namespace, baseUrl]
    const statusQuery = useQuery({
        queryKey: statusQueryKey,
        queryFn: () => api.fetchGithubCredential(),
        enabled: Boolean(api) && isOwner,
        refetchInterval: STATUS_POLL_INTERVAL_MS,
        retry: false,
    })

    // A functional update, not a plain overwrite: a mutation's response reflects
    // the state as of when the REQUEST was made, and a slower one (save, clear,
    // recheck -- any of the three) can still resolve after a faster write from
    // elsewhere (another tab, or this tab's own periodic poll observing that
    // other write) already advanced the cache to a newer revision. Applying the
    // slower, now-stale response unconditionally would walk the displayed state
    // backwards -- e.g. a delayed "Check now" resurrecting a credential a
    // concurrent Remove already took away. Revision is the server's own
    // monotonic counter (see setGithubCredential's doc comment), so comparing it
    // numerically is enough to tell which response is actually newer; the
    // immediately-following invalidateQueries still reconciles everything else,
    // but must not be the ONLY thing standing between a stale write and the
    // screen -- that refetch can itself fail.
    function applyStatus(status: GithubCredentialStatus) {
        queryClient.setQueryData(statusQueryKey, (current: GithubCredentialStatus | undefined) =>
            current && current.revision > status.revision ? current : status
        )
    }

    // A poll or the initial mount fetch can still be in flight when a
    // mutation resolves — without cancelling it first, that GET can land
    // *after* the mutation's own setQueryData and silently overwrite it
    // (e.g. a stale "configured" read resurrecting a just-removed token's
    // display). Cancel before applying, then invalidate so a fresh GET
    // reconciles anything else that may have changed. Same pattern on all
    // three mutations, not just Remove — all of them race the same poll.
    const save = useMutation({
        // expectedRevision is a `mutate()` ARGUMENT, captured by the caller
        // at confirmation time (see the onSubmit handler) -- not read live
        // from `statusQuery.data` here. TanStack Query re-applies a
        // pending/paused mutation's OPTIONS object on every render, so a
        // live read would pick up whatever revision the page happens to
        // display at RESUME time (e.g. after an already-in-flight Check
        // now updated it while this mutation sat paused offline), not what
        // the owner actually saw when they clicked Save. The revision
        // isn't secret, so an argument (Devtools-visible) is fine here --
        // unlike the token, which stays in a ref for exactly that reason.
        //
        // Reads the token from a ref, not from `tokenInput` state and not
        // as a `mutate()` argument. Not state: `tokenInput` stays editable
        // while a mutation is paused (offline) or in flight, so reading it
        // live here would send whatever the field holds when the mutation
        // finally RUNS, not what the owner actually CONFIRMED by clicking
        // Save -- see confirmedTokenRef. Not an argument: React Query
        // Devtools (enabled in dev, web/src/main.tsx) displays a
        // mutation's `variables` verbatim, so passing the raw PAT as the
        // argument would leave it inspectable there even after the
        // password field clears on success.
        mutationFn: (expectedRevision: number) => api.setGithubCredential(confirmedTokenRef.current, expectedRevision),
        onMutate: async () => {
            // Both errors now render above the configured/unconfigured split
            // (see the comment at that render site), so a stale error from
            // a *different* mutation can outlive the view transition that
            // made it irrelevant unless every mutation clears both on start.
            setFormError(null)
            setActionError(null)
            await queryClient.cancelQueries({ queryKey: statusQueryKey })
        },
        onSuccess: (status) => {
            applyStatus(status)
            setTokenInput('')
            void queryClient.invalidateQueries({ queryKey: statusQueryKey })
        },
        onError: (error) => {
            // A 409 conflict means someone else's write already landed with
            // a newer revision -- refetch so the next attempt's
            // expectedRevision isn't the same stale value that just failed.
            setFormError(apiErrorMessage(error, t('dialog.error.default')))
            void queryClient.invalidateQueries({ queryKey: statusQueryKey })
        },
        // Fires after mutationFn has actually read confirmedTokenRef
        // (success or error, but not while merely paused offline awaiting
        // reconnect -- the mutation hasn't run yet at that point, so the
        // snapshot it still needs is left alone). Once the request has
        // happened, the raw token has no further purpose sitting in a ref
        // React DevTools can inspect for as long as this page stays mounted.
        onSettled: () => {
            confirmedTokenRef.current = ''
        },
    })

    const clear = useMutation({
        // Same reasoning as save: expectedRevision is a mutate() argument
        // captured at confirmation time (see the Remove button's onClick),
        // not read live here -- otherwise a Remove paused offline could
        // resume using whatever revision a concurrent Check now or another
        // tab's save had since updated the page to, bypassing the conflict
        // check against a credential the owner never actually saw when
        // they confirmed Remove.
        mutationFn: (expectedRevision: number) => api.clearGithubCredential(expectedRevision),
        onMutate: async () => {
            setFormError(null)
            setActionError(null)
            await queryClient.cancelQueries({ queryKey: statusQueryKey })
        },
        onSuccess: (status) => {
            applyStatus(status)
            void queryClient.invalidateQueries({ queryKey: statusQueryKey })
        },
        onError: (error) => {
            setActionError(apiErrorMessage(error, t('dialog.error.default')))
            void queryClient.invalidateQueries({ queryKey: statusQueryKey })
        },
    })

    const recheck = useMutation({
        mutationFn: () => api.recheckGithubCredential(),
        onMutate: async () => {
            setFormError(null)
            setActionError(null)
            await queryClient.cancelQueries({ queryKey: statusQueryKey })
        },
        onSuccess: (status) => {
            applyStatus(status)
            void queryClient.invalidateQueries({ queryKey: statusQueryKey })
        },
        onError: (error) => {
            setActionError(apiErrorMessage(error, t('dialog.error.default')))
            void queryClient.invalidateQueries({ queryKey: statusQueryKey })
        },
    })

    const status = statusQuery.data
    const check = status?.check ?? null
    // `check.result` is only as fresh as `checkedAt` -- the 5-min poll
    // re-reads stored state (no new GitHub call) and the hub's own interval
    // can be hours away, so a token that expired after its last successful
    // check can still read "Working" here for nearly that whole window even
    // though the data needed to know better (expiresAt) is already on hand.
    // Computed from wall-clock `Date.now()`, so this degrades the display on
    // its own as soon as the known expiry passes, without waiting on the hub.
    const expiryPassedSinceLastCheck = check?.result === 'valid'
        && check.expiresAt !== null
        && new Date(check.expiresAt).getTime() <= Date.now()

    // See EXPIRY_WATCH_INTERVAL_MS. Only runs while there's an actual
    // future expiry to watch for; stops itself (via the effect cleanup)
    // once the check changes to anything else, the expiry clears, or it's
    // already passed -- nothing to re-render for after that point.
    //
    // expiryPassedSinceLastCheck is in the dependency list, not just the
    // guard -- the inline comparison this replaced was only ever evaluated
    // once, at the moment the effect itself ran, and never re-checked on
    // each tick. Without it as a dependency, crossing the expiry mid-tick
    // never re-ran the effect, so the interval (and the once-a-minute
    // re-render it causes) kept firing forever once started, long after
    // there was anything left to watch for.
    const [, forceExpiryRecheck] = useState(0)
    useEffect(() => {
        if (check?.result !== 'valid' || check.expiresAt === null || expiryPassedSinceLastCheck) return
        const interval = setInterval(() => forceExpiryRecheck((tick) => tick + 1), EXPIRY_WATCH_INTERVAL_MS)
        return () => clearInterval(interval)
    }, [check?.result, check?.expiresAt, expiryPassedSinceLastCheck])

    return (
        <SettingsPageContent description={t('settings.github.description')}>
            <SettingsSection title={t('settings.github.title')}>
                <div className="space-y-4 px-3 py-3">
                    <p className="text-sm text-[var(--app-hint)]">{t('settings.github.whatHapiDoes')}</p>

                    {!isOwner ? (
                        // The query is `enabled: isOwner`, so for a non-owner it never
                        // settles either way (not success, not error) -- without this
                        // check first, `!status` below would show the loading spinner
                        // forever instead of an explanation.
                        <p className="text-sm text-[var(--app-hint)]">{t('settings.github.ownerOnly')}</p>
                    ) : !status ? (
                        // `status` (statusQuery.data) is `undefined` while loading AND on an
                        // error that has never yet succeeded -- rendering the setup form in
                        // either case would let an owner submit a brand-new token before
                        // learning the hub already has one configured, silently replacing it.
                        // Gated on `!status`, not `!statusQuery.isSuccess`: TanStack Query
                        // flips `isSuccess` to false on ANY failed fetch, including a
                        // background poll that fails AFTER a successful initial load, while
                        // still retaining the last-loaded `data` -- using `isSuccess` here
                        // would replace an already-configured view (hint, Remove, Check now,
                        // and any in-progress password input) with this loading/error block
                        // on every failed 5-min poll, even though the last known status is
                        // still sitting right there in `status`. Only the guidance/configured
                        // split below may decide "unconfigured"; this block is only ever
                        // "we have never successfully learned anything yet".
                        <div className="space-y-2 text-sm">
                            {statusQuery.isError ? (
                                <>
                                    <p className="text-red-500">{t('settings.github.loadError')}</p>
                                    <Button type="button" variant="outline" size="sm" onClick={() => void statusQuery.refetch()}>
                                        {t('settings.github.retry')}
                                    </Button>
                                </>
                            ) : (
                                <>
                                    <Spinner size="sm" label={null} />
                                    <span className="text-[var(--app-hint)]">{t('settings.github.loading')}</span>
                                </>
                            )}
                        </div>
                    ) : (
                        <>
                            {/* Rendered here, not inside the setup form below, so a save
                                conflict's error stays visible even after the invalidated
                                query resolves and flips this view from the setup form to
                                the configured state -- otherwise the rejection message
                                vanishes the instant the winning credential's status loads,
                                and a fast refresh can make that look like the rejected
                                submission actually succeeded. */}
                            {/* Suppressed on the same combined state the guidance box below
                                already suppresses itself for (!configured && cleartext): the
                                cleartext warning already says everything there is to say when
                                the field it's gating isn't shown either way, and stacking a
                                second amber box on top of it is noise, not new information. */}
                            {statusQuery.isError && !(pageIsCleartext && !status?.configured) && (
                                <p className="rounded-lg border border-[var(--app-border)] bg-[var(--app-subtle-bg)] p-2 text-xs text-amber-600">
                                    {t('settings.github.refreshError')}{' '}
                                    <button
                                        type="button"
                                        className="underline"
                                        onClick={() => void statusQuery.refetch()}
                                    >
                                        {t('settings.github.retry')}
                                    </button>
                                </p>
                            )}
                            {formError && <p className="text-sm text-red-500">{formError}</p>}
                            {actionError && <p className="text-sm text-red-500">{actionError}</p>}

                            {!status?.configured && !pageIsCleartext && (
                                <div className="space-y-2 rounded-lg border border-[var(--app-border)] bg-[var(--app-subtle-bg)] p-3 text-sm">
                                    <p className="font-medium">{t('settings.github.guidance.title')}</p>
                                    <ul className="list-disc space-y-1 pl-5 text-[var(--app-hint)]">
                                        <li>{t('settings.github.guidance.step1')}</li>
                                        <li>{t('settings.github.guidance.step2')}</li>
                                        <li>{t('settings.github.guidance.step3')}</li>
                                    </ul>
                                    <a
                                        href={GITHUB_TOKEN_CREATE_URL}
                                        target="_blank"
                                        rel="noreferrer"
                                        className="inline-block text-[var(--app-link)] underline"
                                    >
                                        {t('settings.github.guidance.createLink')}
                                    </a>
                                </div>
                            )}

                            {!status?.configured ? (
                                pageIsCleartext ? (
                                    <p className="rounded-lg border border-[var(--app-border)] bg-[var(--app-subtle-bg)] p-3 text-sm text-amber-600">
                                        {t('settings.github.cleartextBlocked')}
                                    </p>
                                ) : (
                                <form
                                    className="space-y-2"
                                    onSubmit={(event) => {
                                        event.preventDefault()
                                        const trimmed = tokenInput.trim()
                                        if (!trimmed || save.isPending) return
                                        confirmedTokenRef.current = trimmed
                                        save.mutate(statusQuery.data?.revision ?? 0)
                                    }}
                                >
                                    <label className="block text-sm font-medium" htmlFor="github-token-input">
                                        {t('settings.github.tokenLabel')}
                                    </label>
                                    <input
                                        id="github-token-input"
                                        type="password"
                                        autoComplete="off"
                                        spellCheck={false}
                                        value={tokenInput}
                                        onChange={(event) => setTokenInput(event.target.value)}
                                        placeholder="github_pat_…"
                                        className="w-full rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] px-3 py-2 text-sm text-[var(--app-fg)]"
                                    />
                                    <Button type="submit" disabled={save.isPending || !tokenInput.trim()}>
                                        {save.isPending && <Spinner size="sm" label={null} className="text-[var(--app-button-text)]" />}
                                        {t('settings.github.save')}
                                    </Button>
                                </form>
                                )
                            ) : (
                                <div className="space-y-3">
                                    <div className="flex items-center justify-between gap-3">
                                        <span className="font-mono text-sm">{status.hint}</span>
                                        <div className="flex gap-2">
                                            <Button
                                                type="button"
                                                variant="outline"
                                                size="sm"
                                                disabled={recheck.isPending}
                                                onClick={() => recheck.mutate()}
                                            >
                                                {recheck.isPending && <Spinner size="sm" label={null} />}
                                                {t('settings.github.recheck')}
                                            </Button>
                                            <Button
                                                type="button"
                                                variant="outline"
                                                size="sm"
                                                disabled={clear.isPending}
                                                onClick={() => {
                                                    if (window.confirm(t('settings.github.clearConfirm'))) clear.mutate(statusQuery.data?.revision ?? 0)
                                                }}
                                            >
                                                {t('settings.github.clear')}
                                            </Button>
                                        </div>
                                    </div>

                                    {check ? (
                                        <div className="space-y-1 rounded-lg border border-[var(--app-border)] p-3 text-sm">
                                            <p className={`font-medium ${expiryPassedSinceLastCheck ? 'text-amber-600' : RESULT_COLOR[check.result]}`}>
                                                {expiryPassedSinceLastCheck
                                                    ? t('settings.github.result.valid.expiryPassed')
                                                    : check.result === 'expired' && check.expiredReason === 'inferred'
                                                        // GitHub's own 401 never said "expired" here -- this
                                                        // classification came from comparing the recorded
                                                        // expiry to the clock, with no evidence of whether
                                                        // the rejection or the expiry came first (it could be
                                                        // a live revocation that happens to postdate the
                                                        // recorded expiry). "Token has expired" would assert
                                                        // a cause the hub never established; say only what's
                                                        // actually known.
                                                        ? t('settings.github.result.expired.inferred')
                                                        : t(`settings.github.result.${check.result}`)}
                                            </p>
                                            {check.login && <p>{t('settings.github.identity', { login: check.login })}</p>}
                                            <p>
                                                {(() => {
                                                    const isExpiredResult = check.result === 'expired'
                                                    const isInferred = isExpiredResult && check.expiredReason === 'inferred'
                                                    // For an inferred result, show the date actually USED for
                                                    // the inference (confirmedExpiresAt) rather than
                                                    // check.expiresAt -- that field can carry a different,
                                                    // fresher (but unconfirmed) date from the same 401's own
                                                    // header. Showing that one here would put a date on screen
                                                    // that disagrees with the "recorded expiry has also
                                                    // passed" headline above, which is about the CONFIRMED
                                                    // date, not whatever this response's header happened to
                                                    // say.
                                                    const displayExpiresAt = isInferred ? status?.confirmedExpiresAt ?? null : check.expiresAt
                                                    if (!displayExpiresAt) return t('settings.github.expiry.none')
                                                    const isPastDate = new Date(displayExpiresAt).getTime() <= Date.now()
                                                    const isConfirmedExpired = isExpiredResult && check.expiredReason === 'confirmed'
                                                    const date = new Date(displayExpiresAt).toLocaleString()
                                                    // "Expired" asserts a cause -- reserve it for a confirmed
                                                    // expiry (GitHub's own message) whose date ALSO agrees
                                                    // (is in the past). `expiresAt` can be a STALE date
                                                    // carried forward from an earlier check (see
                                                    // confirmedExpiredWithoutDate's doc comment) -- a
                                                    // confirmed expiry with a still-future carried date would
                                                    // say "Expired {future date}", which looks just as
                                                    // self-contradictory to a reader as the plain "Expires
                                                    // {date}" it replaces, so it falls to the neutral
                                                    // "Recorded expiry" framing instead. Any `result ===
                                                    // 'expired'` gets that neutral label whenever its date
                                                    // doesn't itself support the word "Expired" -- past-dated
                                                    // 'valid'/'inferred', or any still-future date on an
                                                    // 'expired' result, confirmed or not.
                                                    if (isConfirmedExpired && isPastDate) return t('settings.github.expiry.past', { date })
                                                    if (isPastDate || isExpiredResult) return t('settings.github.expiry.recorded', { date })
                                                    return t('settings.github.expiry', { date })
                                                })()}
                                            </p>
                                            {check.visibleRepoCount !== null && (
                                                <p>
                                                    {t('settings.github.visibleRepos', {
                                                        count: check.hasMoreRepos ? `${check.visibleRepoCount}+` : String(check.visibleRepoCount),
                                                    })}
                                                </p>
                                            )}
                                            {check.visibleRepos.length > 0 && (
                                                <>
                                                    {check.visibleRepoCount !== null
                                                        && check.visibleRepoCount > Math.min(10, check.visibleRepos.length) && (
                                                        <p className="text-xs text-[var(--app-hint)]">
                                                            {t('settings.github.visibleReposSample', {
                                                                shown: Math.min(10, check.visibleRepos.length),
                                                                total: check.hasMoreRepos ? `${check.visibleRepoCount}+` : String(check.visibleRepoCount),
                                                            })}
                                                        </p>
                                                    )}
                                                    <ul className="list-disc pl-5 text-[var(--app-hint)]">
                                                        {check.visibleRepos.slice(0, 10).map((repo) => (
                                                            <li key={repo}>{repo}</li>
                                                        ))}
                                                    </ul>
                                                </>
                                            )}
                                            {check.visibleReposError && (
                                                <p className="text-amber-600">{t('settings.github.visibleReposError')}</p>
                                            )}
                                            {status.broadScopeWarning && (
                                                <p className="text-amber-600">{t('settings.github.broadScopeWarning')}</p>
                                            )}
                                            {check.error && <p className="text-red-500">{check.error}</p>}
                                            <p className="text-xs text-[var(--app-hint)]">
                                                {t('settings.github.checkedAt', { time: new Date(check.checkedAt).toLocaleString() })}
                                            </p>
                                        </div>
                                    ) : (
                                        <p className="text-sm text-[var(--app-hint)]">{t('settings.github.unvalidated')}</p>
                                    )}
                                </div>
                            )}
                        </>
                    )}

                    <p className="text-xs text-[var(--app-hint)]">{t('settings.github.hubCredentialNote')}</p>
                </div>
            </SettingsSection>
        </SettingsPageContent>
    )
}
