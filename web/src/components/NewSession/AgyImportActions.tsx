import type { LocalSessionListItem } from '@/lib/localSessionImport'
import { useTranslation } from '@/lib/use-translation'
import { LocalSessionImportActions } from './LocalSessionImportActions'

/** Antigravity-flavored wrapper around the generic import actions strip. */
export function AgyImportActions(props: {
    selectedSession: LocalSessionListItem | null
    isLoading: boolean
    isDisabled: boolean
    error: string | null
    onChooseHistory: () => void
    onClear: () => void
}) {
    const { t } = useTranslation()
    const acpError = props.selectedSession?.acpResumeSupported === false
        ? t('agyImport.error.acpRequired')
        : null
    const effectiveError = props.error ?? acpError
    return (
        <div className="flex flex-col">
            <LocalSessionImportActions
                labels={{
                    inlineTitle: t('agyImport.inline.title'),
                    inlineDescription: t('agyImport.inline.description'),
                    inlineClear: t('agyImport.inline.clear'),
                    inlineChoose: t('agyImport.inline.choose'),
                    loading: t('agyImport.loading')
                }}
                selectedSession={props.selectedSession}
                isLoading={props.isLoading}
                isDisabled={props.isDisabled}
                error={effectiveError}
                onChooseHistory={props.onChooseHistory}
                onClear={props.onClear}
            />
            {props.selectedSession?.continuedInHapi && !effectiveError ? (
                <div className="-mt-1 px-3 pb-2 text-[11px] text-[var(--app-hint)]">
                    {t('agyImport.inline.continuedInHapi')}
                </div>
            ) : null}
        </div>
    )
}
