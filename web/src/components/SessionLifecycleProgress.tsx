import { LoaderIcon } from '@/components/icons'
import { useTranslation } from '@/lib/use-translation'

export function SessionLifecycleProgress({ active, archiving, reopening }: {
    active: boolean
    archiving: boolean
    reopening: boolean
}) {
    const { t } = useTranslation()
    if (!archiving && !reopening) return null

    const label = archiving
        ? t(active ? 'dialog.archive.confirming' : 'dialog.archive.cleaning')
        : t('dialog.reopen.pending')
    return (
        <span role="status" className="flex min-w-0 items-center gap-1.5 text-xs text-[var(--app-hint)]">
            <LoaderIcon aria-hidden="true" className="h-3 w-3 shrink-0 motion-safe:animate-spin" />
            <span className="min-w-0 truncate" title={label}>{label}</span>
        </span>
    )
}
