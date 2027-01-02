package app.hapi.companion.feature.chat

// Display only. Never use a summary for execution, inspection or approval.
internal enum class TerminalWidth(val title: Int, val subtitle: Int) {
    Wide(144, 72), Phone(72, 34), Row(46, 28)
}

internal data class TerminalLine(val head: String, val tail: String) {
    val text get() = head + tail
}

private val safeArgument = Regex("""[a-zA-Z0-9_./:=@%+,~-]+""")
internal fun quoteArgument(arg: String) = if (safeArgument.matches(arg)) arg else "'" + arg.replace("'", "'\\''") + "'"

private val shell = Regex("""^(?:/[\w./-]+/)?(?:bash|sh|zsh)\s+-l?c\s+""")
private val part = Regex("""'([^']*)'|"((?:[^"\\]|\\[\s\S])*+)"|\\([\s\S])|([^\s'"\\;&|<>()]+)""")
private val escape = Regex("""\\([$`"\\])""")

internal fun unwrapShell(raw: String): String {
    val command = raw.trim()
    var pos = shell.find(command)?.range?.last?.plus(1) ?: return command
    return buildString {
        while (pos < command.length) {
            val match = part.matchAt(command, pos) ?: return command
            val g = match.groups
            append(g[1]?.value ?: g[2]?.value?.replace(escape, "$1") ?: g[3]?.value ?: g[4]!!.value)
            pos = match.range.last + 1
        }
    }
}

private val wrapper = Regex("""(?:\w+=\S*|timeout(?: -[ks] \S+| -(?![ks] )\S+)*+ [^-\s]\S*|env|time|nohup)\s+(?=\S)""")
private val redirect = Regex("""\d?>\S+""")
private val tmp = Regex("""^["']?(?:/tmp/|/var/tmp/|\$\{?\w*(?:TMP|tmp))""")
private val cleanup = Regex("""^kill(?: -\w+)*+ ["']?[$%]""")
private val remote = Regex("""^(?:rm|kill|pkill|sudo|git(?: -C \S+)? (?:push|reset|clean)|gh pr (?:merge|comment|create|close)|gh issue (?:create|close|comment))(?=\s|$)""")
private val build = Regex("""^(?:cp|mv|tee|git(?: -C \S+)? (?:commit|merge|rebase|cherry-pick|worktree)|sed -i|python3?|node|bash|sh|bunx?|npm|npx|pnpm|yarn|make|cargo|go|pytest|docker|\./\S+)(?=\s|$)""")
private val literals = Regex("""'[^']*'|"[^"]*""" + "\"")
private val write = Regex("""(?<![\d&=>])>+\s*(?![&\s]|/dev/null)\S""")
private val setup = Regex("""^(?:cd|set|export|sleep|true|pwd|echo|printf|mkdir -p|exit|wait)(?:\s|$)|^\w+=\S+$""")
private val effect = Regex("""\$\(|[|<>]""")
private val spaces = Regex("""\s+""")

private fun rank(command: String): Int {
    var pos = 0
    while (true) {
        val match = wrapper.matchAt(command, pos) ?: break
        pos = match.range.last + 1
    }
    val x = command.substring(pos)
    if (x.startsWith("rm ")) {
        val paths = x.replace(redirect, "").trim().split(spaces).drop(1).filterNot { it.startsWith('-') }
        if (paths.all { ".." !in it && tmp.containsMatchIn(it) }) return 3
    }
    if (cleanup.containsMatchIn(x)) return 3
    if (remote.containsMatchIn(x)) return 0
    if (build.containsMatchIn(x) || write.containsMatchIn(x.replace(literals, "Q"))) return 1
    return if (setup.containsMatchIn(x) && !effect.containsMatchIn(x)) 3 else 2
}

private val closes = mapOf("for" to "done", "while" to "done", "until" to "done", "select" to "done",
    "if" to "fi", "case" to "esac", "{" to "}")
private val token = Regex("""\\[\s\S]|'[^']*'|`(?:\\[\s\S]|[^`\\])*+`|\$?\(\((?:[^()]|\([^()]*\))*+\)\)|\$\(|<<<|<<-?[ \t]*\\?(['"]?)([\w.-]+)\1|;;|&&|\|\||\|&|[^\s;&|()<>"'`\\$]+|[^\S\n]+|[\s\S]""")
private val quoted = Regex("""\\[\s\S]|\$\(\((?:[^()]|\([^()]*\))*+\)\)|\$\(|[^"\\$]+|[\s\S]""")
private val definition = Regex("""^[\w-]+\s*\(\)""")
private val loopHeader = Regex("""^(?:for|select)\s""")
private val block = Regex("""^(?:for|while|until|select|if|case|\{|\()""")
private val boilerplate = Regex("""^(?:import|from|#|//|const .*require|set -)""")
private data class Step(val index: Int, val op: String, val text: String, val hint: String, val rank: Int)

private fun tellingLine(body: String): String {
    val lines = body.splitToSequence('\n').map { it.trim() }.filter { it.isNotEmpty() }
    val first = lines.firstOrNull() ?: return ""
    if (first.startsWith('#') && !first.startsWith("#!")) return first
    return lines.firstOrNull { !boilerplate.containsMatchIn(it) }.orEmpty()
}

// Advance a single cursor, even across nested substitutions and heredocs.
private fun scan(source: String, emit: (Step) -> Unit): Boolean {
    var index = 0
    val stack = ArrayDeque<String>()
    val nesting = ArrayDeque<String>()
    val docs = mutableListOf<Pair<String, Boolean>>()
    var nestedStart = 0
    var parens = 0
    var start = true
    var continued = true
    var previous = ""
    var op = ""
    val text = StringBuilder()
    val hinted = StringBuilder()
    val inner = StringBuilder()
    var best = 3

    fun finishInner() {
        val command = inner.toString().trim().trimStart('(')
        if (command.isNotEmpty() && !loopHeader.containsMatchIn(command)) best = minOf(best, rank(command))
        inner.clear()
    }
    fun flush(next: String) {
        val flat = text.toString().trim().replace(spaces, " ")
        if (block.containsMatchIn(flat)) finishInner() else inner.clear()
        if (flat.isNotEmpty()) {
            val priority = when {
                definition.containsMatchIn(flat) -> 3
                block.containsMatchIn(flat) -> best
                else -> rank(flat)
            }
            emit(Step(index++, op, flat, hinted.toString().trim().replace(spaces, " "), priority))
            op = next
            best = 3
        }
        text.clear()
        hinted.clear()
    }

    var pos = 0
    while (pos < source.length) {
        val inQuotes = nesting.lastOrNull() == "\""
        val match = (if (inQuotes) quoted else token).matchAt(source, pos) ?: return false
        val before = source.getOrNull(pos - 1)
        pos = match.range.last + 1
        var word = match.value
        if (!inQuotes && (word == "'" || word == "`")) return false
        if (!inQuotes && word.startsWith('#') && (before == null || before.isWhitespace() || before in ";&|()")) {
            pos = source.indexOf('\n', pos).let { if (it < 0) source.length else it }
            continue
        }
        if (!inQuotes) match.groups[2]?.let { docs.add(it.value to word.startsWith("<<-")) }
        if (word == "\n" && docs.isNotEmpty()) {
            var hint = ""
            for ((delimiter, stripTabs) in docs) {
                val body = pos
                while (true) {
                    val offset = pos
                    val newline = source.indexOf('\n', pos)
                    val end = if (newline < 0) source.length else newline
                    val line = source.substring(offset, end)
                    pos = if (newline < 0) end else end + 1
                    val done = (if (stripTabs) line.trimStart('\t') else line) == delimiter
                    if (done || newline < 0) {
                        if (hint.isEmpty()) hint = tellingLine(source.substring(body, if (done) offset else end))
                        break
                    }
                }
            }
            docs.clear()
            if (nesting.isNotEmpty()) continue
            hinted.append(if (hint.isEmpty()) " …" else " $hint …")
            text.append(" …")
        }
        if (nesting.isNotEmpty() || word == "\"" || word == "$(") {
            if (nesting.isEmpty()) nestedStart = match.range.first
            when {
                word == nesting.lastOrNull() -> nesting.removeLast()
                word == "$(" || word == "(" && !inQuotes -> nesting.addLast(")")
                word == "\"" -> nesting.addLast("\"")
            }
            if (nesting.isNotEmpty()) continue
            word = source.substring(nestedStart, pos)
        }
        val background = word == "&" && before != '<' && before != '>' && source.getOrNull(pos) != '>'
        var include = true
        when {
            word == "\n" && continued -> word = " "
            background || word in listOf(";", "\n", "&&", "||", ";;") -> {
                start = true
                continued = true
                previous = word
                if (word == "\n") word = ";"
                if (stack.isEmpty() && parens == 0) {
                    flush(word)
                    continue
                }
                finishInner()
                include = false
                word = if (word.startsWith(';')) "$word " else " $word "
            }
            word == "\\\n" -> word = ""
            word.isNotBlank() -> {
                val close = if (start) closes[word] else null
                continued = false
                when {
                    word == "(" -> { parens++; start = true; continued = true }
                    word == ")" -> {
                        if (parens > 0) parens-- else if (stack.lastOrNull() != "esac") return false
                        start = stack.isNotEmpty() || previous == "("
                    }
                    close != null -> {
                        stack.addLast(close)
                        start = word in listOf("{", "if", "while", "until")
                        continued = start
                        if (start) { finishInner(); include = false }
                    }
                    start && word == stack.lastOrNull() -> {
                        stack.removeLast()
                        start = false
                        finishInner()
                        include = false
                    }
                    start && word in listOf("do", "then", "else", "elif", "!", "time") -> {
                        continued = true
                        finishInner()
                        include = false
                    }
                    else -> { start = word == "|" || word == "|&"; continued = start }
                }
                previous = word
            }
        }
        text.append(word)
        hinted.append(word)
        if (include) inner.append(word)
    }
    if (stack.isNotEmpty() || parens != 0 || docs.isNotEmpty() || nesting.isNotEmpty()) return false
    flush("")
    return true
}

private fun cut(text: String, limit: Int): String {
    if (limit <= 0) return ""
    val count = text.codePointCount(0, text.length)
    if (count <= limit) return text
    val last = text.substringAfterLast(' ')
    if (limit >= 16 && last.length > 8 && '/' in last) {
        val head = ((limit - 3) * 0.55).toInt()
        return text.take(text.offsetByCodePoints(0, head)) + " … " +
            text.substring(text.offsetByCodePoints(text.length, head + 3 - limit))
    }
    return text.take(text.offsetByCodePoints(0, limit - 1)) + "…"
}

private val loop = Regex("""^(for \w+ in )([^;]{25,}?)(; do)""")

internal fun terminalLine(command: String, limit: Int): TerminalLine {
    val source = command.trim()
    // Beyond a possible full fit, only the first max steps per rank and
    // the last candidate can win. Count the rest without retaining them.
    val max = maxOf(2, limit / 36)
    val steps = mutableListOf<Step>()
    val counts = IntArray(4)
    var last: Step? = null
    val valid = scan(source) { step ->
        counts[step.rank]++
        if (step.index < limit || counts[step.rank] <= max) steps.add(step)
        if (step.rank != 3 || last?.rank == 3 || last == null) last = step
    }
    if (!valid || steps.isEmpty()) {
        val size = minOf(limit, source.codePointCount(0, source.length))
        return TerminalLine(source.take(source.offsetByCodePoints(0, size)).replace('\n', ' '), "")
    }
    last?.let { tail ->
        if (steps.none { it.index == tail.index }) {
            steps.add(tail)
            steps.sortBy { it.index }
        }
    }
    val real = steps.indices.filter { steps[it].rank != 3 }
    fun label(i: Int) = if (real.size < 2) steps[i].hint else steps[i].text
    val candidates = real.ifEmpty { steps.indices.toList() }
    val selected = mutableSetOf<Int>()
    val full = steps.indices.sumOf { label(it).length + if (it == 0) 0 else if (steps[it].op == ";") 2 else steps[it].op.length + 2 }
    val fits = full <= limit || full <= limit * 2 && full - steps.indices.sumOf {
        label(it).length - label(it).codePointCount(0, label(it).length)
    } <= limit
    if (fits) selected.addAll(steps.indices) else {
        for (priority in 0..3) {
            for (i in listOf(candidates.first(), candidates.last()) + candidates) {
                if (selected.size == max) break
                if (steps[i].rank == priority) selected.add(i)
            }
        }
    }
    val visible = selected.sorted()
    val hidden = counts.sum() - (if (real.isEmpty()) 0 else counts[3]) - visible.size
    val suffix = if (hidden > 0) " +$hidden" else ""
    val labels = visible.associateWith { i ->
        if (fits) label(i) else loop.replace(label(i)) { m ->
            val list = m.groupValues[2]
            val end = list.offsetByCodePoints(0, minOf(20, list.codePointCount(0, list.length)))
            m.groupValues[1] + list.take(end).trimEnd() + "…" + m.groupValues[3]
        }
    }.toMutableMap()
    var left = limit - 4 * (visible.size - 1) - suffix.length
    if (!fits) visible.sortedBy { labels.getValue(it).length }.forEachIndexed { index, i ->
        val text = labels.getValue(i)
        val size = minOf(left / (visible.size - index), text.length)
        left -= size
        labels[i] = cut(text, size)
    }
    fun segment(i: Int): String {
        val op = if (i - 1 in selected && steps[i - 1].index + 1 == steps[i].index) steps[i].op else "·"
        val connector = if (i == visible.first()) "" else if (op == ";") "; " else " $op "
        return connector + labels.getValue(i)
    }
    return TerminalLine(visible.dropLast(1).joinToString("") { segment(it) }, segment(visible.last()) + suffix)
}
