import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { getFlavorLabel, isKnownFlavor } from '@hapi/protocol'
import type { StorageCleanupStatus, StorageUsageSession } from '@hapi/protocol/apiTypes'
import type { ApiClient } from '@/api/client'
import { DeleteSessionDialog } from '@/components/DeleteSessionDialog'
import { getNamespaceFromToken } from '@/components/settings/SettingsNav'
import { SettingsChoiceGroup, SettingsPageContent, SettingsRow, SettingsSection } from '@/components/settings/SettingsPrimitives'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { SelectControl } from '@/components/ui/select-control'
import { useSessionActions } from '@/hooks/mutations/useSessionActions'
import { useAppContext } from '@/lib/app-context'
import { formatFileSize } from '@/lib/file-metadata'
import { queryKeys } from '@/lib/query-keys'
import { formatRelativeTime } from '@/lib/relativeTime'
import { useTranslation } from '@/lib/use-translation'

const DAY_MS = 24 * 60 * 60 * 1000
/** Start of each age range in days: a day, a week, then 30-day months up to a year. */
const AGES = [
    { start: 0, key: 'day' },
    { start: 1, key: 'week' },
    { start: 7, key: 'month' },
    ...Array.from({ length: 11 }, (_, index) => ({ start: (index + 1) * 30, key: 'months' })),
    { start: 360, key: 'year' },
]
const CLEANUP_DAYS = [90, 30, 7]
const LARGEST_SESSIONS = 20

function sumBytes(sessions: StorageUsageSession[]): number {
    return sessions.reduce((sum, session) => sum + session.bytes, 0)
}

function agentLabel(agent: string): string {
    return isKnownFlavor(agent) ? getFlavorLabel(agent) : agent
}

function UsageChart(props: { sessions: StorageUsageSession[] }) {
    const { t } = useTranslation()
    const [groupBy, setGroupBy] = useState<'age' | 'agent'>('age')
    const now = Date.now()
    const ageLabel = (lastUsedAt: number): string => {
        const days = (now - lastUsedAt) / DAY_MS
        const { start, key } = AGES.findLast((age) => days >= age.start) ?? AGES[0]
        return t(`settings.storage.age.${key}`, { from: start / 30, to: start / 30 + 1 })
    }
    const groups = new Map<string, { label: string; sessions: number; bytes: number }>()
    // Newest first, which also puts the age ranges in order.
    for (const session of [...props.sessions].sort((a, b) => b.lastUsedAt - a.lastUsedAt)) {
        if (session.bytes === 0) continue
        const label = groupBy === 'age' ? ageLabel(session.lastUsedAt) : agentLabel(session.agent)
        const group = groups.get(label) ?? { label, sessions: 0, bytes: 0 }
        group.sessions += 1
        group.bytes += session.bytes
        groups.set(label, group)
    }
    const rows = [...groups.values()]
    if (groupBy === 'agent') rows.sort((a, b) => b.bytes - a.bytes)
    const total = sumBytes(props.sessions)
    // From blue through purple to orange, so neighbors differ and old use looks warm.
    const color = (index: number): string => `hsl(${210 + (180 * index) / Math.max(1, rows.length - 1)} 75% 58%)`

    return (
        <>
            <SettingsChoiceGroup
                label={t('settings.storage.groupBy')}
                hideLabel
                value={groupBy}
                options={[
                    { value: 'age', label: t('settings.storage.byAge') },
                    { value: 'agent', label: t('settings.storage.byAgent') },
                ]}
                onChange={setGroupBy}
            />
            {total === 0 ? <SettingsRow label={t('settings.storage.empty')} /> : (
                <div className="px-3 py-3">
                    <div data-testid="storage-bar" aria-hidden="true" className="flex h-4 gap-0.5 overflow-hidden rounded">
                        {rows.map((row, index) => (
                            <div
                                key={row.label}
                                className="min-w-0.5 basis-0"
                                style={{ flexGrow: row.bytes / total, backgroundColor: color(index) }}
                            />
                        ))}
                    </div>
                    <ul className="mt-3 space-y-3">
                        {rows.map((row, index) => (
                            <li key={row.label} className="flex gap-2.5 text-sm">
                                <span
                                    aria-hidden="true"
                                    className="mt-1 h-3 w-3 shrink-0 rounded-sm"
                                    style={{ backgroundColor: color(index) }}
                                />
                                <div className="min-w-0 flex-1">
                                    <div className="flex items-center justify-between gap-3 text-[var(--app-fg)]">
                                        <span className="min-w-0 truncate font-medium">{row.label}</span>
                                        <span className="shrink-0 tabular-nums">
                                            {formatFileSize(row.bytes)} · {Math.round((row.bytes / total) * 1000) / 10}%
                                        </span>
                                    </div>
                                    <div className="text-xs text-[var(--app-hint)]">
                                        {t('settings.storage.sessionCount', { n: row.sessions.toLocaleString() })}
                                    </div>
                                </div>
                            </li>
                        ))}
                    </ul>
                </div>
            )}
        </>
    )
}

function CleanupProgress(props: { status: StorageCleanupStatus }) {
    const { t } = useTranslation()
    const { running, total, deleted, failed } = props.status
    return (
        <div className="px-3 py-3 text-sm text-[var(--app-fg)]" role="status">
            {running
                ? t('settings.storage.cleanupRunning', { done: deleted + failed.length, total })
                : t('settings.storage.cleanupDone', { deleted, total })}
            {failed.length > 0 ? (
                <div className="mt-2">
                    <div>{t('settings.storage.cleanupFailed')}</div>
                    <ul className="mt-1 space-y-1 text-xs text-[var(--app-hint)]">
                        {failed.map((session) => (
                            <li key={session.id} className="break-words">
                                <Link to="/sessions/$sessionId" params={{ sessionId: session.id }} className="text-[var(--app-link)] hover:underline">
                                    {session.title}
                                </Link>
                                {' · '}{session.error}
                            </li>
                        ))}
                    </ul>
                </div>
            ) : null}
        </div>
    )
}

function CleanupSection(props: {
    api: ApiClient | null
    sessions: StorageUsageSession[]
    status: StorageCleanupStatus | null
    onStarted: (status: StorageCleanupStatus) => Promise<void>
}) {
    const { t } = useTranslation()
    const [days, setDays] = useState(90)
    const [chosenAgent, setAgent] = useState('')
    // Fixed when the dialog opens, so exactly what it shows is deleted.
    const [confirming, setConfirming] = useState<{ sessions: StorageUsageSession[]; agent: string; lastUsedBefore: number } | null>(null)
    const [starting, setStarting] = useState(false)
    const agents = [...new Set(props.sessions.map((session) => session.agent))].sort()
    // The chosen agent is gone once its last session is deleted.
    const agent = agents.includes(chosenAgent) ? chosenAgent : ''
    const lastUsedBefore = Date.now() - days * DAY_MS
    const matches = props.sessions.filter((session) =>
        session.deletable && session.lastUsedAt < lastUsedBefore && (!agent || session.agent === agent))

    const start = async () => {
        if (!props.api || !confirming) return
        setStarting(true)
        try {
            await props.onStarted(await props.api.startStorageCleanup({
                sessionIds: confirming.sessions.map(({ id }) => id),
                lastUsedBefore: confirming.lastUsedBefore,
            }))
        } finally {
            setStarting(false)
        }
    }

    return (
        <SettingsSection title={t('settings.storage.cleanup')} description={t('settings.storage.cleanupHint')}>
            <SettingsChoiceGroup
                label={t('settings.storage.unusedFor')}
                value={days}
                options={CLEANUP_DAYS.map((value) => ({ value, label: t('settings.storage.days', { n: value }) }))}
                onChange={setDays}
                columns={3}
            />
            <label className="flex min-h-12 items-center justify-between gap-3 px-3 py-3">
                <span className="text-sm font-medium text-[var(--app-fg)]">{t('settings.storage.byAgent')}</span>
                <SelectControl
                    value={agent}
                    onChange={(event) => setAgent(event.target.value)}
                    containerClassName="w-full max-w-[55%]"
                    className="rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] py-1.5 pl-2 text-sm text-[var(--app-fg)]"
                >
                    <option value="">{t('settings.storage.allAgents')}</option>
                    {agents.map((value) => <option key={value} value={value}>{agentLabel(value)}</option>)}
                </SelectControl>
            </label>
            <SettingsRow
                label={matches.length > 0
                    ? `${t('settings.storage.sessionCount', { n: matches.length.toLocaleString() })} · ${formatFileSize(sumBytes(matches))}`
                    : t('settings.storage.cleanupNone')}
                trailing={(
                    <Button
                        type="button"
                        variant="destructive"
                        size="sm"
                        disabled={matches.length === 0 || props.status?.running}
                        onClick={() => setConfirming({ sessions: matches, agent, lastUsedBefore })}
                    >
                        {t('settings.storage.cleanupAction')}
                    </Button>
                )}
            />
            {props.status ? <CleanupProgress status={props.status} /> : null}
            <ConfirmDialog
                isOpen={confirming !== null}
                onClose={() => setConfirming(null)}
                title={t('settings.storage.confirmTitle')}
                description={t('settings.storage.confirmDescription', {
                    age: t('settings.storage.days', { n: days }),
                    agent: confirming?.agent ? agentLabel(confirming.agent) : t('settings.storage.allAgents'),
                    n: (confirming?.sessions.length ?? 0).toLocaleString(),
                    size: formatFileSize(sumBytes(confirming?.sessions ?? [])) ?? '',
                })}
                confirmLabel={t('dialog.delete.confirm')}
                confirmingLabel={t('settings.storage.confirming')}
                onConfirm={start}
                isPending={starting}
                destructive
            />
        </SettingsSection>
    )
}

function DeleteLargestDialog(props: {
    api: ApiClient | null
    session: StorageUsageSession
    onClose: () => void
    refresh: () => Promise<unknown>
}) {
    const { t } = useTranslation()
    const { deleteSession, isPending } = useSessionActions(props.api, props.session.id)
    return (
        <DeleteSessionDialog
            isOpen
            api={props.api}
            sessionId={props.session.id}
            onClose={props.onClose}
            description={t('dialog.delete.description', { name: props.session.title })}
            onConfirm={async () => {
                try {
                    await deleteSession()
                } finally {
                    await props.refresh()
                }
            }}
            isPending={isPending}
        />
    )
}

function LargestSessions(props: { api: ApiClient | null; sessions: StorageUsageSession[]; refresh: () => Promise<unknown> }) {
    const { t } = useTranslation()
    const [deleting, setDeleting] = useState<StorageUsageSession | null>(null)
    const largest = props.sessions
        .filter(({ bytes }) => bytes > 0)
        .sort((a, b) => b.bytes - a.bytes)
        .slice(0, LARGEST_SESSIONS)
    if (largest.length === 0) return null
    return (
        <SettingsSection title={t('settings.storage.largest')}>
            {largest.map((session) => (
                <div key={session.id} className="flex items-center gap-3 px-3 py-3">
                    <div className="min-w-0 flex-1">
                        <Link
                            to="/sessions/$sessionId"
                            params={{ sessionId: session.id }}
                            className="block truncate text-sm font-medium text-[var(--app-fg)] hover:underline"
                        >
                            {session.title}
                        </Link>
                        <div className="mt-0.5 text-xs text-[var(--app-hint)]">
                            {agentLabel(session.agent)} · {formatRelativeTime(session.lastUsedAt, t)}
                        </div>
                    </div>
                    <span className="shrink-0 text-sm tabular-nums text-[var(--app-fg)]">{formatFileSize(session.bytes)}</span>
                    <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        // An active session has to be archived first.
                        disabled={session.active}
                        aria-label={t('settings.storage.deleteSession', { name: session.title })}
                        onClick={() => setDeleting(session)}
                    >
                        {session.active ? t('settings.storage.active') : t('dialog.delete.confirm')}
                    </Button>
                </div>
            ))}
            {deleting ? (
                <DeleteLargestDialog api={props.api} session={deleting} onClose={() => setDeleting(null)} refresh={props.refresh} />
            ) : null}
        </SettingsSection>
    )
}

export default function SettingsStoragePage() {
    const { api, token, baseUrl } = useAppContext()
    const { t } = useTranslation()
    const namespace = getNamespaceFromToken(token)
    const isOwner = namespace === 'default'
    const queryClient = useQueryClient()
    const queryKey = [...queryKeys.storageUsage, namespace, baseUrl]
    const query = useQuery({
        queryKey,
        queryFn: async () => {
            if (!api) throw new Error('API unavailable')
            return await api.getStorageUsage()
        },
        enabled: Boolean(api) && isOwner,
        staleTime: 0,
        retry: false,
        refetchOnWindowFocus: true,
        // The hub measures sizes and deletes sessions in the background.
        refetchInterval: ({ state: { data } }) => data?.scan === 'running' || data?.cleanup?.running ? 1_000 : false,
    })

    if (!isOwner) {
        return (
            <SettingsPageContent description={t('settings.storage.description')}>
                <SettingsSection><SettingsRow label={t('settings.ownerOnly')} /></SettingsSection>
            </SettingsPageContent>
        )
    }

    const { data } = query
    return (
        <SettingsPageContent description={t('settings.storage.description')}>
            {query.isLoading ? <SettingsSection><SettingsRow label={t('settings.storage.loading')} /></SettingsSection> : null}
            {query.error ? (
                <SettingsSection>
                    <SettingsRow
                        label={t('settings.storage.error')}
                        description={query.error.message}
                        trailing={(
                            <Button type="button" variant="outline" size="sm" disabled={query.isFetching} onClick={() => void query.refetch()}>
                                {t('button.retry')}
                            </Button>
                        )}
                    />
                </SettingsSection>
            ) : null}
            {data ? (
                <>
                    <SettingsSection>
                        <SettingsRow
                            label={t('settings.storage.databaseSize')}
                            trailing={<span className="text-lg font-semibold tabular-nums text-[var(--app-fg)]">{formatFileSize(data.totalBytes)}</span>}
                        >
                            <code className="mt-0.5 block break-all text-xs text-[var(--app-hint)]">{data.path}</code>
                        </SettingsRow>
                        {data.freeBytes !== null ? (
                            <SettingsRow
                                label={t('settings.storage.freeSpace')}
                                trailing={<span className="text-sm tabular-nums text-[var(--app-fg)]">{formatFileSize(data.freeBytes)}</span>}
                            />
                        ) : null}
                    </SettingsSection>
                    <SettingsSection title={t('settings.storage.usage')} description={t('settings.storage.usageHint')}>
                        {data.scan === 'failed' ? <SettingsRow label={t('settings.storage.measureFailed')} /> : null}
                        {data.sessions
                            ? <UsageChart sessions={data.sessions} />
                            : data.scan === 'running' ? <SettingsRow label={t('settings.storage.measuring')} /> : null}
                    </SettingsSection>
                    {data.sessions ? (
                        <>
                            <CleanupSection
                                api={api}
                                sessions={data.sessions}
                                status={data.cleanup}
                                // Shows progress and keeps polling even if the next status request fails.
                                onStarted={async (cleanup) => {
                                    // An older response must not overwrite the new status.
                                    await queryClient.cancelQueries({ queryKey })
                                    queryClient.setQueryData(queryKey, { ...data, cleanup })
                                    void queryClient.invalidateQueries({ queryKey })
                                }}
                            />
                            <LargestSessions api={api} sessions={data.sessions} refresh={query.refetch} />
                        </>
                    ) : null}
                </>
            ) : null}
        </SettingsPageContent>
    )
}
