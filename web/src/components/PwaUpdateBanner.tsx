import { useOnlineStatus } from '@/hooks/useOnlineStatus'
import { usePlatform } from '@/hooks/usePlatform'
import { usePwaUpdateContext } from '@/lib/pwa-update-context'
import { useTranslation } from '@/lib/use-translation'
import { useVoiceOptional } from '@/lib/voice-context'

export function PwaUpdateBanner({ topClassName, inStatusStack = false }: { topClassName?: string; inStatusStack?: boolean } = {}) {
    const { t } = useTranslation()
    const { needRefresh, chunkLoadFailed, reload } = usePwaUpdateContext()
    const isOnline = useOnlineStatus()
    const { haptic } = usePlatform()

    if (!needRefresh && !chunkLoadFailed) {
        return null
    }

    // A waiting service worker confirms a new version. Without one, all that is
    // known is that part of the app could not be loaded.
    const title = needRefresh ? t('pwa.update.title') : t('pwa.chunkLoadFailed.title')
    const body = needRefresh ? t('pwa.update.body') : t('pwa.chunkLoadFailed.body')

    const topClass = topClassName ?? (isOnline
        ? 'top-[calc(env(safe-area-inset-top)+0.5rem)]'
        : 'top-[calc(env(safe-area-inset-top)+2.5rem)]')
    const placement = inStatusStack ? 'mx-4 mt-2 shrink-0' : `fixed left-4 right-4 z-50 ${topClass}`

    return (
        <div
            data-testid="pwa-update-banner"
            className={`${placement} bg-[var(--app-secondary-bg)] border border-[var(--app-border)] rounded-lg p-4 shadow-lg`}
        >
            <div className="flex items-center justify-between gap-3">
                <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium text-[var(--app-fg)]">
                        {title}
                    </p>
                    <p className="text-xs text-[var(--app-hint)] mt-0.5">
                        {body}
                    </p>
                </div>
                <button
                    type="button"
                    onClick={() => {
                        haptic.impact('light')
                        reload()
                    }}
                    className="shrink-0 px-4 py-2 bg-[var(--app-fg)] text-[var(--app-bg)] rounded-lg text-sm font-medium active:opacity-80"
                >
                    {t('pwa.update.reload')}
                </button>
            </div>

            {/* The rationale talks about a new version, so only show it when one is waiting. */}
            {needRefresh && (
                <details className="mt-3 border-t border-[var(--app-border)] pt-2">
                    <summary className="cursor-pointer text-xs text-[var(--app-link)] active:opacity-60 list-none [&::-webkit-details-marker]:hidden">
                        {t('pwa.update.whyToggle')}
                    </summary>
                    <p className="mt-2 text-xs text-[var(--app-hint)] leading-relaxed">
                        {t('pwa.update.whyBody')}
                    </p>
                </details>
            )}
        </div>
    )
}

export function PwaUpdateBannerWithStatusOffset({
    isSyncing,
    isReconnecting,
    inStatusStack,
}: {
    isSyncing: boolean
    isReconnecting: boolean
    inStatusStack?: boolean
}) {
    const voice = useVoiceOptional()
    const hasTopStatusBanner =
        isSyncing ||
        isReconnecting ||
        Boolean(voice && voice.status === 'error' && voice.errorMessage)

    return (
        <PwaUpdateBanner
            inStatusStack={inStatusStack}
            topClassName={hasTopStatusBanner
                ? 'top-[calc(env(safe-area-inset-top)+3rem)]'
                : undefined}
        />
    )
}
