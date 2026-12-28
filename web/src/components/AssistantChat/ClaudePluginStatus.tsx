import { isDisplayableHttpHref } from '@hapi/protocol'
import { useOpenExternalLinksInNewTab } from '@/hooks/useOpenExternalLinksInNewTab'

type Link = { label: string; href: string }

// `[label](address)`, or a bare address up to the punctuation that ends it.
const LINK = /\[([^[\]]+)\]\((https?:\/\/(?:[^\s()]|\([^\s()]*\))+)\)|https?:\/\/[^\s<>"、。，；：！？（）「」『』《》【】]+/gi

const OPENING: Record<string, string> = { ')': '(', ']': '[', '}': '{' }

function trimAddress(address: string): string {
    const last = address.slice(-1)
    const opening = OPENING[last]
    const isOutside = opening
        ? address.split(last).length > address.split(opening).length
        : /[.,;:!?']/.test(last)
    return isOutside ? trimAddress(address.slice(0, -1)) : address
}

function splitLinks(text: string): Array<string | Link> {
    const parts: Array<string | Link> = []
    let end = 0
    for (const match of text.matchAll(LINK)) {
        const [source, label, target] = match
        const href = target ?? trimAddress(source)
        if (!isDisplayableHttpHref(href)) continue
        parts.push(text.slice(end, match.index), { label: label ?? href, href })
        end = match.index + (target ? source.length : href.length)
    }
    parts.push(text.slice(end))
    return parts
}

/** Status lines of Claude Code plugins, named as in the terminal, with their links clickable. */
export function ClaudePluginStatus(props: { status?: Record<string, string> | null }) {
    const { openExternalLinksInNewTab } = useOpenExternalLinksInNewTab()
    const lines = Object.entries(props.status ?? {})
    if (lines.length === 0) return null

    return (
        <div
            data-testid="claude-plugin-status"
            className="mb-2 flex max-h-[calc((var(--app-viewport-height,100dvh)-15rem)*0.25)] shrink-0 flex-col gap-1 overflow-y-auto px-2 text-xs leading-5 text-[var(--app-hint)]"
        >
            {lines.map(([plugin, text]) => (
                <div key={plugin} className="break-words">
                    {plugin}:{' '}
                    {splitLinks(text).map((part, index) => typeof part === 'string' ? part : (
                        <a
                            key={index}
                            href={part.href}
                            title={part.href}
                            target={openExternalLinksInNewTab ? '_blank' : undefined}
                            rel={openExternalLinksInNewTab ? 'noopener noreferrer' : undefined}
                            className="font-medium text-[var(--app-link)] underline decoration-[color:var(--app-link-muted)] underline-offset-3"
                        >
                            {part.label}
                        </a>
                    ))}
                </div>
            ))}
        </div>
    )
}
