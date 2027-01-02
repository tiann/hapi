import type { TerminalSummary } from './terminalCommand'

/** One line of a shortened command: the earlier steps shrink first, so the last one stays visible. */
export function TerminalLine(props: { line: TerminalSummary }) {
    const { head, tail } = props.line
    return (
        <span className="flex min-w-0">
            <span className="min-w-0 truncate">{head}</span>
            {tail ? <span className={`${head ? 'max-w-[75%] shrink-0' : 'min-w-0'} truncate whitespace-pre`}>{tail}</span> : null}
        </span>
    )
}
