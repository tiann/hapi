import Foundation

// Display only. Never reconstruct inspection or approval inputs from a summary.
enum TerminalWidth: String, CaseIterable {
    case wide, phone, row

    var title: Int { switch self { case .wide: 144; case .phone: 72; case .row: 46 } }
    var subtitle: Int { switch self { case .wide: 72; case .phone: 34; case .row: 28 } }
}

struct TerminalLine: Equatable {
    let head: String
    let tail: String
    var text: String { head + tail }
}

private enum Pattern {
    static let output = try! NSRegularExpression(pattern: #"(?<![\d&=>])>+\s*(?![&\s]|/dev/null)\S"#)
    static let argument = #/[a-zA-Z0-9_./:=@%+,~-]+/#
    static let spaces = #/\s+/#
    static let shell = #/(?:/[\w./-]+/)?(?:bash|sh|zsh)\s+-l?c\s+/#
    static let part = #/'([^']*)'|"((?:[^"\\]|\\[\s\S])*)"|\\([\s\S])|([^\s'"\\;&|<>()]+)/#
    static let escaped = #/\\([$`"\\])/#
    static let wrapper = #/(?:\w+=\S*|timeout(?: -[ks] \S+| -(?![ks] )\S+)* [^-\s]\S*|env|time|nohup)\s+(?=\S)/#
    static let redirect = #/\d?>\S+/#
    static let temporary = #/["']?(?:/tmp/|/var/tmp/|\$\{?\w*(?:TMP|tmp))/#
    static let kill = #/kill(?: -\w+)* ["']?[$%]/#
    static let critical = #/(?:rm|kill|pkill|sudo|git(?: -C \S+)? (?:push|reset|clean)|gh pr (?:merge|comment|create|close)|gh issue (?:create|close|comment))(?=\s|$)/#
    static let mutation = #/(?:cp|mv|tee|git(?: -C \S+)? (?:commit|merge|rebase|cherry-pick|worktree)|sed -i|python3?|node|bash|sh|bunx?|npm|npx|pnpm|yarn|make|cargo|go|pytest|docker|\./\S+)(?=\s|$)/#
    static let strings = #/'[^']*'|"[^"]*"/#
    static let setup = #/(?:cd|set|export|sleep|true|pwd|echo|printf|mkdir -p|exit|wait)(?:\s|$)|\w+=\S+$/#
    static let expansion = #/\$\(|[|<>]/#
    static let preamble = #/(?:import|from|#|//|const .*require|set -)/#
    static let token = #/\\[\s\S]|'[^']*'|`(?:\\[\s\S]|[^`\\])*`|\$?\(\((?:[^()]|\([^()]*\))*\)\)|\$\(|<<<|<<-?[ \t]*\\?(['"]?)([\w.-]+)\1|;;|&&|\|\||\|&|[^\s;&|()<>"'`\\$]+|[^\S\n]+|[\s\S]/#
    static let quoted = #/\\[\s\S]|\$\(\((?:[^()]|\([^()]*\))*\)\)|\$\(|[^"\\$]+|[\s\S]/#
    static let loop = #/(?:for|select)\s/#
    static let definition = #/[\w-]+\s*\(\)/#
    static let block = #/(?:for|while|until|select|if|case|\{|\()/#
    static let loopList = #/^(for \w+ in )([^;]{25,}?)(; do)/#
    static let trailingSpaces = #/\s+$/#
}

func quoteArgument(_ arg: String) -> String {
    if arg.wholeMatch(of: Pattern.argument) != nil { return arg }
    return "'" + arg.replacingOccurrences(of: "'", with: "'\\''") + "'"
}

private extension String {
    var trimmed: String { trimmingCharacters(in: .whitespacesAndNewlines) }
    var flat: String { trimmed.replacing(Pattern.spaces, with: " ") }
}

func unwrapShell(_ raw: String) -> String {
    let command = raw.trimmed
    guard let shell = command.prefixMatch(of: Pattern.shell) else { return command }
    var rest = command[shell.range.upperBound...]
    var script = ""
    while !rest.isEmpty {
        guard let match = rest.prefixMatch(of: Pattern.part) else { return command }
        if let double = match.2 {
            script += double.replacing(Pattern.escaped) { String($0.1) }
        } else if let piece = match.1 ?? match.3 ?? match.4 {
            script += piece
        }
        rest = rest[match.range.upperBound...]
    }
    return script
}

private struct Step {
    let index: Int
    let op: String
    let text: String
    let hinted: String
    let rank: Int
}

private func rank(_ command: String) -> Int {
    var x = command[...]
    while let match = x.prefixMatch(of: Pattern.wrapper) { x = x[match.range.upperBound...] }
    if x.hasPrefix("rm ") {
        let paths = x.replacing(Pattern.redirect, with: "").split(whereSeparator: \.isWhitespace)
            .dropFirst().filter { !$0.hasPrefix("-") }
        if paths.allSatisfy({ !$0.contains("..") && $0.prefixMatch(of: Pattern.temporary) != nil }) {
            return 3
        }
    }
    if x.prefixMatch(of: Pattern.kill) != nil { return 3 }
    if x.prefixMatch(of: Pattern.critical) != nil { return 0 }
    if x.prefixMatch(of: Pattern.mutation) != nil { return 1 }
    let unquoted = String(x.replacing(Pattern.strings, with: "Q"))
    if Pattern.output.firstMatch(in: unquoted, range: NSRange(unquoted.startIndex..., in: unquoted)) != nil { return 1 }
    return x.prefixMatch(of: Pattern.setup) != nil && !x.contains(Pattern.expansion) ? 3 : 2
}

private func tellingLine(_ body: Substring) -> String {
    let lines = body.split(separator: "\n").map { String($0).trimmed }.filter { !$0.isEmpty }
    if let first = lines.first, first.hasPrefix("#"), !first.hasPrefix("#!") { return first }
    return lines.first { $0.prefixMatch(of: Pattern.preamble) == nil } ?? ""
}

// Keep one forward cursor. Quoted substitutions get their own nesting stack,
// so an unmatched opener never makes us rescan the remaining script.
private func scan(_ source: String, emit: (Step) -> Void) -> Bool {
    let closes = ["for": "done", "while": "done", "until": "done", "select": "done",
                  "if": "fi", "case": "esac", "{": "}"]
    var index = 0
    var stack: [String] = []
    var nesting: [String] = []
    var docs: [(Substring, Bool)] = []
    var nestedStart = source.startIndex
    var parens = 0
    var start = true, continued = true
    var previous = "", op = "", text = "", hinted = "", inner = ""
    var best = 3

    func finishInner() {
        let value = inner.trimmed.drop(while: { $0 == "(" })
        if !value.isEmpty, value.prefixMatch(of: Pattern.loop) == nil {
            best = min(best, rank(String(value)))
        }
        inner = ""
    }
    func flush(_ next: String) {
        defer { text = ""; hinted = ""; inner = "" }
        let flat = text.flat
        guard !flat.isEmpty else { return }
        let definition = flat.prefixMatch(of: Pattern.definition) != nil
        let block = flat.prefixMatch(of: Pattern.block) != nil
        if block { finishInner() }
        emit(Step(index: index, op: op, text: flat, hinted: hinted.flat, rank: definition ? 3 : block ? best : rank(flat)))
        index += 1
        best = 3
        op = next
    }

    var rest = source[...]
    while !rest.isEmpty {
        let inQuotes = nesting.last == "\""
        let offset = rest.startIndex
        let before: Character? = offset == source.startIndex ? nil : source[source.index(before: offset)]
        var word: String
        if inQuotes {
            guard let match = rest.prefixMatch(of: Pattern.quoted) else { return false }
            word = String(match.0)
            rest = rest[match.range.upperBound...]
        } else {
            guard let match = rest.prefixMatch(of: Pattern.token) else { return false }
            word = String(match.0)
            rest = rest[match.range.upperBound...]
            if word == "'" || word == "`" { return false }
            if word.hasPrefix("#"), before.map({ $0.isWhitespace || ";&|()".contains($0) }) ?? true {
                rest = rest.drop(while: { $0 != "\n" })
                continue
            }
            if let delimiter = match.2 { docs.append((delimiter, word.hasPrefix("<<-"))) }
        }
        if word == "\n", !docs.isEmpty {
            var hint = ""
            for (delimiter, stripTabs) in docs {
                let body = rest.startIndex
                while true {
                    let line = rest.prefix(while: { $0 != "\n" })
                    let done = (stripTabs ? line.drop(while: { $0 == "\t" }) : line) == delimiter
                    rest = rest[line.endIndex...].dropFirst()
                    if done || line.endIndex == source.endIndex {
                        if hint.isEmpty { hint = tellingLine(source[body..<(done ? line.startIndex : line.endIndex)]) }
                        break
                    }
                }
            }
            docs.removeAll()
            if !nesting.isEmpty { continue }
            hinted += hint.isEmpty ? " …" : " \(hint) …"
            text += " …"
        }
        if !nesting.isEmpty || word == "\"" || word == "$(" {
            if nesting.isEmpty { nestedStart = offset }
            if word == nesting.last { nesting.removeLast() }
            else if word == "$(" || word == "(" && !inQuotes { nesting.append(")") }
            else if word == "\"" { nesting.append("\"") }
            if !nesting.isEmpty { continue }
            word = String(source[nestedStart..<rest.startIndex])
        }

        let background = word == "&" && before != "<" && before != ">" && rest.first != ">"
        var include = true
        if word == "\n" && continued {
            word = " "
        } else if background || [";", "\n", "&&", "||", ";;"].contains(word) {
            start = true
            continued = true
            previous = word
            if word == "\n" { word = ";" }
            if stack.isEmpty && parens == 0 { flush(word); continue }
            finishInner()
            include = false
            word = word.hasPrefix(";") ? word + " " : " " + word + " "
        } else if word == "\\\n" {
            word = ""
        } else if !word.trimmed.isEmpty {
            continued = false
            if word == "(" {
                parens += 1
                start = true
                continued = true
            } else if word == ")" {
                if parens > 0 { parens -= 1 } else if stack.last != "esac" { return false }
                start = !stack.isEmpty || previous == "("
            } else if start, let close = closes[word] {
                stack.append(close)
                start = ["{", "if", "while", "until"].contains(word)
                continued = start
                if start { finishInner(); include = false }
            } else if start && word == stack.last {
                stack.removeLast()
                start = false
                finishInner()
                include = false
            } else if start && ["do", "then", "else", "elif", "!", "time"].contains(word) {
                continued = true
                finishInner()
                include = false
            } else {
                start = word == "|" || word == "|&"
                continued = start
            }
            previous = word
        }
        text += word
        hinted += word
        if include { inner += word }
    }
    guard stack.isEmpty, parens == 0, docs.isEmpty, nesting.isEmpty else { return false }
    flush("")
    return true
}

private func cut(_ text: String, _ limit: Int) -> String {
    guard limit > 0 else { return "" }
    let chars = text.unicodeScalars
    guard chars.count > limit else { return text }
    let last = text.split(separator: " ").last
    if limit >= 16, let last, last.utf16.count > 8, last.contains("/") {
        let head = Int(Double(limit - 3) * 0.55)
        return String(chars.prefix(head)) + " … " + String(chars.suffix(limit - 3 - head))
    }
    return String(chars.prefix(limit - 1)) + "…"
}

func terminalLine(_ command: String, limit: Int) -> TerminalLine {
    let source = command.trimmed
    // Once a full fit is impossible only the first few steps per rank and
    // the final candidate can win. Count omitted steps without retaining them.
    let maximum = max(2, limit / 36)
    var counts = [0, 0, 0, 0]
    var steps: [Step] = []
    var last: Step?
    let valid = scan(source) { step in
        counts[step.rank] += 1
        if step.index < limit || counts[step.rank] <= maximum { steps.append(step) }
        if step.rank != 3 || last == nil || last?.rank == 3 { last = step }
    }
    guard valid, !steps.isEmpty else {
        let text = String(source.unicodeScalars.prefix(limit)).replacingOccurrences(of: "\n", with: " ")
        return TerminalLine(head: text, tail: "")
    }
    if let last, !steps.contains(where: { $0.index == last.index }) {
        steps.append(last)
        steps.sort { $0.index < $1.index }
    }
    let real = steps.indices.filter { steps[$0].rank != 3 }
    let labels = steps.map { real.count < 2 ? $0.hinted : $0.text }
    func render(_ indices: [Int], _ texts: [String], _ suffix: String) -> TerminalLine {
        var head = ""
        for (j, i) in indices.enumerated() {
            let op = j == 0 || steps[indices[j - 1]].index == steps[i].index - 1 ? steps[i].op : "·"
            let connector = j == 0 ? "" : op == ";" ? "; " : " \(op) "
            let segment = connector + texts[j]
            if j == indices.count - 1 { return TerminalLine(head: head, tail: segment + suffix) }
            head += segment
        }
        return TerminalLine(head: head, tail: "")
    }
    let full = render(Array(steps.indices), labels, "")
    if full.text.unicodeScalars.count <= limit { return full }

    let candidates = real.isEmpty ? Array(steps.indices) : real
    var selected = Set<Int>()
    for priority in 0...3 {
        for i in [candidates[0], candidates[candidates.count - 1]] + candidates {
            if selected.count == maximum { break }
            if steps[i].rank == priority { selected.insert(i) }
        }
    }
    let visible = selected.sorted()
    let hidden = counts.reduce(0, +) - (real.isEmpty ? 0 : counts[3]) - visible.count
    let suffix = hidden > 0 ? " +\(hidden)" : ""
    var texts = visible.map { i in
        labels[i].replacing(Pattern.loopList) { match in
            let list = String(match.2.unicodeScalars.prefix(20))
            return String(match.1) + list.replacing(Pattern.trailingSpaces, with: "") + "…" + String(match.3)
        }
    }
    var left = limit - 4 * (visible.count - 1) - suffix.utf16.count
    let shortest = texts.indices.sorted { texts[$0].utf16.count < texts[$1].utf16.count }
    for (j, i) in shortest.enumerated() {
        let size = min(left / (visible.count - j), texts[i].utf16.count)
        left -= size
        texts[i] = cut(texts[i], size)
    }
    return render(visible, texts, suffix)
}
