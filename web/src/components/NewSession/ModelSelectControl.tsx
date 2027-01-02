import { useEffect, useState, type KeyboardEvent } from 'react'
import * as Popover from '@radix-ui/react-popover'
import { ModelSearchList, modelOptionName } from '@/components/ModelSearchList'
import { SelectControl } from '@/components/ui/select-control'
import { useTranslation } from '@/lib/use-translation'

type Option = { value: string; label: string; group?: string }

// Keep each provider's options together even when the catalog interleaves them.
function groupOptions(options: Option[]) {
    const groups = new Map<string, Option[]>()
    for (const option of options) {
        const group = option.group ?? ''
        if (!groups.has(group)) groups.set(group, [])
        groups.get(group)!.push(option)
    }
    return Array.from(groups.values()).flat()
}

function navigateResults(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return
    const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('input, button:enabled'))
    const index = controls.indexOf(event.target as HTMLElement)
    if (index === -1) return
    event.preventDefault()
    controls[index + (event.key === 'ArrowDown' ? 1 : -1)]?.focus()
}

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
    const label = props.label ?? t('newSession.model')
    const controlClass = 'w-full rounded-lg border border-[var(--app-divider)] bg-[var(--app-bg)] py-2 pl-3 text-sm text-[var(--app-text)] focus:outline-none focus:ring-2 focus:ring-[var(--app-link)] disabled:opacity-50'

    const searchable = props.searchable !== false && props.options.length > 1
    useEffect(() => {
        if (!searchable || props.disabled) setOpen(false)
    }, [searchable, props.disabled])

    if (!searchable) {
        return (
            <SelectControl
                data-testid={props.testId}
                aria-label={label}
                value={props.value}
                disabled={props.disabled}
                className={controlClass}
                onChange={event => props.onChange(event.target.value)}
            >
                {props.options.map(option => (
                    <option key={option.value} value={option.value}>{option.label}</option>
                ))}
            </SelectControl>
        )
    }

    const selected = props.options.find(option => option.value === props.value)
    const displayValue = selected?.label ?? (props.value || props.options[0]?.label)

    return (
        <Popover.Root open={open} onOpenChange={setOpen}>
            <Popover.Trigger
                role="combobox"
                data-testid={props.testId}
                aria-label={label}
                title={selected ? modelOptionName(selected) : displayValue}
                disabled={props.disabled}
                className={`${controlClass} flex min-w-0 items-center justify-between gap-2 pr-3 text-left`}
                onKeyDown={event => {
                    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                        event.preventDefault()
                        setOpen(true)
                    }
                }}
            >
                <span className="truncate">{displayValue}</span>
                <svg aria-hidden="true" className="h-4 w-4 shrink-0" viewBox="0 0 24 24" fill="none"
                    stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="m6 9 6 6 6-6" />
                </svg>
            </Popover.Trigger>
            <Popover.Portal>
                <Popover.Content
                    data-model-scroll=""
                    aria-label={label}
                    align="start"
                    sideOffset={4}
                    collisionPadding={8}
                    className="z-50 max-h-[min(20rem,var(--radix-popover-content-available-height))] w-[var(--radix-popover-trigger-width)] overflow-y-auto overscroll-contain rounded-lg border border-[var(--app-divider)] bg-[var(--app-bg)] pb-1 text-[var(--app-fg)] shadow-lg"
                    onKeyDown={navigateResults}
                    onEscapeKeyDown={event => {
                        if (event.isComposing) event.preventDefault()
                    }}
                >
                    <ModelSearchList
                        options={open ? groupOptions(props.options) : []}
                        selectedValue={props.value}
                        disabled={props.disabled}
                        onSelect={option => {
                            // Reapplying the same Cursor family would clear its selected variant.
                            if (option.value !== props.value) props.onChange(option.value)
                            setOpen(false)
                        }}
                    />
                </Popover.Content>
            </Popover.Portal>
        </Popover.Root>
    )
}
