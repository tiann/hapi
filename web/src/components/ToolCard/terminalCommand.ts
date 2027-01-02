// Display heuristic only. Never reconstruct execution or permission inputs from it.
type Step = { op: string; text: string; hinted: string; rank: number }
const closes = new Map(Object.entries({
    for: 'done', while: 'done', until: 'done', select: 'done', if: 'fi', case: 'esac', '{': '}'
}))

function tellingLine(body: string): string {
    const lines = body.split('\n').map(line => line.trim()).filter(Boolean)
    if (lines[0]?.startsWith('#') && !lines[0].startsWith('#!')) return lines[0]
    return lines.find(line => !/^(?:import|from|#|\/\/|const .*require|set -)/.test(line)) ?? ''
}

// Prefer destructive/remote operations, then writes and builds, then inspection, then setup.
function rank(command: string): number {
    const x = command.replace(/^(?:(?:\w+=\S*|timeout(?: -[ks] \S+| -(?![ks] )\S+)* [^-\s]\S*|env|time|nohup)\s+)+(?=\S)/, '')
    if (/^rm\s/.test(x)) {
        const paths = x.replace(/\d?>\S+/g, '').trim().split(/\s+/).slice(1).filter(arg => !arg.startsWith('-'))
        if (paths.every(path => !path.includes('..') && /^["']?(?:\/tmp\/|\/var\/tmp\/|\$\{?\w*(?:TMP|tmp))/.test(path))) return 3
    }
    if (/^kill(?: -\w+)* ["']?[$%]/.test(x)) return 3
    if (/^(?:rm|kill|pkill|sudo|git(?: -C \S+)? (?:push|reset|clean)|gh pr (?:merge|comment|create|close)|gh issue (?:create|close|comment))(?=\s|$)/.test(x)) return 0
    if (/^(?:cp|mv|tee|git(?: -C \S+)? (?:commit|merge|rebase|cherry-pick|worktree)|sed -i|python3?|node|bash|sh|bunx?|npm|npx|pnpm|yarn|make|cargo|go|pytest|docker|\.\/\S+)(?=\s|$)/.test(x)) return 1
    const unquoted = x.replace(/'[^']*'|"[^"]*"/g, 'Q')
    if (/(?<![\d&=>])>+\s*(?![&\s]|\/dev\/null)\S/.test(unquoted)) return 1
    const setup = /^(?:cd|set|export|sleep|true|pwd|echo|printf|mkdir -p|exit|wait)(?:\s|$)|^\w+=\S+$/
    return setup.test(x) && !/\$\(|[|<>]/.test(x) ? 3 : 2
}

function scan(source: string): Step[] | null {
    const steps: Step[] = []
    const stack: string[] = []
    const docs: { delimiter: string; stripTabs: boolean }[] = []
    // Sticky matches advance one cursor, including inside quoted substitutions.
    // Arithmetic is one token, so a shift such as $((1 << 2)) is not a heredoc.
    const token = /\\[\s\S]|'[^']*'|`(?:\\[\s\S]|[^`\\])*`|\$?\(\((?:[^()]|\([^()]*\))*\)\)|\$\(|<<<|<<-?[ \t]*\\?(['"]?)([\w.-]+)\1|;;|&&|\|\||\|&|[^\s;&|()<>"'`\\$]+|[^\S\n]+|[\s\S]/y
    const quoted = /\\[\s\S]|\$\(\((?:[^()]|\([^()]*\))*\)\)|\$\(|[^"\\$]+|[\s\S]/y
    const nesting: string[] = []
    let nestedStart = 0
    let parens = 0
    let start = true
    let previous = ''
    // True where a newline continues the command instead of ending it.
    let continued = true
    let op = ''
    let text = ''
    let hinted = ''
    let inner = ''
    let best = 3

    function finishInner() {
        const command = inner.trim().replace(/^\(+/, '')
        // A loop header only names its list.
        if (command && !/^(?:for|select)\s/.test(command)) best = Math.min(best, rank(command))
        inner = ''
    }
    function flush(next: string) {
        finishInner()
        const flat = text.trim().replace(/\s+/g, ' ')
        if (!flat) {
            text = hinted = ''
            return
        }
        const definition = /^[\w-]+\s*\(\)/.test(flat)
        const block = /^(?:for|while|until|select|if|case|\{|\()/.test(flat)
        steps.push({ op, text: flat, hinted: hinted.trim().replace(/\s+/g, ' '), rank: definition ? 3 : block ? best : rank(flat) })
        text = hinted = ''
        best = 3
        op = next
    }

    while (token.lastIndex < source.length) {
        const inQuotes = nesting.at(-1) === '"'
        const pattern = inQuotes ? quoted : token
        pattern.lastIndex = token.lastIndex
        const match = pattern.exec(source)!
        token.lastIndex = pattern.lastIndex
        let word = match[0]
        if (!inQuotes && /^['`]$/.test(word)) return null
        if (!inQuotes && word.startsWith('#') && (!match.index || /[\s;&|()]/.test(source[match.index - 1]))) {
            const end = source.indexOf('\n', match.index)
            token.lastIndex = end < 0 ? source.length : end
            continue
        }
        if (match[2]) docs.push({ delimiter: match[2], stripTabs: word.startsWith('<<-') })
        if (word === '\n' && docs.length) {
            let hint = ''
            for (const { delimiter, stripTabs } of docs) {
                const body = token.lastIndex
                while (true) {
                    const offset = token.lastIndex
                    const newline = source.indexOf('\n', offset)
                    const end = newline < 0 ? source.length : newline
                    const line = source.slice(offset, end)
                    if ((stripTabs ? line.replace(/^\t+/, '') : line) === delimiter) {
                        hint ||= tellingLine(source.slice(body, offset))
                        token.lastIndex = newline < 0 ? end : end + 1
                        break
                    }
                    if (newline < 0) {
                        hint ||= tellingLine(source.slice(body))
                        token.lastIndex = end
                        break
                    }
                    token.lastIndex = end + 1
                }
            }
            docs.length = 0
            if (nesting.length) continue
            hinted += hint ? ' ' + hint + ' …' : ' …'
            text += ' …'
        }

        // A $(...) starts its own quoting context even within double quotes.
        // Consume the entire region once, never retry from an unmatched opener.
        if (nesting.length || word === '"' || word === '$(') {
            if (!nesting.length) nestedStart = match.index
            if (word === nesting.at(-1)) nesting.pop()
            else if (word === '$(' || word === '(' && !inQuotes) nesting.push(')')
            else if (word === '"') nesting.push('"')
            if (nesting.length) continue
            word = source.slice(nestedStart, token.lastIndex)
        }

        const background = word === '&' && !/[<>]/.test(source[match.index - 1] ?? '') && source[token.lastIndex] !== '>'
        let include = true
        if (word === '\n' && continued) {
            word = ' '
        } else if (background || [';', '\n', '&&', '||', ';;'].includes(word)) {
            start = continued = true
            previous = word
            if (word === '\n') word = ';'
            if (!stack.length && !parens) {
                flush(word)
                continue
            }
            finishInner()
            include = false
            word = word.startsWith(';') ? word + ' ' : ' ' + word + ' '
        } else if (word === '\\\n') {
            word = ''
        } else if (word.trim()) {
            const close = start && closes.get(word)
            continued = false
            if (word === '(') {
                parens++
                start = continued = true
            } else if (word === ')') {
                if (parens) parens--
                else if (stack.at(-1) !== 'esac') return null
                start = stack.length > 0 || previous === '('
            } else if (close) {
                stack.push(close)
                start = continued = ['{', 'if', 'while', 'until'].includes(word)
                if (start) {
                    finishInner()
                    include = false
                }
            } else if (start && word === stack.at(-1)) {
                stack.pop()
                start = false
                finishInner()
                include = false
            } else if (start && ['do', 'then', 'else', 'elif', '!', 'time'].includes(word)) {
                continued = true
                finishInner()
                include = false
            } else {
                start = continued = word === '|' || word === '|&'
            }
            previous = word
        }
        text += word
        hinted += word
        if (include) inner += word
    }
    if (stack.length || parens || docs.length || nesting.length) return null
    flush('')
    return steps
}

function cut(text: string, limit: number): string {
    const chars = Array.from(text)
    if (chars.length <= limit) return text
    const last = text.slice(text.lastIndexOf(' ') + 1)
    if (limit >= 16 && last.length > 8 && last.includes('/')) {
        const head = Math.floor((limit - 3) * 0.55)
        return chars.slice(0, head).join('') + ' … ' + chars.slice(head + 3 - limit).join('')
    }
    return chars.slice(0, limit - 1).join('') + '…'
}

function join(steps: Step[]): string {
    return steps.map(({ op, text }, i) => (i ? connector(op) : '') + text).join('')
}

function connector(op: string): string {
    return op === ';' ? '; ' : ' ' + op + ' '
}

// A one-line row may shrink `head`, while `tail` keeps the last step and the omission count visible.
export type TerminalSummary = { text: string; head: string; tail: string }

function summarize(steps: Step[], suffix: string): TerminalSummary {
    const head = join(steps.slice(0, -1))
    const last = steps[steps.length - 1]
    const tail = (head ? connector(last.op) : '') + last.text + suffix
    return { text: head + tail, head, tail }
}

// Quote argv entries, so that a commit message containing `;` does not read as another command.
export function joinArguments(args: unknown[]): string {
    return args.filter((arg): arg is string => typeof arg === 'string')
        .map(arg => /^[\w./:=@%+,~-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`).join(' ')
}

// Codex joins `bash -lc <script>` into one string, mixing quote styles inside the script word.
export function unwrapShell(source: string): string {
    const command = source.trim()
    const shell = /^(?:\/[\w./-]+\/)?(?:bash|sh|zsh)\s+-l?c\s+/.exec(command)
    if (!shell) return command
    const part = /'([^']*)'|"((?:[^"\\]|\\[\s\S])*)"|\\([\s\S])|([^\s'"\\;&|<>()]+)/y
    part.lastIndex = shell[0].length
    let script = ''
    while (part.lastIndex < command.length) {
        const match = part.exec(command)
        // Arguments or operators after the script word belong to the outer command, so keep the original.
        if (!match) return command
        script += match[1] ?? match[2]?.replace(/\\([$`"\\])/g, '$1') ?? match[3] ?? match[4]
    }
    return script
}

export function formatTerminalCommandTitle(command: string, limit = 144): TerminalSummary {
    const source = command.trim()
    const steps = scan(source)
    if (!steps?.length) {
        const text = Array.from(source.slice(0, 2 * limit)).slice(0, limit).join('').replace(/\n/g, ' ')
        return { text, head: text, tail: '' }
    }
    const real = steps.filter(step => step.rank !== 3)
    if (real.length < 2) for (const step of steps) step.text = step.hinted
    const full = join(steps)
    if (full.length <= 2 * limit && Array.from(full).length <= limit) return summarize(steps, '')

    // Within a rank prefer the first and last steps, then fill in source order.
    const candidates = real.length ? real : steps
    const maxSteps = Math.max(2, Math.floor(limit / 36))
    const selected = new Set<Step>()
    const bookends = [candidates[0], candidates[candidates.length - 1]]
    for (let priority = 0; priority <= 3; priority++) {
        for (const group of [bookends, candidates]) {
            for (const step of group) {
                if (selected.size === maxSteps) break
                if (step.rank === priority) selected.add(step)
            }
        }
    }
    const visible = steps.filter(step => selected.has(step))
    for (const [i, step] of steps.entries()) {
        if (!selected.has(step)) continue
        if (i && !selected.has(steps[i - 1])) step.op = '·'
        step.text = step.text.replace(/^(for \w+ in )([^;]{25,}?)(; do)/,
            (_, prefix, list, suffix) => prefix + Array.from(list.slice(0, 40)).slice(0, 20).join('').trimEnd() + '…' + suffix)
    }
    const hidden = candidates.length - visible.length
    const suffix = hidden ? ' +' + hidden : ''
    // Share the budget equally, redistributing space left over by short steps.
    let left = limit - 4 * (visible.length - 1) - suffix.length
    const shortest = [...visible].sort((a, b) => a.text.length - b.text.length)
    shortest.forEach((step, i) => {
        const size = Math.min(Math.floor(left / (visible.length - i)), step.text.length)
        left -= size
        step.text = cut(step.text, size)
    })
    return summarize(visible, suffix)
}
