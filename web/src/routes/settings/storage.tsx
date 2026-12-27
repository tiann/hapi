import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { getFlavorLabel, isKnownFlavor } from '@hapi/protocol'
import {
    STORAGE_CLEANUP_DAYS,
    type StorageAge,
    type StorageCleanupDays,
    type StorageCleanupStatus,
    type StorageUsageGroup,
    type StorageUsageSession,
} from '@hapi/protocol/apiTypes'
import { apiErrorMessage, type ApiClient } from '@/api/client'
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

const AGES: StorageAge[] = ['under7', '7to30', '30to90', 'over90']
const AGES_OLDER_THAN: Record<StorageCleanupDays, StorageAge[]> = {
    90: ['over90'],
    30: ['30to90', 'over90'],
    7: ['7to30', '30to90', 'over90'],
}

type ChartRow = { key: string; label: string; bytes: number; sessions: number }

function sumGroups(groups: StorageUsageGroup[], field: 'bytes' | 'sessions' | 'deletableBytes' | 'deletableSessions'): number {
    return groups.reduce((sum, group) => sum + group[field], 0)
}

function formatPercent(part: number, total: number): string {
    return `${total > 0 ? Math.round((part / total) * 1000) / 10 : 0}%`
}

function useAgentLabel(): (agent: string) => string {
    const { t } = useTranslation()
    return (agent) => {
        if (isKnownFlavor(agent)) return getFlavorLabel(agent)
        return agent === 'unknown' ? t('settings.storage.unknownAgent') : agent
    }
}

function ProgressBar(props: { percent: number }) {
    return (
        <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-[var(--app-subtle-bg)]">
            <div className="h-full rounded-full bg-[var(--app-link)]" style={{ width: `${props.percent}%` }} />
        </div>
    )
}

function UsageChart(props: { groups: StorageUsageGroup[] }) {
    const { t } = useTranslation()
    const agentLabel = useAgentLabel()
    const [groupBy, setGroupBy] = useState<'age' | 'agent'>('age')
    const total = sumGroups(props.groups, 'bytes')
    const row = (key: string, label: string, groups: StorageUsageGroup[]): ChartRow => ({
        key, label, bytes: sumGroups(groups, 'bytes'), sessions: sumGroups(groups, 'sessions')
    })
    const rows = groupBy === 'age'
        ? AGES.map((age) => row(age, t(`settings.storage.age.${age}`), props.groups.filter((group) => group.age === age)))
        : [...new Set(props.groups.map((group) => group.agent))]
            .map((agent) => row(agent, agentLabel(agent), props.groups.filter((group) => group.agent === agent)))
            .sort((a, b) => b.bytes - a.bytes)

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
            {total === 0 ? <SettingsRow label={t('settings.storage.empty')} /> : rows.map((item) => (
                <div key={item.key} data-testid={`storage-row-${item.key}`} className="px-3 py-3">
                    <div className="flex items-center justify-between gap-3 text-sm">
                        <span className="min-w-0 truncate font-medium text-[var(--app-fg)]">{item.label}</span>
                        <span className="shrink-0 tabular-nums text-[var(--app-fg)]">
                            {formatFileSize(item.bytes)} · {formatPercent(item.bytes, total)}
                        </span>
                    </div>
                    <ProgressBar percent={(item.bytes / total) * 100} />
                    <div className="mt-1 text-xs text-[var(--app-hint)]">
                        {t('settings.storage.sessionCount', { n: item.sessions.toLocaleString() })}
                    </div>
                </div>
            ))}
        </>
    )
}

function CleanupProgress(props: { status: StorageCleanupStatus }) {
    const { t } = useTranslation()
    const { running, total, deleted, failed } = props.status
    const done = deleted + failed.length
    return (
        <div className="px-3 py-3 text-sm text-[var(--app-fg)]" role="status">
            {running
                ? t('settings.storage.cleanupRunning', { done, total })
                : t('settings.storage.cleanupDone', { deleted, total })}
            {running ? <ProgressBar percent={total > 0 ? (done / total) * 100 : 0} /> : null}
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
    groups: StorageUsageGroup[]
    status: StorageCleanupStatus | null
    onStarted: (status: StorageCleanupStatus) => void
    refresh: () => Promise<unknown>
}) {
    const { t } = useTranslation()
    const agentLabel = useAgentLabel()
    const [olderThanDays, setOlderThanDays] = useState<StorageCleanupDays>(90)
    const [agent, setAgent] = useState('')
    const [confirming, setConfirming] = useState(false)
    const [starting, setStarting] = useState(false)
    const matches = props.groups.filter((group) =>
        AGES_OLDER_THAN[olderThanDays].includes(group.age) && (!agent || group.agent === agent))
    const sessions = sumGroups(matches, 'deletableSessions')
    const size = formatFileSize(sumGroups(matches, 'deletableBytes')) ?? ''
    const ageLabel = (days: StorageCleanupDays): string => t('settings.storage.days', { n: days })
    const agents = [...new Set([...props.groups.map((group) => group.agent), ...(agent ? [agent] : [])])].sort()

    const start = async () => {
        if (!props.api) return
        setStarting(true)
        try {
            props.onStarted(await props.api.startStorageCleanup({ olderThanDays, sessions, ...(agent ? { agent } : {}) }))
        } catch (error) {
            throw new Error(apiErrorMessage(error, t('dialog.error.default')))
        } finally {
            await props.refresh()
            setStarting(false)
        }
    }

    return (
        <SettingsSection title={t('settings.storage.cleanup')} description={t('settings.storage.cleanupHint')}>
            <SettingsChoiceGroup
                label={t('settings.storage.unusedFor')}
                value={olderThanDays}
                options={STORAGE_CLEANUP_DAYS.map((days) => ({ value: days, label: ageLabel(days) }))}
                onChange={setOlderThanDays}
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
                label={sessions > 0
                    ? `${t('settings.storage.sessionCount', { n: sessions.toLocaleString() })} · ${size}`
                    : t('settings.storage.cleanupNone')}
                trailing={(
                    <Button
                        type="button"
                        variant="destructive"
                        size="sm"
                        disabled={sessions === 0 || props.status?.running}
                        onClick={() => {
                            setConfirming(true)
                            void props.refresh()
                        }}
                    >
                        {t('settings.storage.cleanupAction')}
                    </Button>
                )}
            />
            {props.status ? <CleanupProgress status={props.status} /> : null}
            <ConfirmDialog
                isOpen={confirming}
                onClose={() => setConfirming(false)}
                title={t('settings.storage.confirmTitle')}
                description={t('settings.storage.confirmDescription', {
                    age: ageLabel(olderThanDays),
                    agent: agent ? agentLabel(agent) : t('settings.storage.allAgents'),
                    n: sessions.toLocaleString(),
                    size,
                })}
                confirmLabel={t('dialog.delete.confirm')}
                confirmingLabel={t('settings.storage.confirming')}
                onConfirm={start}
                isPending={starting}
                isConfirmDisabled={sessions === 0}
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
    const agentLabel = useAgentLabel()
    const [deleting, setDeleting] = useState<StorageUsageSession | null>(null)
    return (
        <SettingsSection title={t('settings.storage.largest')}>
            {props.sessions.map((session) => (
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
                        {data.usage
                            ? <UsageChart groups={data.usage.groups} />
                            : data.scan === 'running' ? <SettingsRow label={t('settings.storage.measuring')} /> : null}
                    </SettingsSection>
                    {data.usage || data.cleanup ? (
                        <CleanupSection
                            api={api}
                            groups={data.usage?.groups ?? []}
                            status={data.cleanup}
                            // Shows progress and keeps polling even if the next status request fails.
                            onStarted={(cleanup) => queryClient.setQueryData(queryKey, { ...data, cleanup })}
                            refresh={query.refetch}
                        />
                    ) : null}
                    {data.usage && data.usage.largest.length > 0 ? (
                        <LargestSessions api={api} sessions={data.usage.largest} refresh={query.refetch} />
                    ) : null}
                </>
            ) : null}
        </SettingsPageContent>
    )
}
