import type { AgentState } from '@/types/api'

type PiExtensionUiState = NonNullable<AgentState['piExtensionUi']>
type Placement = 'aboveEditor' | 'belowEditor'

/**
 * Pi extension widgets (by placement) and, above the editor, the one-line
 * status. Renders nothing unless an extension has published something.
 */
export function PiExtensionUi(props: { state?: PiExtensionUiState | null; placement: Placement }) {
    const widgets = Object.entries(props.state?.widgets ?? {})
        .filter(([, widget]) => widget.placement === props.placement && widget.lines.length > 0)
    const status = props.placement === 'aboveEditor'
        ? Object.values(props.state?.status ?? {}).filter(Boolean).join(' · ')
        : ''
    if (widgets.length === 0 && !status) return null

    return (
        <div data-testid={`pi-extension-ui-${props.placement}`} className={`${props.placement === 'aboveEditor' ? 'mb-2' : 'mt-2'} flex flex-col gap-1 text-xs text-[var(--app-hint)]`}>
            {widgets.length > 0 ? (
                // Keep 15rem for the editor and its controls; the regions above and below share half of the rest.
                <div className="flex max-h-[calc((var(--app-viewport-height,100dvh)-15rem)*0.25)] flex-col gap-1 overflow-y-auto">
                    {widgets.map(([key, widget]) => (
                        <div key={key} className="whitespace-pre-wrap break-words rounded-md bg-[var(--app-subtle-bg)] px-3 py-1.5 font-mono">
                            {widget.lines.join('\n')}
                        </div>
                    ))}
                </div>
            ) : null}
            {status ? <div className="shrink-0 truncate" title={status}>{status}</div> : null}
        </div>
    )
}
