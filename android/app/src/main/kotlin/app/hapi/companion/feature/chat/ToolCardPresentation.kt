package app.hapi.companion.feature.chat

import android.content.res.Resources
import androidx.annotation.DrawableRes
import app.hapi.companion.R
import app.hapi.companion.feature.chat.blocks.codexPatchFiles
import app.hapi.companion.feature.chat.blocks.toolPresentationName
import app.hapi.protocol.chat.ChatToolCall
import app.hapi.protocol.chat.getInputStringAny
import app.hapi.protocol.chat.isAskUserQuestionToolName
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
 * default" and is a per-card expansion default here). Icons are monochrome
 * Material Symbols mirroring the iOS SF Symbol choices, tinted at the call site.
 */
internal data class ToolCardPresentation(
    @param:DrawableRes val icon: Int,
    val title: String,
    val subtitle: String?,
    val directory: String? = null,
    val line: TerminalLine? = null,
    val commandTitle: Boolean = false,
)

private object ToolIcons {
    val TERMINAL = R.drawable.ic_sym_terminal
    val READ = R.drawable.ic_sym_visibility
    val SEARCH = R.drawable.ic_sym_search
    val EDIT = R.drawable.ic_sym_edit
    val WEB = R.drawable.ic_sym_language
    val AGENT = R.drawable.ic_sym_send
    val QUESTION = R.drawable.ic_sym_help
    val PLAN = R.drawable.ic_sym_assignment
    val IDEA = R.drawable.ic_sym_lightbulb
    val PUZZLE = R.drawable.ic_sym_extension
    val MESSAGE = R.drawable.ic_sym_chat_bubble
    val TEAM = R.drawable.ic_sym_group
    val WARNING = R.drawable.ic_sym_warning
    val WRENCH = R.drawable.ic_sym_build
}

// ---------------------------------------------------------------- helpers --

private fun JsonElement?.asObjectOrNull(): JsonObject? = this as? JsonObject

private fun JsonElement?.asStringOrNull(): String? =
    (this as? JsonPrimitive)?.takeIf { it.isString }?.content

private fun countLines(text: String): Int = text.split('\n').size

/** Strip the session root so paths read workspace-relative (web `resolveDisplayPath`). */
internal fun displayPath(path: String, basePath: String?): String {
    if (basePath.isNullOrEmpty()) return path
    val root = basePath.trimEnd('/')
    return when {
        path == root -> "."
        path.startsWith("$root/") -> path.removePrefix("$root/")
        else -> path
    }
}

private fun basename(path: String): String =
    path.trimEnd('/').substringAfterLast('/')

// ------------------------------------------------------- terminal parsing --

internal fun terminalCommand(input: JsonElement?): String? {
    getInputStringAny(input, listOf("command", "cmd"))?.let { return it }
    val array = input.asObjectOrNull()?.get("command") as? JsonArray ?: return null
    return array.mapNotNull { it.asStringOrNull() }.joinToString(" ", transform = ::quoteArgument).ifEmpty { null }
}

internal fun codexAction(input: JsonElement?): JsonObject? {
    val obj = input as? JsonObject ?: return null
    val actions = (obj["command_actions"] ?: obj["commandActions"]) as? JsonArray
    val action = actions?.singleOrNull() as? JsonObject ?: return null
    if (getInputStringAny(action, listOf("command")) == null && getInputStringAny(input, listOf("command")) == null) return null
    if (action["type"].asStringOrNull() == "read" &&
        listOf("path", "name").any { action[it].asStringOrNull().isNullOrEmpty() }) return null
    return action
}

private val cd = Regex("""^cd[ \t]+(?:'([^']+)'|"([^"$`\\]+)"|([\w./~][\w./~-]*))[ \t]*(?:&&|;|\n)\s*(?=\S)""")

internal fun terminalPresentation(tool: ChatToolCall, basePath: String?, width: TerminalWidth, fallback: String): ToolCardPresentation {
    val input = tool.input
    val raw = terminalCommand(input).orEmpty()
    val action = if (toolPresentationName(tool.name) == "CodexBash") codexAction(input) else null
    val type = action?.get("type").asStringOrNull()
    val read = if (type == "read") action?.get("name").asStringOrNull() else null
    val title = listOfNotNull(getInputStringAny(input, listOf("description")), tool.description)
        .map { it.trim() }.firstOrNull {
            it.isNotEmpty() && !it.equals(tool.name, true) && it != raw.trim() &&
                it.lowercase() !in listOf("bash", "shell", "terminal")
        } ?: read
    val script = if (type == "unknown") getInputStringAny(action, listOf("command")) else null
    var command = unwrapShell(script ?: raw)
    var directory = getInputStringAny(input, listOf("workdir", "working_directory", "cwd"))
    cd.find(command)?.let { match ->
        val target = match.groupValues.drop(1).first { it.isNotEmpty() }
        directory = if (directory != null && directory != basePath && target.first() !in "/~") "$directory/$target" else target
        command = command.drop(match.value.length)
    }
    val line = terminalLine(command, if (title == null) width.title else width.subtitle)
    fun preview(value: String) = value.take(240).dropLastWhile { it.isHighSurrogate() }
    return ToolCardPresentation(
        if (read == null) ToolIcons.TERMINAL else ToolIcons.READ,
        title?.let(::preview) ?: line.text.ifEmpty { fallback },
        line.text.takeIf { title != null && it.isNotEmpty() && it != title },
        directory.takeUnless { it == basePath }?.let(::preview), line, title == null && line.text.isNotEmpty(),
    )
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

// ------------------------------------------------------------ entry point --

@Suppress("CyclomaticComplexMethod", "LongMethod")
private fun toolCardPresentation(
    original: ChatToolCall,
    width: TerminalWidth,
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
    if (isAskUserQuestionToolName(name) || isRequestUserInputToolName(name)) {
        return ToolCardPresentation(ToolIcons.QUESTION, questionTitle(input, res), questionSubtitle(input, res))
    }

    fun filePathTitle(keys: List<String>, fallback: String): String =
        getInputStringAny(input, keys)?.let { displayPath(it, basePath) } ?: fallback

    when (name) {
        "Bash", "CodexBash", "shell_command", "run_shell_command" ->
            return terminalPresentation(original, basePath, width, res.getString(R.string.tool_terminal))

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
                ToolIcons.SEARCH, pattern?.let { "grep(pattern: $it)" } ?: res.getString(R.string.tool_search_content), null,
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

        "CursorTask" -> return ToolCardPresentation(
            ToolIcons.AGENT,
            getInputStringAny(input, listOf("title", "description")) ?: res.getString(R.string.tool_task),
            getInputStringAny(input, listOf("prompt"))?.let { truncate(it, 120) },
        )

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

        "TodoWrite" -> return ToolCardPresentation(ToolIcons.IDEA, res.getString(R.string.tool_todo_list), null)

        "update_plan" -> return ToolCardPresentation(ToolIcons.PLAN, res.getString(R.string.tool_plan), null)

        "ExitPlanMode", "exit_plan_mode" -> return ToolCardPresentation(ToolIcons.PLAN, res.getString(R.string.tool_plan_proposal), null)

        "CursorCreatePlan" -> return ToolCardPresentation(
            ToolIcons.PLAN, res.getString(R.string.tool_plan_proposal), getInputStringAny(input, listOf("name")),
        )

        "Skill" -> {
            val skill = getInputStringAny(input, listOf("skill"))
            return ToolCardPresentation(
                ToolIcons.PUZZLE,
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
    }

    if (terminalCommand(original.input) != null) {
        return terminalPresentation(original, basePath, width, res.getString(R.string.tool_terminal))
    }

    // Generic fallback (web `getToolPresentation` tail): promote a semantic
    // label when an ACP agent's title is the verbatim argument.
    val filePath = getInputStringAny(input, listOf("file_path", "path", "filePath", "file"))
    val pattern = getInputStringAny(input, listOf("pattern"))
    val url = getInputStringAny(input, listOf("url"))
    val query = getInputStringAny(input, listOf("query"))
    val nameInput = getInputStringAny(input, listOf("name"))
    val subtitle = filePath ?: pattern ?: url ?: query ?: nameInput

    var title = description ?: name
    if (subtitle != null && subtitle == title) {
        title = when {
            filePath != null -> res.getString(R.string.tool_read_file)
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
internal fun toolSummaryPresentation(
    tool: ChatToolCall, basePath: String?, res: Resources, width: TerminalWidth,
    previewOnly: Boolean = false,
): ToolCardPresentation {
    val name = toolPresentationName(tool.name)
    val fileAction = when (name) {
        "Read", "NotebookRead" -> R.string.tool_read_file
        "Edit", "MultiEdit", "NotebookEdit" -> R.string.tool_edit_file
        "Write" -> R.string.tool_write_file
        "LS" -> R.string.tool_list_files
        "view_image", "mcp__hapi__display_image", "hapi__display_image", "hapi_display_image" -> R.string.chat_show_image
        else -> null
    }
    if (fileAction != null) {
        val path = getInputStringAny(tool.input, listOf("file_path", "path", "file", "notebook_path", "image_path"))
        return ToolCardPresentation(if (name in setOf("Edit", "MultiEdit", "NotebookEdit", "Write")) ToolIcons.EDIT else ToolIcons.READ,
            res.getString(fileAction) + (path?.let { " · " + basename(it.takeLast(240)) } ?: ""), null)
    }
    // Bound non-terminal previews before parsing. Terminal selection needs
    // the original tail and bounds retained steps and displayed text instead.
    fun bounded(value: JsonElement?, depth: Int = 0): JsonElement? = when {
        depth > 3 -> null
        value is JsonPrimitive && value.isString -> JsonPrimitive(value.content.take(240).dropLastWhile { it.isHighSurrogate() })
        value is JsonObject -> JsonObject(value.entries.take(32).mapNotNull { (key, item) -> bounded(item, depth + 1)?.let { key to it } }.toMap())
        value is JsonArray -> JsonArray(value.take(8).mapNotNull { bounded(it, depth + 1) })
        else -> value
    }
    val preview = tool.copy(input = bounded(tool.input), description = tool.description?.take(240), result = null)
    val presentation = toolCardPresentation(if (previewOnly) preview else tool, width, preview, basePath, res)
    if (presentation.line != null) return presentation
    return presentation.copy(title = presentation.title.take(240),
        subtitle = presentation.subtitle?.take(240)?.split(Regex("\\s+"))?.joinToString(" ")?.takeIf { it != presentation.title })
}

// Avoid copying or joining unbounded argv just to decide where to scan.
internal fun hasLargeCommand(input: JsonElement?): Boolean {
    val limit = 4096
    if ((getInputStringAny(input, listOf("command", "cmd"))?.length ?: 0) > limit) return true
    if ((getInputStringAny(codexAction(input), listOf("command"))?.length ?: 0) > limit) return true
    val args = input.asObjectOrNull()?.get("command") as? JsonArray ?: return false
    return args.size > 128 || args.sumOf { it.asStringOrNull()?.length?.toLong() ?: 0L } > limit
}
