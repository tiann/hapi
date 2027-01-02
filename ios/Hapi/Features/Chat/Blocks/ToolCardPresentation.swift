import Foundation
import HapiProtocol

/// Collapsed tool-card header: SF Symbol + title + optional subtitle. Port of
/// the presentation registry in `web/src/components/ToolCard/knownTools.tsx`
/// (read-only subset), matching the Android port's `ToolCardPresentation`
/// line for line so the three clients label tools identically. Kept in the
/// app layer — `HapiProtocol.ToolPresentation` stays the thin
/// fixture-adjacent helper it is.
struct ToolCardPresentation: Equatable {
    /// SF Symbol name.
    var icon: String
    var title: String
    var subtitle: String?
    var directory: String?
    var line: TerminalLine?
    var commandTitle = false
}

private enum ToolIcon {
    static let terminal = "terminal"
    static let read = "eye"
    static let search = "magnifyingglass"
    static let edit = "pencil"
    static let web = "globe"
    static let agent = "paperplane"
    static let question = "questionmark.circle"
    static let plan = "list.clipboard"
    static let idea = "lightbulb"
    static let puzzle = "puzzlepiece.extension"
    static let message = "bubble.left"
    static let team = "person.2"
    static let warning = "exclamationmark.triangle"
    static let wrench = "wrench.and.screwdriver"
}

// MARK: - Path display

/// Strip the session root so paths read workspace-relative
/// (web `resolveDisplayPath`).
func chatDisplayPath(_ path: String, basePath: String?) -> String {
    guard let basePath, !basePath.isEmpty else { return path }
    let root = trimTrailingSlashes(basePath)
    if path == root { return "." }
    if path.hasPrefix(root + "/") {
        return String(path.dropFirst(root.count + 1))
    }
    return path
}

private func trimTrailingSlashes(_ path: String) -> String {
    var value = path
    while value.hasSuffix("/") {
        value = String(value.dropLast())
    }
    return value
}

private func chatBasename(_ path: String) -> String {
    let trimmed = trimTrailingSlashes(path)
    return trimmed.split(separator: "/").last.map(String.init) ?? trimmed
}

// MARK: - Terminal parsing (web `formatTerminalCommandTitle`)

private func field(_ input: JSONValue?, _ keys: String...) -> String? {
    keys.compactMap { input?[chatKey: $0]?.chatString }.first { !$0.isEmpty }
}

func chatTerminalCommand(_ input: JSONValue?) -> String? {
    if let command = field(input, "command", "cmd") { return command }
    guard let array = input?[chatKey: "command"]?.chatArray else { return nil }
    let parts = array.compactMap { $0.chatString }.map(quoteArgument)
    return parts.isEmpty ? nil : parts.joined(separator: " ")
}

func codexAction(_ input: JSONValue?) -> JSONValue? {
    let actions = input?[chatKey: "command_actions"]?.chatArray ?? input?[chatKey: "commandActions"]?.chatArray
    guard actions?.count == 1, let action = actions?.first,
          field(action, "command") != nil || field(input, "command") != nil else { return nil }
    if field(action, "type") == "read", field(action, "name") == nil || field(action, "path") == nil { return nil }
    return action
}

// Only the input affects a terminal label, not streamed output or tool state.
struct TerminalSummaryKey: Hashable {
    let name: String
    let input: JSONValue?
    let description: String?
    let basePath: String?
    let width: TerminalWidth

    init(_ tool: ChatToolCall, basePath: String?, width: TerminalWidth) {
        name = tool.name
        input = tool.input
        description = tool.description
        self.basePath = basePath
        self.width = width
    }

    var isLarge: Bool {
        let limit = 4096
        if let command = field(input, "command", "cmd"), command.utf16.count > limit { return true }
        if let script = field(codexAction(input), "command"), script.utf16.count > limit { return true }
        guard let args = input?[chatKey: "command"]?.chatArray else { return false }
        return args.count > 128 || args.reduce(0) { $0 + ($1.chatString?.utf16.count ?? 0) } > limit
    }

    func preview(_ tool: ChatToolCall) -> ToolCardPresentation {
        var bounded = tool
        bounded.input = input?.terminalPreview
        bounded.description = description.map { String($0.prefix(240)) }
        return toolSummaryPresentation(bounded, basePath: basePath, width: width)
    }

    private final class Key: NSObject {
        let value: TerminalSummaryKey
        init(_ value: TerminalSummaryKey) { self.value = value }
        override var hash: Int { value.hashValue }
        override func isEqual(_ object: Any?) -> Bool { (object as? Key)?.value == value }
    }

    private final class Entry {
        let card: ToolCardPresentation
        init(_ card: ToolCardPresentation) { self.card = card }
    }

    private static let cache: NSCache<Key, Entry> = {
        let cache = NSCache<Key, Entry>()
        cache.countLimit = 64
        cache.totalCostLimit = 1_048_576
        return cache
    }()

    var cached: ToolCardPresentation? { Self.cache.object(forKey: Key(self))?.card }

    func store(_ card: ToolCardPresentation) {
        let cost = (input?.terminalCost ?? 0) + (description?.utf8.count ?? 0) + (basePath?.utf8.count ?? 0)
        Self.cache.setObject(Entry(card), forKey: Key(self), cost: cost)
    }
}

private extension JSONValue {
    var terminalCost: Int {
        switch self {
        case .string(let text): return text.utf8.count
        case .array(let items): return items.reduce(0) { $0 + 16 + $1.terminalCost }
        case .object(let fields): return fields.reduce(0) { $0 + 32 + $1.key.utf8.count + $1.value.terminalCost }
        default: return 16
        }
    }

    var terminalPreview: JSONValue {
        switch self {
        case .string(let text): return .string(String(text.prefix(240)))
        case .array(let items): return .array(items.prefix(8).map(\.terminalPreview))
        case .object(let fields): return .object(fields.mapValues(\.terminalPreview))
        default: return self
        }
    }
}

private let cd = #/cd[ \t]+(?:'([^']+)'|"([^"$`\\]+)"|([\w./~][\w./~-]*))[ \t]*(?:&&|;|\n)\s*(?=\S)/#

private func terminalPresentation(_ tool: ChatToolCall, basePath: String?, width: TerminalWidth) -> ToolCardPresentation {
    let input = tool.input
    let key = TerminalSummaryKey(tool, basePath: basePath, width: width)
    if let card = key.cached { return card }
    let raw = chatTerminalCommand(input) ?? ""
    let action = toolPresentationName(tool.name) == "CodexBash" ? codexAction(input) : nil
    let type = field(action, "type")
    let read = type == "read" ? field(action, "name") : nil
    let title = [field(input, "description"), tool.description]
        .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
        .first {
            !$0.isEmpty && $0.lowercased() != tool.name.lowercased() &&
                !["bash", "shell", "terminal"].contains($0.lowercased()) &&
                $0 != raw.trimmingCharacters(in: .whitespacesAndNewlines)
        } ?? read
    let script = type == "unknown" ? field(action, "command") : nil
    var command = unwrapShell(script ?? raw)
    var directory = field(input, "workdir", "working_directory", "cwd")
    if let match = command.prefixMatch(of: cd), let target = match.1 ?? match.2 ?? match.3 {
        if let root = directory, root != basePath, !target.hasPrefix("/"), !target.hasPrefix("~") {
            directory = "\(root)/\(target)"
        } else {
            directory = String(target)
        }
        command = String(command[match.range.upperBound...])
    }
    let line = terminalLine(command, limit: title == nil ? width.title : width.subtitle)
    let card = ToolCardPresentation(
        icon: read == nil ? ToolIcon.terminal : ToolIcon.read,
        title: title ?? (line.text.isEmpty ? String(localized: "Terminal") : line.text),
        subtitle: title != nil && !line.text.isEmpty && line.text != title ? line.text : nil,
        directory: directory == basePath ? nil : directory, line: line,
        commandTitle: title == nil && !line.text.isEmpty
    )
    key.store(card)
    return card
}

// MARK: - Questions

private func questionTitle(_ input: JSONValue?) -> String {
    let questions = input?[chatKey: "questions"]?.chatArray ?? []
    if questions.count > 1 {
        return String(format: String(localized: "%lld Questions"), Int64(questions.count))
    }
    let header = questions.first?[chatKey: "header"]?.chatString?
        .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    return header.isEmpty ? String(localized: "Question") : header
}

private func questionSubtitle(_ input: JSONValue?) -> String? {
    let questions = input?[chatKey: "questions"]?.chatArray ?? []
    let question = questions.first?[chatKey: "question"]?.chatString?
        .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    if questions.count > 1, !question.isEmpty {
        return String(
            format: String(localized: "%@ (+%lld more)"),
            chatTruncate(question, 100),
            Int64(questions.count - 1)
        )
    }
    return question.isEmpty ? nil : chatTruncate(question, 120)
}

// MARK: - MCP names

private func snakeToTitle(_ value: String) -> String {
    value.split(separator: "_")
        .filter { !$0.isEmpty }
        .map { $0.lowercased().prefix(1).uppercased() + $0.lowercased().dropFirst() }
        .joined(separator: " ")
}

private func mcpTitle(_ toolName: String) -> String {
    let withoutPrefix = toolName.hasPrefix("mcp__")
        ? String(toolName.dropFirst("mcp__".count))
        : toolName
    let parts = withoutPrefix.components(separatedBy: "__")
    if parts.count >= 2 {
        let rest = parts.dropFirst().joined(separator: "_")
        return "MCP: \(snakeToTitle(parts[0])) \(snakeToTitle(rest))"
    }
    return "MCP: \(snakeToTitle(withoutPrefix))"
}

// MARK: - Entry point

func toolCardPresentation(_ tool: ChatToolCall, basePath: String?, width: TerminalWidth = .wide) -> ToolCardPresentation {
    let input = tool.input
    let name = toolPresentationName(tool.name)
    let description = tool.description

    if name.hasPrefix("mcp__") {
        return ToolCardPresentation(icon: ToolIcon.puzzle, title: mcpTitle(name), subtitle: nil)
    }
    if isAskUserQuestionToolName(name) || isRequestUserInputToolName(name) {
        return ToolCardPresentation(
            icon: ToolIcon.question,
            title: questionTitle(input),
            subtitle: questionSubtitle(input)
        )
    }

    func filePathTitle(_ keys: [String], fallback: String) -> String {
        chatInputString(input, keys).map { chatDisplayPath($0, basePath: basePath) } ?? fallback
    }

    switch name {
    case "Bash", "CodexBash", "shell_command", "run_shell_command":
        return terminalPresentation(tool, basePath: basePath, width: width)

    case "Read":
        return ToolCardPresentation(
            icon: ToolIcon.read,
            title: filePathTitle(["file_path", "path", "file"], fallback: String(localized: "Read file")),
            subtitle: nil
        )

    case "NotebookRead":
        return ToolCardPresentation(
            icon: ToolIcon.read,
            title: filePathTitle(["notebook_path"], fallback: String(localized: "Read notebook")),
            subtitle: nil
        )

    case "Edit":
        return ToolCardPresentation(
            icon: ToolIcon.edit,
            title: filePathTitle(["file_path", "path"], fallback: String(localized: "Edit file")),
            subtitle: nil
        )

    case "MultiEdit":
        guard let file = chatInputString(input, ["file_path", "path"]) else {
            return ToolCardPresentation(
                icon: ToolIcon.edit,
                title: String(localized: "Edit file"),
                subtitle: nil
            )
        }
        let count = input?[chatKey: "edits"]?.chatArray?.count ?? 0
        let path = chatDisplayPath(file, basePath: basePath)
        return ToolCardPresentation(
            icon: ToolIcon.edit,
            title: count > 1
                ? String(format: String(localized: "%@ (%lld edits)"), path, Int64(count))
                : path,
            subtitle: nil
        )

    case "Write":
        let content = chatInputString(input, ["content", "text"])
        let subtitle = content.map { text -> String in
            let lines = text.split(separator: "\n", omittingEmptySubsequences: false).count
            return lines > 1
                ? String(format: String(localized: "%lld lines"), Int64(lines))
                : String(format: String(localized: "%lld chars"), Int64(text.count))
        }
        return ToolCardPresentation(
            icon: ToolIcon.edit,
            title: filePathTitle(["file_path", "path"], fallback: String(localized: "Write file")),
            subtitle: subtitle
        )

    case "NotebookEdit":
        return ToolCardPresentation(
            icon: ToolIcon.edit,
            title: filePathTitle(["notebook_path"], fallback: String(localized: "Edit notebook")),
            subtitle: chatInputString(input, ["edit_mode"]).map { "mode: \($0)" }
        )

    case "Glob":
        return ToolCardPresentation(
            icon: ToolIcon.search,
            title: chatInputString(input, ["pattern"]) ?? String(localized: "Search files"),
            subtitle: nil
        )

    case "Grep":
        let pattern = chatInputString(input, ["pattern"])
        return ToolCardPresentation(
            icon: ToolIcon.search,
            title: pattern.map { "grep(pattern: \($0))" } ?? String(localized: "Search content"),
            subtitle: nil
        )

    case "LS":
        return ToolCardPresentation(
            icon: ToolIcon.search,
            title: filePathTitle(["path"], fallback: String(localized: "List files")),
            subtitle: nil
        )

    case "WebFetch":
        guard let url = chatInputString(input, ["url"]) else {
            return ToolCardPresentation(
                icon: ToolIcon.web,
                title: String(localized: "Web fetch"),
                subtitle: nil
            )
        }
        let host = URL(string: url)?.host ?? url
        return ToolCardPresentation(icon: ToolIcon.web, title: host, subtitle: url)

    case "WebSearch":
        let query = chatInputString(input, ["query"])
        return ToolCardPresentation(
            icon: ToolIcon.web,
            title: query ?? String(localized: "Web search"),
            subtitle: query.map { chatTruncate($0, 80) }
        )

    case "CursorTask":
        return ToolCardPresentation(
            icon: ToolIcon.agent,
            title: chatInputString(input, ["title", "description"]) ?? "Task",
            subtitle: chatInputString(input, ["prompt"]).map { chatTruncate($0, 120) }
        )

    case "Task", "Agent":
        let inputName = chatInputString(input, ["name"])
        let teamName = chatInputString(input, ["team_name"])
        let title: String
        if name == "Task", let inputName, teamName != nil {
            title = String(format: String(localized: "Agent: %@"), inputName)
        } else {
            title = chatInputString(input, ["description"])
                ?? (name == "Task" ? "Task" : String(localized: "Launch Agent"))
        }
        let subtitle = chatInputString(input, ["prompt"]).map { chatTruncate($0, 120) }
            ?? chatInputString(input, ["subagent_type"])
        return ToolCardPresentation(icon: ToolIcon.agent, title: title, subtitle: subtitle)

    case "CodexAgent", "spawn_agent", "resume_agent", "wait_agent", "close_agent", "interrupt_agent":
        let title: String
        switch name {
        case "spawn_agent": title = String(localized: "Spawn agent")
        case "resume_agent": title = String(localized: "Resume agent")
        case "wait_agent": title = String(localized: "Wait for agent")
        case "close_agent": title = String(localized: "Close agent")
        case "interrupt_agent": title = String(localized: "Interrupt agent")
        default: title = String(localized: "Agent")
        }
        let prompt = chatInputString(input, ["prompt", "summary"])
        return ToolCardPresentation(
            icon: ToolIcon.agent,
            title: title,
            subtitle: prompt.map { chatTruncate($0, 120) }
        )

    case "SendMessage", "send_input", "send_message", "followup_task":
        let recipient = chatInputString(input, ["recipient"])
        let messageType = chatInputString(input, ["type"])
        let title: String
        if messageType == "broadcast" {
            title = String(localized: "Broadcast")
        } else if messageType == "shutdown_request" {
            title = String(format: String(localized: "Shutdown: %@"), recipient ?? "agent")
        } else if messageType == "shutdown_response" {
            title = String(localized: "Shutdown Response")
        } else if let recipient {
            title = String(format: String(localized: "Message: %@"), recipient)
        } else {
            title = String(localized: "Message agent")
        }
        let summary = chatInputString(input, ["summary"])
        return ToolCardPresentation(
            icon: ToolIcon.message,
            title: title,
            subtitle: summary.map { chatTruncate($0, 120) }
        )

    case "list_agents":
        return ToolCardPresentation(icon: ToolIcon.team, title: String(localized: "List agents"), subtitle: nil)

    case "TeamCreate":
        let teamName = chatInputString(input, ["team_name"])
        return ToolCardPresentation(
            icon: ToolIcon.team,
            title: teamName.map { String(format: String(localized: "Team: %@"), $0) }
                ?? String(localized: "Create Team"),
            subtitle: chatInputString(input, ["description"])
        )

    case "TeamDelete":
        return ToolCardPresentation(icon: ToolIcon.team, title: String(localized: "Delete Team"), subtitle: nil)

    case "TodoWrite":
        return ToolCardPresentation(icon: ToolIcon.idea, title: String(localized: "Todo list"), subtitle: nil)

    case "update_plan":
        return ToolCardPresentation(icon: ToolIcon.plan, title: String(localized: "Plan"), subtitle: nil)

    case "ExitPlanMode", "exit_plan_mode":
        return ToolCardPresentation(icon: ToolIcon.plan, title: String(localized: "Plan proposal"), subtitle: nil)

    case "CursorCreatePlan":
        return ToolCardPresentation(
            icon: ToolIcon.plan,
            title: String(localized: "Plan proposal"),
            subtitle: chatInputString(input, ["name"])
        )

    case "Skill":
        let skill = chatInputString(input, ["skill"])
        return ToolCardPresentation(
            icon: ToolIcon.puzzle,
            title: skill.map { "Skill: \($0)" } ?? "Skill",
            subtitle: nil
        )

    case "CodexReasoning":
        return ToolCardPresentation(
            icon: ToolIcon.idea,
            title: chatInputString(input, ["title"]) ?? String(localized: "Reasoning"),
            subtitle: nil
        )

    case "CodexPermission":
        let permissionTool = chatInputString(input, ["tool"])
        return ToolCardPresentation(
            icon: ToolIcon.question,
            title: permissionTool.map { String(format: String(localized: "Permission: %@"), $0) }
                ?? String(localized: "Permission request"),
            subtitle: chatInputString(input, ["message", "command"])
        )

    case "CodexPatch":
        let files = codexPatchFiles(input).map(\.path)
        let subtitle = files.first.map { first -> String in
            let display = chatBasename(chatDisplayPath(first, basePath: basePath))
            return files.count > 1 ? "\(display) (+\(files.count - 1))" : display
        }
        return ToolCardPresentation(icon: ToolIcon.edit, title: String(localized: "Apply changes"), subtitle: subtitle)

    case "CodexDiff":
        let unified = chatInputString(input, ["unified_diff"])
        let subtitle = unified?
            .split(separator: "\n", omittingEmptySubsequences: false)
            .first(where: { $0.hasPrefix("+++ ") })
            .map { line -> String in
                var value = String(line.dropFirst("+++ ".count))
                if value.hasPrefix("b/") { value = String(value.dropFirst(2)) }
                return chatBasename(value)
            }
        return ToolCardPresentation(icon: ToolIcon.edit, title: "Diff", subtitle: subtitle)

    case "AgyTaskLog":
        let task = chatInputString(input, ["task"])
        return ToolCardPresentation(
            icon: ToolIcon.message,
            title: task.map { String(format: String(localized: "%@ log"), $0) }
                ?? String(localized: "Inspecting task log"),
            subtitle: nil
        )

    case "AgyAsyncTask":
        return ToolCardPresentation(
            icon: ToolIcon.plan,
            title: description ?? String(localized: "Background task"),
            subtitle: nil
        )

    case "AgyError":
        return ToolCardPresentation(
            icon: ToolIcon.warning,
            title: description ?? String(localized: "Error"),
            subtitle: nil
        )

    default:
        break
    }

    if chatTerminalCommand(input) != nil {
        return terminalPresentation(tool, basePath: basePath, width: width)
    }

    // Generic fallback (web `getToolPresentation` tail): promote a semantic
    // label when an ACP agent's title is the verbatim argument.
    let filePath = chatInputString(input, ["file_path", "path", "filePath", "file"])
    let pattern = chatInputString(input, ["pattern"])
    let url = chatInputString(input, ["url"])
    let query = chatInputString(input, ["query"])
    let nameInput = chatInputString(input, ["name"])
    let subtitle = filePath ?? pattern ?? url ?? query ?? nameInput

    var title = description ?? name
    if let subtitle, subtitle == title {
        if filePath != nil {
            title = String(localized: "Read file")
        } else if pattern != nil {
            title = String(localized: "Search")
        } else if url != nil {
            title = String(localized: "Open URL")
        } else if query != nil {
            title = String(localized: "Query")
        }
    }
    return ToolCardPresentation(
        icon: ToolIcon.wrench,
        title: title,
        subtitle: subtitle.flatMap { $0 == title ? nil : chatTruncate($0, 80) }
    )
}
