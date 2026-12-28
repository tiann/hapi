import { isDisplayableHttpHref } from '@hapi/protocol'
import { useOpenExternalLinksInNewTab } from '@/hooks/useOpenExternalLinksInNewTab'
import { punctuationBoundary } from '@/lib/remark-strip-cjk-autolink'

type Link = { label: string; href: string }

// `[label](address)`, or a bare address with the text that follows it without a space.
const LINK = /\[([^[\]]+)\]\((https?:\/\/(?:[^\s()]|\([^\s()]*\))+)\)|https?:\/\/[^\s<>"]+/i

const OPENING: Record<string, string> = { ')': '(', ']': '[', '}': '{' }

function trimAddress(address: string): string {
    const last = address.slice(-1)
    const opening = OPENING[last]
    const isOutside = opening
        ? address.split(last).length > address.split(opening).length
        : /[.,;:!?']/.test(last)
    return isOutside ? trimAddress(address.slice(0, -1)) : address
}

function bareAddress(source: string): string {
    const boundary = punctuationBoundary(source)
    return trimAddress(boundary < 0 ? source : source.slice(0, boundary))
}

function splitLinks(text: string): Array<string | Link> {
    const match = LINK.exec(text)
    if (!match) return [text]
    const [source, label, target] = match
    const href = target ?? bareAddress(source)
    const end = match.index + (target ? source.length : href.length)
    const link = isDisplayableHttpHref(href) ? { label: label ?? href, href } : text.slice(match.index, end)
    return [text.slice(0, match.index), link, ...splitLinks(text.slice(end))]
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
