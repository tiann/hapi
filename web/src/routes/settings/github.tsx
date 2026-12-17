import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { ApiError, type GithubCredentialCheckResult, type GithubCredentialStatus } from '@/api/client'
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

const RESULT_COLOR: Record<GithubCredentialCheckResult, string> = {
    valid: 'text-green-600',
    expired: 'text-red-500',
    invalid: 'text-red-500',
    rate_limited: 'text-amber-600',
    error: 'text-amber-600',
}

export default function SettingsGithubPage() {
    const { t } = useTranslation()
    const { api, token } = useAppContext()
    const queryClient = useQueryClient()
    const [tokenInput, setTokenInput] = useState('')
    const [formError, setFormError] = useState<string | null>(null)
    const [actionError, setActionError] = useState<string | null>(null)

    // Scoped by namespace, not just a fixed key: a same-tab account swap
    // without a full reload must get a fresh cache entry, never render a
    // prior owner's cached repo names to whoever is authenticated now. The
    // hub's own GET already 403s a non-owner; `enabled` stops this page
    // from even asking on their behalf.
    const namespace = getNamespaceFromToken(token)
    const isOwner = namespace === 'default'
    const statusQuery = useQuery({
        queryKey: [...queryKeys.githubCredential, namespace],
        queryFn: () => api.fetchGithubCredential(),
        enabled: Boolean(api) && isOwner,
        refetchInterval: STATUS_POLL_INTERVAL_MS,
    })

    function applyStatus(status: GithubCredentialStatus) {
        queryClient.setQueryData([...queryKeys.githubCredential, namespace], status)
    }

    const save = useMutation({
        mutationFn: (token: string) => api.setGithubCredential(token),
        onMutate: () => setFormError(null),
        onSuccess: (status) => {
            applyStatus(status)
            setTokenInput('')
        },
        onError: (error) => {
            setFormError(error instanceof ApiError ? error.message : t('dialog.error.default'))
        },
    })

    const clear = useMutation({
        mutationFn: () => api.clearGithubCredential(),
        onMutate: () => setActionError(null),
        onSuccess: (status) => applyStatus(status),
        onError: (error) => {
            setActionError(error instanceof ApiError ? error.message : t('dialog.error.default'))
        },
    })

    const recheck = useMutation({
        mutationFn: () => api.recheckGithubCredential(),
        onMutate: () => setActionError(null),
        onSuccess: (status) => applyStatus(status),
        onError: (error) => {
            setActionError(error instanceof ApiError ? error.message : t('dialog.error.default'))
        },
    })

    const status = statusQuery.data
    const check = status?.check ?? null

    return (
        <SettingsPageContent description={t('settings.github.description')}>
            <SettingsSection title={t('settings.github.title')}>
                <div className="space-y-4 px-3 py-3">
                    <p className="text-sm text-[var(--app-hint)]">{t('settings.github.whatHapiDoes')}</p>

                    {!status?.configured && (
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
                        <form
                            className="space-y-2"
                            onSubmit={(event) => {
                                event.preventDefault()
                                const trimmed = tokenInput.trim()
                                if (!trimmed || save.isPending) return
                                save.mutate(trimmed)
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
                            {formError && <p className="text-sm text-red-500">{formError}</p>}
                            <Button type="submit" disabled={save.isPending || !tokenInput.trim()}>
                                {save.isPending && <Spinner size="sm" label={null} className="text-[var(--app-button-text)]" />}
                                {t('settings.github.save')}
                            </Button>
                        </form>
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
                                            if (window.confirm(t('settings.github.clearConfirm'))) clear.mutate()
                                        }}
                                    >
                                        {t('settings.github.clear')}
                                    </Button>
                                </div>
                            </div>
                            {actionError && <p className="text-sm text-red-500">{actionError}</p>}

                            {check ? (
                                <div className="space-y-1 rounded-lg border border-[var(--app-border)] p-3 text-sm">
                                    <p className={`font-medium ${RESULT_COLOR[check.result]}`}>
                                        {t(`settings.github.result.${check.result}`)}
                                    </p>
                                    {check.login && <p>{t('settings.github.identity', { login: check.login })}</p>}
                                    <p>
                                        {check.expiresAt
                                            ? t('settings.github.expiry', { date: new Date(check.expiresAt).toLocaleString() })
                                            : t('settings.github.expiry.none')}
                                    </p>
                                    {check.visibleRepoCount !== null && (
                                        <p>
                                            {t('settings.github.visibleRepos', {
                                                count: check.hasMoreRepos ? `${check.visibleRepoCount}+` : String(check.visibleRepoCount),
                                            })}
                                        </p>
                                    )}
                                    {check.visibleRepos.length > 0 && (
                                        <ul className="list-disc pl-5 text-[var(--app-hint)]">
                                            {check.visibleRepos.slice(0, 10).map((repo) => (
                                                <li key={repo}>{repo}</li>
                                            ))}
                                        </ul>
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

                    <p className="text-xs text-[var(--app-hint)]">{t('settings.github.hubCredentialNote')}</p>
                </div>
            </SettingsSection>
        </SettingsPageContent>
    )
}
