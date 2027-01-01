import { useState } from 'react'
import { ModelSearchList } from '@/components/ModelSearchList'
import { SearchIcon } from '@/components/ToolCard/icons'
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { SelectControl } from '@/components/ui/select-control'
import { useTranslation } from '@/lib/use-translation'

type Option = { value: string; label: string; group?: string }

export function ModelSelectControl(props: {
    options: Option[]
    value: string
    onChange: (value: string) => void
    disabled?: boolean
    testId?: string
    label?: string
    searchable?: boolean
}) {
    const { t } = useTranslation()
    const [open, setOpen] = useState(false)
    // Keep the native select and the searchable list in the same group order.
    const groups = new Map<string, Option[]>()
    for (const option of props.options) {
        const group = option.group ?? ''
        if (!groups.has(group)) groups.set(group, [])
        groups.get(group)!.push(option)
    }

    return (
        <div className="flex items-center gap-2">
            <SelectControl
                containerClassName="flex-1"
                data-testid={props.testId}
                aria-label={props.label ?? t('newSession.model')}
                value={props.value}
                onChange={event => props.onChange(event.target.value)}
                disabled={props.disabled}
                className="py-2 pl-3 text-sm rounded-lg border border-[var(--app-divider)] bg-[var(--app-bg)] text-[var(--app-text)] focus:outline-none focus:ring-2 focus:ring-[var(--app-link)] disabled:opacity-50"
            >
                {Array.from(groups, ([group, options]) => {
                    const rows = options.map(option => (
                        <option key={option.value} value={option.value}>{option.label}</option>
                    ))
                    return group ? <optgroup key={group} label={group}>{rows}</optgroup> : rows
                })}
            </SelectControl>
            {props.searchable !== false && props.options.length > 1 ? (
                <Dialog open={open} onOpenChange={setOpen}>
                    <DialogTrigger asChild>
                        <button
                            type="button"
                            disabled={props.disabled}
                            aria-label={t('misc.searchModels')}
                            title={t('misc.searchModels')}
                            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-[var(--app-divider)] text-[var(--app-link)] hover:bg-[var(--app-secondary-bg)] disabled:opacity-50"
                        >
                            <SearchIcon className="h-5 w-5" />
                        </button>
                    </DialogTrigger>
                    <DialogContent aria-describedby={undefined}>
                        <DialogTitle className="mb-3 pr-10">{t('newSession.model')}</DialogTitle>
                        <div className="-mx-3 max-h-[55dvh] overflow-y-auto overscroll-contain">
                            <ModelSearchList
                                options={Array.from(groups.values()).flat()}
                                selectedValue={props.value}
                                disabled={props.disabled}
                                onSelect={option => {
                                    props.onChange(option.value)
                                    setOpen(false)
                                }}
                            />
                        </div>
                    </DialogContent>
                </Dialog>
            ) : null}
        </div>
    )
}
