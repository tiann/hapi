import { Fragment, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from '@/lib/use-translation'

type ModelOption = { value: string | null; label: string; group?: string; variantIds?: string[] }

export function modelOptionName(option: ModelOption): string {
    return option.group ? `${option.label} (${option.group})` : option.label
}

/** Keep the query local to the open picker and return the original option on selection. */
export function ModelSearchList<T extends ModelOption>(props: {
    options: T[]
    selectedValue: string | null | undefined
    disabled?: boolean
    onSelect: (option: T) => void
}) {
    const { t } = useTranslation()
    const [query, setQuery] = useState('')
    const searchHeader = useRef<HTMLDivElement>(null)
    const [sticky, setSticky] = useState(true)
    const showSearch = props.options.length > 1 || Boolean(query)
    useLayoutEffect(() => {
        const header = searchHeader.current
        const scroller = header?.closest<HTMLElement>('[data-model-scroll]')
        if (!header || !scroller) return
        // A pinned field must leave enough space for at least one result.
        const measure = () => setSticky(scroller.clientHeight >= header.offsetHeight + 40)
        measure()
        if (typeof ResizeObserver === 'undefined') return
        const observer = new ResizeObserver(measure)
        observer.observe(scroller)
        observer.observe(header)
        return () => observer.disconnect()
    }, [showSearch])
    const term = query.trim().toLowerCase()
    const matches = term ? props.options.filter(option =>
        option.label.toLowerCase().includes(term)
        || option.value?.toLowerCase().includes(term)
        || option.variantIds?.some(id => id.toLowerCase().includes(term))
    ) : props.options

    return (
        <>
            {showSearch ? (
                <div ref={searchHeader} className={`bg-[var(--app-bg)] px-3 py-1.5 ${sticky ? 'sticky top-0 z-10' : ''}`}>
                    <input
                        type="search"
                        aria-label={t('misc.searchModels')}
                        placeholder={t('misc.searchModels')}
                        autoComplete="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        className="w-full rounded-lg border border-[var(--app-divider)] bg-[var(--app-secondary-bg)] px-3 py-1.5 text-base focus:outline-none focus:ring-2 focus:ring-[var(--app-link)] sm:text-sm"
                        value={query}
                        onChange={event => setQuery(event.target.value)}
                        onKeyDown={event => {
                            // The chat picker lives inside the message form.
                            if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.preventDefault()
                        }}
                    />
                </div>
            ) : null}
            {matches.length === 0 ? (
                <div role="status" className="px-3 py-2 text-sm text-[var(--app-hint)]">
                    {t('misc.noMatchingModels')}
                </div>
            ) : null}
            {matches.map((option, index) => {
                const selected = option.value === props.selectedValue
                return (
                    <Fragment key={option.value ?? 'auto'}>
                        {option.group && option.group !== matches[index - 1]?.group ? (
                            <div className="px-3 pt-2 pb-0.5 text-xs font-medium text-[var(--app-hint)]">
                                {option.group}
                            </div>
                        ) : null}
                        <button
                            type="button"
                            disabled={props.disabled}
                            aria-label={modelOptionName(option)}
                            aria-pressed={selected}
                            className={`flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-sm transition-colors enabled:hover:bg-[var(--app-secondary-bg)] disabled:cursor-not-allowed disabled:opacity-50 ${showSearch && sticky ? 'scroll-mt-14' : ''}`}
                            onFocus={event => {
                                // Shift+Tab can focus a row already inside the scroller but behind the sticky field.
                                const header = searchHeader.current
                                const row = event.currentTarget
                                if (sticky && header && row.getBoundingClientRect().top < header.getBoundingClientRect().bottom) {
                                    row.scrollIntoView({ block: 'start' })
                                }
                            }}
                            onClick={() => props.onSelect(option)}
                            onMouseDown={event => event.preventDefault()}
                        >
                            <div className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full border-2 ${selected ? 'border-[var(--app-link)]' : 'border-[var(--app-hint)]'}`}>
                                {selected && <div className="h-2 w-2 rounded-full bg-[var(--app-link)]" />}
                            </div>
                            <span className={`min-w-0 break-words ${selected ? 'text-[var(--app-link)]' : ''}`}>
                                {option.label}
                            </span>
                        </button>
                    </Fragment>
                )
            })}
        </>
    )
}
