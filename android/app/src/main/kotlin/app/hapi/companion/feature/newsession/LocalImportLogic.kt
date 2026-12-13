package app.hapi.companion.feature.newsession

import app.hapi.data.api.ApiError
import app.hapi.protocol.wire.LocalImportResult
import app.hapi.protocol.wire.LocalSessionItem
import app.hapi.protocol.wire.objOrNull
import app.hapi.protocol.wire.stringOrNull
import java.text.DateFormat
import java.util.Date
import kotlinx.serialization.json.Json

/**
 * The words one flavor's history import says — the web's own (`claudeImport.*`, `cursorImport.*`,
 * `opencodeSync.*`, `dshSync.*`), each flavor its own table. Built from the resources by
 * `localImportStrings(context, flavor)` in Navigation; the defaults are English.
 */
class LocalImportStrings(
    /** The strip: `inline.title`, `inline.description`, `inline.clear`, `inline.choose`. */
    val inlineTitle: String,
    val inlineDescription: String,
    val inlineClear: String,
    val inlineChoose: String,
    /** The dialog: `dialog.title`, `dialog.description`, and the amber `dialog.concurrentWarning` where the flavor has one. */
    val dialogTitle: String,
    val dialogDescription: String,
    val concurrentWarning: String? = null,
    val loading: String,
    val empty: String,
    /** `selectedCount` with `%1$d`. */
    val selectedCount: String,
    /** The same for one chosen, where the flavor's resources have a second form for it (Pi's languages do); null uses [selectedCount]. */
    val selectedCountOne: String? = null,
    val clearAll: String,
    val selectAll: String,
    val allDirectories: String,
    val search: String,
    val imported: String,
    val importing: String,
    val confirm: String,
    /** What the bulk import says of itself (web toasts): `success.title`, `success.body` (`%1$d`), `failed.title`, `failed.body`, `failed.partial` (`%1$d`, `%2$s`). */
    val successTitle: String,
    val successBody: String,
    val failedTitle: String,
    val failedBody: String,
    val failedPartial: String,
    /** `error.diverged`, `error.alreadyImported`, `error.active` — the three the Claude, OpenCode and DSH tables share by name. */
    val errorDiverged: String? = null,
    val errorAlreadyImported: String? = null,
    val errorActive: String? = null,
    /** DSH's: `error.tooLarge`, `error.unreadable`, each with `%1$s` for the runner's reason. */
    val errorTooLarge: String? = null,
    val errorUnreadable: String? = null,
    /** Cursor's: `cursorImport.error.<code>`, by code. */
    val errorsByCode: Map<String, String> = emptyMap(),
    /**
     * Pi's two, the only table that has them: the red "Needs attention" after the Imported pill where the local branch
     * diverged or failed (`needsAttention`), and the word after the message count on the date line (`messages`).
     */
    val needsAttention: String? = null,
    val messages: String? = null,
) {
    /**
     * Web `formatClaudeImportError` / `formatCursorImportError` / `formatOpencodeImportError` /
     * `formatDshImportError` (`NewSession/index.tsx`): the known codes say their sentence — DSH's size and
     * read ones with the runner's reason in it —, the rest pass the hub's message, else the flavor's own
     * "failed" sentence.
     */
    fun formatError(code: String?, message: String?): String {
        val detail = message?.trim().orEmpty()
        // A code with no sentence of its own (Cursor's table has none for the three shared names): the hub's message.
        fun pass(code: String): String = errorsByCode[code] ?: detail.ifEmpty { failedBody }
        return when (code) {
            "transcript_diverged" -> errorDiverged ?: pass(code)
            "already_in_hapi" -> errorAlreadyImported ?: pass(code)
            "session_active" -> errorActive ?: pass(code)
            "transcript_too_large" -> errorTooLarge?.format(detail) ?: pass(code)
            "transcript_unreadable" -> errorUnreadable?.format(detail) ?: pass(code)
            // No code (Cursor): the message, else the "failed" sentence.
            else -> code?.let(::pass) ?: detail.ifEmpty { failedBody }
        }
    }

    fun success(count: Int): String = successBody.format(count)
    fun failed(count: Int, reason: String): String = failedPartial.format(count, reason)

    companion object {
        /** The web's own English (`claudeImport.*` … `dshSync.*` of `web/src/lib/locales/en.ts`): for tests, and for a form given no resources. */
        fun claude() = LocalImportStrings(
            inlineTitle = "Import Claude history",
            inlineDescription = "Optional: choose an existing local Claude session to import and continue.",
            inlineClear = "Clear",
            inlineChoose = "Choose history",
            dialogTitle = "Import Claude sessions",
            dialogDescription = "Select local Claude histories. One selection is continued now; multiple selections are imported in the background.",
            concurrentWarning = "Multiple processes can open the same Claude session, but avoid writing from stale copies. Before continuing in HAPI, reload or close any other Claude process to avoid an unintended branch.",
            loading = "Scanning Claude sessions…",
            empty = "No importable Claude sessions found.",
            selectedCount = "%1\$d selected",
            clearAll = "Clear all",
            selectAll = "Select all",
            allDirectories = "All directories",
            search = "Search title, prompt, path, or ID",
            imported = "Imported",
            importing = "Importing…",
            confirm = "Import",
            successTitle = "Claude sessions imported",
            successBody = "Imported %1\$d Claude sessions.",
            failedTitle = "Claude import failed",
            failedBody = "Failed to import Claude history.",
            failedPartial = "%1\$d sessions failed: %2\$s",
            errorDiverged = "The local Claude transcript changed after the previous import. Review the session before continuing.",
            errorAlreadyImported = "This Claude session is already imported into HAPI and has no new messages to add.",
            errorActive = "Stop the active Hapi Claude session before importing newer native history.",
        )

        /** Pi's (`piImport.*`): the shared dialog in Pi's words, with the two labels only Pi's table has. */
        fun pi() = LocalImportStrings(
            inlineTitle = "Import Pi history",
            inlineDescription = "Optional: choose an existing local Pi session to import and continue.",
            inlineClear = "Clear",
            inlineChoose = "Choose history",
            dialogTitle = "Import Pi sessions",
            dialogDescription = "Select local Pi histories. One selection is continued now; multiple selections are imported in the background.",
            concurrentWarning = "Multiple processes can open the same Pi session, but avoid writing from stale copies. Before continuing in HAPI, reload or close any other Pi process to avoid an unintended branch.",
            loading = "Scanning Pi sessions…",
            empty = "No importable Pi sessions found.",
            selectedCount = "%1\$d selected",
            clearAll = "Clear all",
            selectAll = "Select all",
            allDirectories = "All directories",
            search = "Search title, prompt, path, model, or ID",
            imported = "Imported",
            importing = "Importing…",
            confirm = "Import",
            successTitle = "Pi sessions imported",
            successBody = "Imported %1\$d Pi sessions.",
            failedTitle = "Pi import failed",
            failedBody = "Failed to import Pi history.",
            failedPartial = "%1\$d sessions failed: %2\$s",
            errorDiverged = "The local Pi branch changed after the previous import. Review the session before continuing.",
            errorActive = "Stop the active Hapi Pi session before importing newer native history.",
            needsAttention = "Needs attention",
            messages = "messages",
        )

        fun cursor() = LocalImportStrings(
            inlineTitle = "Import Cursor history",
            inlineDescription = "Optional: choose an existing local Cursor chat to verify and continue.",
            inlineClear = "Clear",
            inlineChoose = "Choose history",
            dialogTitle = "Import Cursor sessions",
            dialogDescription = "Select local Cursor chats. One selection is continued now; multiple selections are imported in the background. Legacy chats are transplanted to ACP after verify.",
            concurrentWarning = "Close or reload other Cursor processes that have the same chat open before continuing in HAPI, so the ACP store does not diverge.",
            loading = "Scanning Cursor sessions…",
            empty = "No importable Cursor sessions found.",
            selectedCount = "%1\$d selected",
            clearAll = "Clear all",
            selectAll = "Select all",
            allDirectories = "All directories",
            search = "Search title, prompt, path, or ID",
            imported = "Imported",
            importing = "Importing…",
            confirm = "Import",
            successTitle = "Cursor sessions imported",
            successBody = "Imported %1\$d Cursor sessions.",
            failedTitle = "Cursor import failed",
            failedBody = "Failed to import Cursor history.",
            failedPartial = "%1\$d sessions failed: %2\$s",
            errorsByCode = mapOf("agent_binary_not_found" to "The Cursor agent binary was not found on that machine.", "already_imported" to "This Cursor session is already imported into HAPI.", "ambiguous_legacy_store" to "Multiple legacy Cursor stores matched this id; pick a workspace path and try again.", "corrupted_store" to "The Cursor store looks corrupted and was not imported.", "missing_on_disk_store" to "No Cursor store was found for this chat on the runner.", "target_already_exists" to "An ACP Cursor session already exists for this id on disk.", "verify_load_failed" to "Cursor ACP verify failed to load this chat. It was not imported.", "verify_timeout" to "Cursor ACP verify timed out before the chat could be imported."),
        )

        fun opencode() = LocalImportStrings(
            inlineTitle = "Import OpenCode history",
            inlineDescription = "Optional: choose an existing local OpenCode session to import and continue.",
            inlineClear = "Clear",
            inlineChoose = "Choose history",
            dialogTitle = "Import OpenCode sessions",
            dialogDescription = "Select local OpenCode histories. One selection is continued now; multiple selections are imported in the background.",
            concurrentWarning = "Multiple processes can open the same OpenCode session, but avoid writing from stale copies. Before continuing in HAPI, reload or close any other OpenCode process to avoid an unintended branch.",
            loading = "Scanning OpenCode sessions…",
            empty = "No importable OpenCode sessions found.",
            selectedCount = "%1\$d selected",
            clearAll = "Clear all",
            selectAll = "Select all",
            allDirectories = "All directories",
            search = "Search title, prompt, path, or ID",
            imported = "Imported",
            importing = "Importing…",
            confirm = "Import",
            successTitle = "OpenCode sessions imported",
            successBody = "Imported %1\$d OpenCode sessions.",
            failedTitle = "OpenCode import failed",
            failedBody = "Failed to import OpenCode history.",
            failedPartial = "%1\$d sessions failed: %2\$s",
            errorDiverged = "The local OpenCode branch changed after the previous import. Review the session before continuing.",
            errorAlreadyImported = "This OpenCode session is already imported into HAPI and has no new messages to add.",
            errorActive = "Stop the active Hapi OpenCode session before importing newer native history.",
        )

        fun dsh() = LocalImportStrings(
            inlineTitle = "Import DSH history",
            inlineDescription = "Optional: pick an existing local DeepSeek Harness session (read straight from disk, no DSH launch) and continue the conversation with its history imported.",
            inlineClear = "Clear",
            inlineChoose = "Choose history",
            dialogTitle = "Import DSH sessions",
            dialogDescription = "Pick local DSH history. One selection continues immediately; multiple selections bulk-import into the session list.",
            loading = "Scanning local DSH sessions…",
            empty = "No importable DSH session found.",
            selectedCount = "%1\$d selected",
            clearAll = "Clear all",
            selectAll = "Select all",
            allDirectories = "All directories",
            search = "Search titles, messages, paths or IDs",
            imported = "Imported",
            importing = "Importing…",
            confirm = "Import",
            successTitle = "DSH sessions imported",
            successBody = "Imported %1\$d DSH sessions.",
            failedTitle = "DSH import failed",
            failedBody = "Failed to import DSH history.",
            failedPartial = "%1\$d sessions failed to import: %2\$s",
            errorDiverged = "The DSH session changed after the previous import. Review the session before continuing.",
            errorAlreadyImported = "This DSH session is already imported into HAPI with no new messages.",
            errorActive = "Stop the running Hapi DSH session first, then import the new native history.",
            errorTooLarge = "This DSH session is too large to import in one go (%1\$s).",
            errorUnreadable = "The DSH session log could not be read (%1\$s).",
        )
    }
}

/** Pure helpers of the generic history import — twins of `web/src/components/LocalSessionImportDialog.tsx` and `hooks/useLocalSessionImport.ts`. */
internal object LocalImportLogic {
    /** Web `ALL_DIRECTORIES = '__all__'`. */
    const val ALL_DIRECTORIES = "__all__"

    /** Web `directories`: the deduped **trimmed** cwds, sorted. */
    fun directoryOptions(sessions: List<LocalSessionItem>): List<String> =
        sessions.mapNotNull { session -> session.cwd?.trim()?.takeIf { it.isNotEmpty() } }
            .distinct()
            .sorted()

    /** The web filter compares the session's **raw** cwd with the (trimmed) directory option. */
    fun matchesDirectory(session: LocalSessionItem, directory: String): Boolean =
        directory == ALL_DIRECTORIES || session.cwd == directory

    /** Web query: case-insensitive contains over title, last user message, cwd, id and model. */
    fun matchesQuery(session: LocalSessionItem, query: String): Boolean {
        val normalized = query.trim().lowercase()
        if (normalized.isEmpty()) return true
        return listOfNotNull(session.title, session.lastUserMessage, session.cwd, session.id, session.model)
            .any { value -> value.lowercase().contains(normalized) }
    }

    fun filterSessions(sessions: List<LocalSessionItem>, directory: String, query: String): List<LocalSessionItem> =
        sessions.filter { session -> matchesDirectory(session, directory) && matchesQuery(session, query) }

    /** The session's non-blank trimmed cwd, which the form's directory becomes when it is chosen to continue. */
    fun cwdOf(session: LocalSessionItem): String? = session.cwd?.trim()?.takeIf { it.isNotEmpty() }

    /** A row's second line: `lastUserMessage ?? cwd ?? id` (the web's `??` chain). */
    fun previewOf(session: LocalSessionItem): String = session.lastUserMessage ?: session.cwd ?: session.id

    /** A row's third line: `new Date(session.modifiedAt).toLocaleString()`. */
    fun dateOf(session: LocalSessionItem, format: DateFormat): String = format.format(Date(session.modifiedAt))

    /**
     * Web `importedCount` of the bulk import: rows with a Hapi session, no error, created — or updated with
     * something appended, which Cursor's rows never are (`item.action === 'created'` there).
     */
    fun countImported(results: List<LocalImportResult>, createdOnly: Boolean): Int = results.count { result ->
        result.hapiSessionId != null && result.error == null &&
            (result.action == "created" || (!createdOnly && (result.appended ?: 0) > 0))
    }

    /**
     * Web `apiErrorMessage`: what the hub says of a failed call — its own sentence out of the body's `error`
     * (`{"success":false,"error":"No online machine available…"}`), else its code, else the fallback — and not
     * the `HTTP <status>: <body>` the app's error carries as its message.
     */
    fun apiErrorMessage(error: Throwable, fallback: String): String = when (error) {
        is ApiError -> error.body?.let(::errorOfBody) ?: error.code?.trim()?.takeIf { it.isNotEmpty() } ?: fallback
        else -> error.message?.trim()?.takeIf { it.isNotEmpty() } ?: fallback
    }

    private fun errorOfBody(body: String): String? = runCatching {
        Json.parseToJsonElement(body).objOrNull?.get("error")?.stringOrNull?.trim()?.takeIf { it.isNotEmpty() }
    }.getOrNull()

    /** The row of a result that covers a local session (the flavor's own id key — the hub sends `sessionId` too). */
    fun <T> rowFor(results: List<T>, nativeSessionId: String?, idOf: (T) -> String?): T? =
        nativeSessionId?.let { id -> results.firstOrNull { idOf(it) == id } }
}
