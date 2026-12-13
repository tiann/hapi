package app.hapi.companion.feature.chat

import android.content.res.Resources
import androidx.compose.ui.graphics.vector.ImageVector
import app.hapi.companion.R
import app.hapi.companion.feature.chat.blocks.codexPatchFiles
import app.hapi.companion.feature.chat.blocks.toolDurationMs
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.feature.chat.blocks.toolPresentationName
import app.hapi.protocol.chat.ChatToolCall
import app.hapi.protocol.chat.ToolState
import app.hapi.protocol.chat.getGoalToolName
import app.hapi.protocol.chat.getInputStringAny
import app.hapi.protocol.chat.isAskUserQuestionToolName
import app.hapi.protocol.chat.parseWorkflowInput
import app.hapi.protocol.chat.isRequestUserInputToolName
import app.hapi.protocol.chat.truncate
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * Collapsed tool-card header: icon glyph + title + optional subtitle. Port of
 * the presentation registry in `web/src/components/ToolCard/knownTools.tsx`
 * (the read-only subset — the web's `minimal` flag maps to "no inline body by
 * default" and is a per-card expansion default here). The icon is the web's
 * own glyph for that kind of tool (`components/ToolCard/icons.tsx`, through
 * `HapiIcons`), tinted at the call site.
 */
data class ToolCardPresentation(
    val icon: ImageVector,
    val title: String,
    val subtitle: String?,
)

/** The web's glyph per kind of tool, as `knownTools.tsx` picks them. */
private object ToolIcons {
    val TERMINAL = HapiIcons.ToolTerminal
    /** A read, and a grep (`Grep` → EyeIcon on the web), and DSH's `cordis_inspect_*` directory reads. */
    val READ = HapiIcons.ToolEye
    val SEARCH = HapiIcons.ToolSearch
    /** An edit, a write, a patch: the web's `FileDiffIcon`. */
    val EDIT = HapiIcons.ToolFileDiff
    val WEB = HapiIcons.ToolGlobe
    val AGENT = HapiIcons.ToolRocket
    val QUESTION = HapiIcons.ToolQuestion
    /** A plan, a proposal, a background job: the web's `ClipboardIcon`. */
    val PLAN = HapiIcons.ToolClipboard
    val IDEA = HapiIcons.ToolBulb
    /** A goal (`create_goal`/`get_goal`/`update_goal`): the web's `BulbIcon`. */
    val BULB = HapiIcons.ToolBulb
    val PUZZLE = HapiIcons.ToolPuzzle
    /** DSH `run_code`: the web's `CodeIcon`. */
    val CODE = HapiIcons.Terminal
    /** DSH `plugin_market`: the web's `PackageIcon`. */
    val PACKAGE = HapiIcons.Files
    /** DSH `skill`: a capability the model picked up (`SparklesIcon`). */
    val SPARKLES = HapiIcons.ToolSparkles
    val MESSAGE = HapiIcons.ToolMessageSquare
    val TEAM = HapiIcons.ToolUsers
    val WARNING = HapiIcons.ToolAlertTriangle
    val WRENCH = HapiIcons.ToolWrench
}

// ---------------------------------------------------------------- helpers --

private fun JsonElement?.asObjectOrNull(): JsonObject? = this as? JsonObject

private fun JsonElement?.asStringOrNull(): String? =
    (this as? JsonPrimitive)?.takeIf { it.isString }?.content

private fun countLines(text: String): Int = text.split('\n').size

/** Web `firstCodeLine`: the program's first non-blank line, trimmed. */
internal fun firstCodeLine(code: String?): String? {
    if (code == null) return null
    for (line in code.split('\n')) {
        val trimmed = line.trim()
        if (trimmed.isNotEmpty()) return trimmed
    }
    return null
}

/** Strip the session root so paths read workspace-relative (web `resolveDisplayPath`). */
internal fun displayPath(path: String, basePath: String?): String {
    val root = basePath?.takeIf { it.isNotEmpty() } ?: return path
    // As on the web: the prefix is matched without regard to case and must end at a separator.
    if (!path.lowercase().startsWith(root.lowercase())) return path
    val remainder = path.substring(root.length)
    if (remainder.isNotEmpty() && !remainder.startsWith('/') && !remainder.startsWith('\\')) return path
    return remainder.trimStart('/', '\\').ifEmpty { "<root>" }
}

private fun basename(path: String): String =
    path.trimEnd('/').substringAfterLast('/')

// ------------------------------------------------------- terminal parsing --

private val COMMANDS_WITH_SUBCOMMAND =
    setOf("git", "bun", "npm", "pnpm", "yarn", "docker", "systemctl", "cargo", "go")
private val COMMAND_ASSIGNMENT_RE = Regex("^[A-Za-z_][A-Za-z0-9_]*=")
private val AMBIGUOUS_SHELL_RE = Regex("[;&|<>$`(){}\n\r]")

/** `formatTerminalCommandTitle` (web): the leading executable(+subcommand) of a simple command. */
internal fun formatTerminalCommandTitle(command: String?): String? {
    if (command.isNullOrEmpty() || AMBIGUOUS_SHELL_RE.containsMatchIn(command)) return null

    val parts = command.trim().split(Regex("\\s+")).filter { it.isNotEmpty() }
    var index = 0
    while (COMMAND_ASSIGNMENT_RE.containsMatchIn(parts.getOrNull(index) ?: "")) index += 1

    if (parts.getOrNull(index) == "env") {
        index += 1
        while (
            parts.getOrNull(index) == "-i" ||
            parts.getOrNull(index) == "--ignore-environment" ||
            COMMAND_ASSIGNMENT_RE.containsMatchIn(parts.getOrNull(index) ?: "")
        ) index += 1
    }
    if (parts.getOrNull(index) == "sudo") {
        index += 1
        while (parts.getOrNull(index) in setOf("-n", "--non-interactive", "-E", "--preserve-env")) index += 1
    }
    if (parts.getOrNull(index)?.startsWith("-") == true) return null

    val executable = parts.getOrNull(index)?.let(::basename) ?: return null
    if (executable.isEmpty()) return null

    val subcommand = parts.getOrNull(index + 1)?.takeUnless { it.startsWith("-") }
    if (subcommand == null || executable !in COMMANDS_WITH_SUBCOMMAND) return executable
    if (executable in setOf("bun", "npm", "pnpm", "yarn") && subcommand == "run") {
        val script = parts.getOrNull(index + 2)
        return if (script != null && !script.startsWith("-")) "$executable run $script" else "$executable run"
    }
    if (executable == "docker" && subcommand == "compose") {
        val action = parts.getOrNull(index + 2)
        return if (action != null && !action.startsWith("-")) "docker compose $action" else "docker compose"
    }
    return "$executable $subcommand"
}

/** The command string, joining Codex-style `command: string[]` arrays. */
internal fun terminalCommand(input: JsonElement?): String? {
    getInputStringAny(input, listOf("command", "cmd"))?.let { return it }
    val array = input.asObjectOrNull()?.get("command") as? JsonArray ?: return null
    val parts = array.mapNotNull { it.asStringOrNull()?.takeIf(String::isNotEmpty) }
    return if (parts.isEmpty()) null else parts.joinToString(" ")
}

private fun terminalTitle(input: JsonElement?, description: String?, res: Resources): String {
    val command = terminalCommand(input)
    if (description != null && description != command) return description
    return formatTerminalCommandTitle(command) ?: description ?: res.getString(R.string.tool_terminal)
}

private fun terminalSubtitle(input: JsonElement?, description: String?, res: Resources): String? {
    val command = terminalCommand(input)
    return if (command == terminalTitle(input, description, res)) null else command
}

// ------------------------------------------------------------- questions --

private fun questionTitle(input: JsonElement?, res: Resources): String {
    val questions = input.asObjectOrNull()?.get("questions") as? JsonArray ?: JsonArray(emptyList())
    if (questions.size > 1) return res.getString(R.string.tool_questions, questions.size)
    val header = questions.firstOrNull().asObjectOrNull()?.get("header").asStringOrNull()?.trim().orEmpty()
    return header.ifEmpty { res.getString(R.string.tool_question) }
}

private fun questionSubtitle(input: JsonElement?, res: Resources): String? {
    val questions = input.asObjectOrNull()?.get("questions") as? JsonArray ?: JsonArray(emptyList())
    val question = questions.firstOrNull().asObjectOrNull()?.get("question").asStringOrNull()?.trim().orEmpty()
    if (questions.size > 1 && question.isNotEmpty()) {
        return res.getString(R.string.tool_questions_more, truncate(question, 100), questions.size - 1)
    }
    return question.takeIf { it.isNotEmpty() }?.let { truncate(it, 120) }
}

// --------------------------------------------------------------- MCP names --

private fun snakeToTitle(value: String): String = value
    .split('_')
    .filter { it.isNotEmpty() }
    .joinToString(" ") { part -> part.lowercase().replaceFirstChar { it.uppercaseChar() } }

private fun mcpTitle(toolName: String): String {
    val withoutPrefix = toolName.removePrefix("mcp__")
    val parts = withoutPrefix.split("__")
    return if (parts.size >= 2) {
        "MCP: ${snakeToTitle(parts[0])} ${snakeToTitle(parts.drop(1).joinToString("_"))}"
    } else {
        "MCP: ${snakeToTitle(withoutPrefix)}"
    }
}

/** `formatChecklistCount(extract…Checklist(input))`: how many items a list of [key] has, or nothing. */
private fun checklistCount(input: JsonElement?, key: String, noun: String): String? {
    val items = (input as? JsonObject)?.get(key) as? JsonArray ?: return null
    val count = items.count { entry ->
        val item = entry as? JsonObject ?: return@count false
        (item["content"] as? JsonPrimitive)?.isString == true || (item["step"] as? JsonPrimitive)?.isString == true
    }
    return if (count == 0) null else "$count $noun" + if (count == 1) "" else "s"
}

// ------------------------------------------------------------ entry point --

@Suppress("CyclomaticComplexMethod", "LongMethod")
fun toolCardPresentation(
    tool: ChatToolCall,
    basePath: String?,
    /** Localizes the semantic fallback titles (B-M5a). */
    res: Resources,
): ToolCardPresentation {
    val input = tool.input
    val name = toolPresentationName(tool.name)
    val description = tool.description

    if (name.startsWith("mcp__")) {
        return ToolCardPresentation(ToolIcons.PUZZLE, mcpTitle(name), null)
    }
    // The goal tools (web `getGoalToolName` + `knownTools.tsx`): one glyph for
    // the lifecycle's three verbs, titled by which verb this call is.
    getGoalToolName(name)?.let { goal ->
        return ToolCardPresentation(
            ToolIcons.BULB,
            res.getString(
                when (goal) {
                    "create_goal" -> R.string.tool_create_goal
                    "get_goal" -> R.string.tool_get_goal
                    else -> R.string.tool_update_goal
                },
            ),
            null,
        )
    }
    if (isAskUserQuestionToolName(name) || isRequestUserInputToolName(name)) {
        return ToolCardPresentation(ToolIcons.QUESTION, questionTitle(input, res), questionSubtitle(input, res))
    }

    fun filePathTitle(keys: List<String>, fallback: String): String =
        getInputStringAny(input, keys)?.let { displayPath(it, basePath) } ?: fallback

    when (name) {
        "Bash", "CodexBash", "shell_command", "run_shell_command" -> {
            // CodexBash single parsed read renders as the file it reads.
            if (name == "CodexBash") {
                val parsed = input.asObjectOrNull()?.get("parsed_cmd") as? JsonArray
                val first = parsed?.singleOrNull().asObjectOrNull()
                if (first?.get("type").asStringOrNull() == "read") {
                    first?.get("name").asStringOrNull()?.let { file ->
                        return ToolCardPresentation(
                            ToolIcons.READ,
                            displayPath(file, basePath),
                            terminalSubtitle(input, description, res),
                        )
                    }
                }
            }
            return ToolCardPresentation(
                ToolIcons.TERMINAL,
                terminalTitle(input, description, res),
                terminalSubtitle(input, description, res),
            )
        }

        "Read" -> return ToolCardPresentation(
            ToolIcons.READ, filePathTitle(listOf("file_path", "path", "file"), res.getString(R.string.tool_read_file)), null,
        )

        "NotebookRead" -> return ToolCardPresentation(
            ToolIcons.READ, filePathTitle(listOf("notebook_path"), res.getString(R.string.tool_read_notebook)), null,
        )

        "Edit" -> return ToolCardPresentation(
            ToolIcons.EDIT, filePathTitle(listOf("file_path", "path"), res.getString(R.string.tool_edit_file)), null,
        )

        "MultiEdit" -> {
            val file = getInputStringAny(input, listOf("file_path", "path"))
                ?: return ToolCardPresentation(ToolIcons.EDIT, res.getString(R.string.tool_edit_file), null)
            val count = (input.asObjectOrNull()?.get("edits") as? JsonArray)?.size ?: 0
            val path = displayPath(file, basePath)
            return ToolCardPresentation(
                ToolIcons.EDIT,
                if (count > 1) res.getString(R.string.tool_edits_count, path, count) else path,
                null,
            )
        }

        "Write" -> {
            val content = getInputStringAny(input, listOf("content", "text"))
            val subtitle = content?.let {
                val lines = countLines(it)
                if (lines > 1) {
                    res.getString(R.string.tool_write_lines, lines)
                } else {
                    res.getString(R.string.tool_write_chars, it.length)
                }
            }
            return ToolCardPresentation(
                ToolIcons.EDIT, filePathTitle(listOf("file_path", "path"), res.getString(R.string.tool_write_file)), subtitle,
            )
        }

        "NotebookEdit" -> return ToolCardPresentation(
            ToolIcons.EDIT,
            filePathTitle(listOf("notebook_path"), res.getString(R.string.tool_edit_notebook)),
            getInputStringAny(input, listOf("edit_mode"))?.let { "mode: $it" },
        )

        "Glob" -> return ToolCardPresentation(
            ToolIcons.SEARCH, getInputStringAny(input, listOf("pattern")) ?: res.getString(R.string.tool_search_files), null,
        )

        "Grep" -> {
            val pattern = getInputStringAny(input, listOf("pattern"))
            return ToolCardPresentation(
                ToolIcons.READ, pattern?.let { "grep(pattern: $it)" } ?: res.getString(R.string.tool_search_content), null,
            )
        }

        "LS" -> return ToolCardPresentation(
            ToolIcons.SEARCH, filePathTitle(listOf("path"), res.getString(R.string.tool_list_files)), null,
        )

        "WebFetch" -> {
            val url = getInputStringAny(input, listOf("url"))
                ?: return ToolCardPresentation(ToolIcons.WEB, res.getString(R.string.tool_web_fetch), null)
            val host = Regex("^[a-zA-Z][a-zA-Z0-9+.-]*://([^/]+)").find(url)?.groupValues?.get(1) ?: url
            return ToolCardPresentation(ToolIcons.WEB, host, url)
        }

        "WebSearch" -> {
            val query = getInputStringAny(input, listOf("query"))
            return ToolCardPresentation(ToolIcons.WEB, query ?: res.getString(R.string.tool_web_search), query?.let { truncate(it, 80) })
        }

        "Task", "Agent" -> {
            val inputName = getInputStringAny(input, listOf("name"))
            val teamName = getInputStringAny(input, listOf("team_name"))
            val title = when {
                name == "Task" && inputName != null && teamName != null ->
                    res.getString(R.string.tool_agent_named, inputName)
                else -> getInputStringAny(input, listOf("description"))
                    ?: res.getString(if (name == "Task") R.string.tool_task else R.string.tool_launch_agent)
            }
            val subtitle = getInputStringAny(input, listOf("prompt"))?.let { truncate(it, 120) }
                ?: getInputStringAny(input, listOf("subagent_type"))
            return ToolCardPresentation(ToolIcons.AGENT, title, subtitle)
        }

        "CodexAgent", "spawn_agent", "resume_agent", "wait_agent", "close_agent", "interrupt_agent" -> {
            val title = res.getString(
                when (name) {
                    "spawn_agent" -> R.string.tool_spawn_agent
                    "resume_agent" -> R.string.tool_resume_agent
                    "wait_agent" -> R.string.tool_wait_agent
                    "close_agent" -> R.string.tool_close_agent
                    "interrupt_agent" -> R.string.tool_interrupt_agent
                    else -> R.string.tool_agent
                },
            )
            val prompt = getInputStringAny(input, listOf("prompt", "summary"))
            return ToolCardPresentation(ToolIcons.AGENT, title, prompt?.let { truncate(it, 120) })
        }

        "SendMessage", "send_input", "send_message", "followup_task" -> {
            val recipient = getInputStringAny(input, listOf("recipient"))
            val msgType = getInputStringAny(input, listOf("type"))
            val title = when {
                msgType == "broadcast" -> res.getString(R.string.tool_broadcast)
                msgType == "shutdown_request" -> res.getString(
                    R.string.tool_shutdown,
                    recipient ?: res.getString(R.string.tool_shutdown_fallback_recipient),
                )
                msgType == "shutdown_response" -> res.getString(R.string.tool_shutdown_response)
                recipient != null -> res.getString(R.string.tool_message_named, recipient)
                else -> res.getString(R.string.tool_message_agent)
            }
            val summary = getInputStringAny(input, listOf("summary"))
            return ToolCardPresentation(ToolIcons.MESSAGE, title, summary?.let { truncate(it, 120) })
        }

        "list_agents" -> return ToolCardPresentation(ToolIcons.TEAM, res.getString(R.string.tool_list_agents), null)

        "TeamCreate" -> {
            val teamName = getInputStringAny(input, listOf("team_name"))
            return ToolCardPresentation(
                ToolIcons.TEAM,
                teamName?.let { res.getString(R.string.tool_team_named, it) }
                    ?: res.getString(R.string.tool_create_team),
                getInputStringAny(input, listOf("description")),
            )
        }

        "TeamDelete" -> return ToolCardPresentation(ToolIcons.TEAM, res.getString(R.string.tool_delete_team), null)

        // web `formatChecklistCount`: "3 items" / "3 steps", in English in every locale.
        "TodoWrite" -> return ToolCardPresentation(ToolIcons.IDEA, res.getString(R.string.tool_todo_list), checklistCount(input, "todos", "item"))

        "update_plan" -> return ToolCardPresentation(ToolIcons.PLAN, res.getString(R.string.tool_plan), checklistCount(input, "plan", "step"))

        "ExitPlanMode", "exit_plan_mode" -> return ToolCardPresentation(ToolIcons.PLAN, res.getString(R.string.tool_plan_proposal), null)

        "Skill", "skill" -> {
            // DSH's lowercase form sends {name}; Claude's sends {skill} — read both.
            val skill = getInputStringAny(input, listOf("skill", "name"))
            return ToolCardPresentation(
                ToolIcons.SPARKLES,
                skill?.let { res.getString(R.string.tool_skill_named, it) } ?: res.getString(R.string.tool_skill),
                null,
            )
        }

        "CodexReasoning" -> return ToolCardPresentation(
            ToolIcons.IDEA, getInputStringAny(input, listOf("title")) ?: res.getString(R.string.tool_reasoning), null,
        )

        "CodexPermission" -> {
            val permissionTool = getInputStringAny(input, listOf("tool"))
            return ToolCardPresentation(
                ToolIcons.QUESTION,
                permissionTool?.let { res.getString(R.string.tool_permission_named, it) }
                    ?: res.getString(R.string.tool_permission_request),
                getInputStringAny(input, listOf("message", "command")),
            )
        }

        "CodexPatch" -> {
            val files = codexPatchFiles(input).map { it.path }
            val subtitle = files.firstOrNull()?.let { first ->
                val display = basename(displayPath(first, basePath))
                if (files.size > 1) "$display (+${files.size - 1})" else display
            }
            return ToolCardPresentation(ToolIcons.EDIT, res.getString(R.string.tool_apply_changes), subtitle)
        }

        "CodexDiff" -> {
            val unified = getInputStringAny(input, listOf("unified_diff"))
            val subtitle = unified?.lineSequence()
                ?.firstOrNull { it.startsWith("+++ ") }
                ?.removePrefix("+++ ")?.removePrefix("b/")
                ?.let { it.substringAfterLast('/') }
            return ToolCardPresentation(ToolIcons.EDIT, res.getString(R.string.tool_diff), subtitle)
        }

        "AgyTaskLog" -> {
            val task = getInputStringAny(input, listOf("task"))
            return ToolCardPresentation(
                ToolIcons.MESSAGE,
                task?.let { res.getString(R.string.tool_task_log, it) }
                    ?: res.getString(R.string.tool_inspecting_task_log),
                null,
            )
        }

        "AgyAsyncTask" -> return ToolCardPresentation(ToolIcons.PLAN, description ?: res.getString(R.string.tool_background_task), null)

        "AgyError" -> return ToolCardPresentation(ToolIcons.WARNING, description ?: res.getString(R.string.tool_error), null)

        // DSH's own vocabulary (web `knownTools.tsx`'s DSH entries). Each keeps
        // the greppable subject in its title and its qualifier as the subtitle.
        "run_code" -> {
            // The tool's contract makes input.description the label; the
            // program's first line stands in when the model skipped it — and
            // previews what actually runs when it did not.
            val inputDescription = getInputStringAny(input, listOf("description"))
            val firstLine = firstCodeLine(getInputStringAny(input, listOf("code")))
            val title = inputDescription?.let { truncate(it, 120) }
                ?: firstLine?.let { truncate(it, 80) }
                ?: res.getString(R.string.tool_run_code)
            return ToolCardPresentation(ToolIcons.CODE, title, if (inputDescription == null) null else firstLine?.let { truncate(it, 80) })
        }

        "workflow" -> return ToolCardPresentation(
            ToolIcons.TEAM,
            res.getString(R.string.tool_workflow),
            parseWorkflowInput(input)?.name,
        )

        "plugin_manager" -> {
            val action = getInputStringAny(input, listOf("action"))
            val target = getInputStringAny(input, listOf("target"))
            val title = when {
                action != null && target != null -> "$action ${truncate(target, 60)}"
                action != null -> action
                else -> res.getString(R.string.tool_plugin_manager)
            }
            return ToolCardPresentation(ToolIcons.PUZZLE, title, getInputStringAny(input, listOf("registry")))
        }

        "plugin_market" -> {
            val action = getInputStringAny(input, listOf("action"))
            val focus = getInputStringAny(input, listOf("target", "name", "query"))
            val title = when {
                action != null && focus != null -> "$action ${truncate(focus, 60)}"
                action != null -> action
                else -> res.getString(R.string.tool_plugin_market)
            }
            // The query only reaches the header when no index target did.
            val subtitle = if (getInputStringAny(input, listOf("target", "name")) != null) {
                getInputStringAny(input, listOf("query"))
            } else {
                null
            }
            return ToolCardPresentation(ToolIcons.PACKAGE, title, subtitle)
        }

        "job_output" -> {
            val jobId = getInputStringAny(input, listOf("job_id"))
            return ToolCardPresentation(
                ToolIcons.PLAN,
                jobId?.let { res.getString(R.string.tool_job_named, truncate(it, 48)) }
                    ?: res.getString(R.string.tool_job_output),
                null,
            )
        }

        "job_list" -> return ToolCardPresentation(ToolIcons.PLAN, res.getString(R.string.tool_job_list), null)

        "cordis_inspect_list" -> return ToolCardPresentation(
            ToolIcons.READ, res.getString(R.string.tool_cordis_inspect_list), null,
        )

        "cordis_inspect_query" -> {
            val provider = getInputStringAny(input, listOf("provider"))
            val method = getInputStringAny(input, listOf("method"))
            val title = when {
                provider != null && method != null -> "${truncate(provider, 48)}.${truncate(method, 48)}"
                provider != null -> truncate(provider, 48)
                else -> res.getString(R.string.tool_cordis_inspect_query)
            }
            return ToolCardPresentation(ToolIcons.READ, title, getInputStringAny(input, listOf("platform")))
        }
    }

    // Generic fallback (web `getToolPresentation` tail): promote a semantic
    // label when an ACP agent's title is the verbatim argument.
    val filePath = getInputStringAny(input, listOf("file_path", "path", "filePath", "file"))
    val command = getInputStringAny(input, listOf("command", "cmd"))
    val pattern = getInputStringAny(input, listOf("pattern"))
    val url = getInputStringAny(input, listOf("url"))
    val query = getInputStringAny(input, listOf("query"))
    val nameInput = getInputStringAny(input, listOf("name"))
    val subtitle = filePath ?: command ?: pattern ?: url ?: query ?: nameInput

    var title = description ?: name
    if (subtitle != null && subtitle == title) {
        title = when {
            filePath != null -> res.getString(R.string.tool_read_file)
            command != null -> res.getString(R.string.tool_run_shell)
            pattern != null -> res.getString(R.string.tool_search)
            url != null -> res.getString(R.string.tool_open_url)
            query != null -> res.getString(R.string.tool_query)
            else -> title
        }
    }
    return ToolCardPresentation(
        ToolIcons.WRENCH,
        title,
        subtitle?.takeIf { it != title }?.let { truncate(it, 80) },
    )
}


/** Transcript labels have a layout budget independent of recorded input size. */
internal fun toolSummaryPresentation(tool: ChatToolCall, basePath: String?, res: Resources): ToolCardPresentation {
    // The title is whatever the web's `getToolPresentation` makes of it: a
    // file tool is named by its path, not by "what was done to which file".
    // Bound all textual preview inputs BEFORE title parsing (shell splitting, regexes,
    // question descriptions). The inspector always uses the original tool instead.
    fun bounded(value: JsonElement?, depth: Int = 0): JsonElement? = when {
        depth > 3 -> null
        value is JsonPrimitive && value.isString -> JsonPrimitive(value.content.take(240))
        value is JsonObject -> JsonObject(value.entries.take(32).mapNotNull { (key, item) -> bounded(item, depth + 1)?.let { key to it } }.toMap())
        value is JsonArray -> JsonArray(value.take(8).mapNotNull { bounded(it, depth + 1) })
        else -> value
    }
    val description = tool.description?.take(240)
    val presentation = toolCardPresentation(tool.copy(input = bounded(tool.input), description = description, result = null), basePath, res)
    // web `ToolCard.tsx`: `subtitle = presentation.subtitle ?? tool.description` —
    // a tool with no subtitle of its own (Read, Edit, Grep…) shows what the
    // agent said it was doing under the path.
    val subtitle = presentation.subtitle ?: description?.takeIf { it.isNotBlank() }
    return presentation.copy(title = presentation.title.take(240),
        subtitle = subtitle?.take(240)?.split(Regex("\\s+"))?.joinToString(" ")?.takeIf { it != presentation.title })
}

// ------------------------------------------------------- inspector timing --
// Web `ToolTimingDetails` (`ToolCard.tsx`:171-203) and `getToolTimingDetails`
// (:77-101): the detail page's Started / Finished / Duration grid. A running
// tool has no finish line, and a duration whose end precedes its start
// (mixed clocks) is left out rather than shown as a wrong number.

/** The three values the inspector's timing grid can show; null means "no such row". */
internal data class ToolTimingRows(
    val startedAt: Long?,
    val completedAt: Long?,
    /** Filled while a tool runs, from its start to [nowMs]. */
    val durationMs: Long?,
) {
    val isEmpty: Boolean get() = startedAt == null && completedAt == null && durationMs == null
}

internal fun toolTimingRows(tool: ChatToolCall, nowMs: Long): ToolTimingRows {
    if (tool.state == ToolState.PENDING) return ToolTimingRows(null, null, null)
    val active = tool.state == ToolState.RUNNING
    val hasExecPair = tool.execStartedAt != null && tool.execCompletedAt != null
    val start = if (active || !hasExecPair) tool.startedAt ?: tool.createdAt.toDouble() else tool.execStartedAt
    val end = if (active) null else if (hasExecPair) tool.execCompletedAt else tool.completedAt
    return ToolTimingRows(
        startedAt = start?.toLong(),
        completedAt = end?.toLong(),
        durationMs = toolDurationMs(tool, nowMs),
    )
}
