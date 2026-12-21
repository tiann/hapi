import { useId, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { BUILTIN_OPENAI_LIVE_MODELS, isOpenAILiveModelId } from '@hapi/protocol/voice'
import type { ApiClient } from '@/api/client'
import { Button } from '@/components/ui/button'
import { SelectControl } from '@/components/ui/select-control'
import { useTranslation } from '@/lib/use-translation'


export const OPENAI_LIVE_MODELS_QUERY_KEY = ['openai-live-models'] as const

export function OpenAILiveModelSetting({ api }: { api: ApiClient }) {
    const { t } = useTranslation()
    const inputId = useId()
    const client = useQueryClient()
    const key = ['openai-live-model-preference'] as const
    const preference = useQuery({ queryKey: key, queryFn: ({ signal }) => api.fetchOpenAILiveModelPreference(signal) })
    const save = useMutation({
        mutationFn: (model: string) => api.saveOpenAILiveModelPreference(model),
        onMutate: () => client.cancelQueries({ queryKey: key }),
        onSuccess: (result) => {
            client.setQueryData(key, result)
            setDraft(null)
        }
    })
    const model = preference.data?.model ?? ''
    const [draft, setDraft] = useState<string | null>(null)
    const refreshRequested = useRef(false)
    const discovery = useQuery({
        queryKey: OPENAI_LIVE_MODELS_QUERY_KEY,
        queryFn: ({ signal }) => {
            const refresh = refreshRequested.current
            refreshRequested.current = false
            return api.fetchOpenAILiveModels(signal, refresh)
        },
        staleTime: 60_000,
        retry: false
    })
    const models = [...new Set([...BUILTIN_OPENAI_LIVE_MODELS, ...(discovery.data?.models ?? []), ...(model ? [model] : [])])]
    const validDraft = draft?.trim() ?? ''

    const selectModel = (nextModel: string) => {
        save.mutate(nextModel)
    }

    return (
        <div className="space-y-2 px-3 py-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <label htmlFor={inputId} className="text-sm font-medium">{t('settings.voice.openaiLive.model')}</label>
                <div className="flex max-w-full items-center gap-2">
                    <SelectControl
                        id={inputId}
                        disabled={!preference.data || save.isPending}
                        value={draft === null ? model : ''}
                        onChange={(event) => {
                            if (event.target.value) selectModel(event.target.value)
                            else setDraft('')
                        }}
                        className="rounded-lg border border-[var(--app-border)] bg-[var(--app-fg)]/5 py-1.5 pl-2 text-sm"
                    >
                        {models.map((id) => <option key={id} value={id}>{id}</option>)}
                        <option value="">{t('settings.voice.openaiLive.customModel')}</option>
                    </SelectControl>
                    <Button type="button" variant="outline" size="sm" disabled={discovery.isFetching} onClick={() => {
                        refreshRequested.current = true
                        void discovery.refetch()
                    }}>
                        {t('settings.voice.openaiLive.refreshModels')}
                    </Button>
                </div>
            </div>
            {draft !== null ? (
                <form className="flex flex-wrap gap-2" onSubmit={(event) => {
                    event.preventDefault()
                    if (isOpenAILiveModelId(validDraft)) selectModel(validDraft)
                }}>
                    <input
                        aria-label={t('settings.voice.openaiLive.customModel')}
                        className="min-w-0 flex-1 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] px-2 text-sm"
                        value={draft}
                        placeholder="gpt-live-1.2"
                        onChange={(event) => setDraft(event.target.value)}
                        autoCapitalize="none"
                        autoComplete="off"
                        spellCheck={false}
                        maxLength={100}
                        autoFocus
                    />
                    <Button type="submit" size="sm" disabled={save.isPending || !isOpenAILiveModelId(validDraft)}>
                        {t('settings.voice.openaiLive.saveModel')}
                    </Button>
                </form>
            ) : null}
            {preference.isError || save.isError ? (
                <p role="alert">{(save.error ?? preference.error)?.message}</p>
            ) : null}
            {discovery.isError ? (
                <p role="status" className="text-xs text-[var(--app-hint)]">{t('settings.voice.openaiLive.modelsUnavailable')}</p>
            ) : null}
        </div>
    )
}
