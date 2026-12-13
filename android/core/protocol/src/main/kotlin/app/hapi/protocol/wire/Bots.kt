package app.hapi.protocol.wire

import java.text.Normalizer
import java.time.Instant
import java.time.ZoneId
import java.util.Locale
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject

const val BOT_NAME_MAX_LENGTH = 40
const val BOT_PURPOSE_MAX_LENGTH = 500
const val BOT_ITEM_TITLE_MAX_LENGTH = 200
const val BOT_ITEM_DETAIL_MAX_LENGTH = 4000
const val BOT_ITEM_COMMENT_MAX_LENGTH = 4000
const val BOT_HOME_DEFAULT_ROOT = "~/.hapi/bots"

val BOT_AGENT_FLAVORS: List<String> = listOf("claude")

@Serializable
data class BotCounts(
    val needsYou: Int = 0,
    val working: Int = 0,
    val workers: Int = 0,
)

@Serializable
data class BotSummary(
    val id: String,
    val name: String,
    val purpose: String = "",
    val machineId: String,
    val homeDir: String,
    val agent: String,
    val model: String? = null,
    val permissionMode: String? = null,
    val homeChatSessionId: String? = null,
    /** `'creating' | 'active' | 'paused' | 'archived' | 'failed'`. */
    val state: String,
    val lastError: String? = null,
    val createdAt: Long = 0,
    val updatedAt: Long = 0,
    val machineOnline: Boolean = false,
    val homeChatActive: Boolean = false,
    val counts: BotCounts = BotCounts(),
)

@Serializable
data class CreateBotRequest(
    val name: String,
    val purpose: String? = null,
    val machineId: String,
    val homeDir: String? = null,
    val agent: String? = null,
    val model: String? = null,
    val permissionMode: String? = null,
)

@Serializable
data class UpdateBotRequest(
    val purpose: String? = null,
    val paused: Boolean? = null,
)

@Serializable
data class BotListResponse(
    val bots: List<BotSummary> = emptyList(),
)

@Serializable
data class BotResponse(
    val bot: BotSummary,
)

@Serializable
data class BotDeletedResponse(
    val ok: Boolean = true,
)

@Serializable
data class BotItemAskOption(
    val label: String,
)

@Serializable
data class BotItemAsk(
    val question: String,
    val options: List<BotItemAskOption>? = null,
    val recommended: Int? = null,
)

@Serializable
data class BotItem(
    val id: String,
    val botId: String,
    val sessionId: String,
    val number: Int,
    val title: String,
    /** `'planned' | 'working' | 'waiting' | 'needs_you' | 'done' | 'canceled'`. */
    val status: String,
    val detail: String = "",
    val ask: BotItemAsk? = null,
    val snoozedUntil: Long? = null,
    val workerSessionId: String? = null,
    val createdAt: Long = 0,
    val updatedAt: Long = 0,
)

@Serializable
data class BotItemEvent(
    val id: Long,
    val itemId: String,
    val seq: Int,
    val kind: String,
    val actor: String,
    val text: String = "",
    val createdAt: Long = 0,
)

@Serializable
data class CreateBotItemRequest(
    val title: String,
    val detail: String? = null,
    val status: String? = null,
    val workerSessionId: String? = null,
)

data class UpdateBotItemRequest(
    val title: String? = null,
    val detail: String? = null,
    val status: String? = null,
    val snoozedUntil: OptionalField<Long?> = OptionalField.Absent,
    val workerSessionId: OptionalField<String?> = OptionalField.Absent,
) {
    fun toJsonObject(): JsonObject = buildJsonObject {
        title?.let { put("title", JsonPrimitive(it)) }
        detail?.let { put("detail", JsonPrimitive(it)) }
        status?.let { put("status", JsonPrimitive(it)) }
        when (snoozedUntil) {
            OptionalField.Absent -> Unit
            is OptionalField.Present -> put("snoozedUntil", snoozedUntil.value?.let(::JsonPrimitive) ?: JsonNull)
        }
        when (workerSessionId) {
            OptionalField.Absent -> Unit
            is OptionalField.Present -> put("workerSessionId", workerSessionId.value?.let(::JsonPrimitive) ?: JsonNull)
        }
    }
}

@Serializable
data class BotItemCommentRequest(
    val text: String,
)

@Serializable
data class BotItemListResponse(
    val items: List<BotItem> = emptyList(),
)

@Serializable
data class BotItemEventsResponse(
    val events: List<BotItemEvent> = emptyList(),
)

@Serializable
data class NeedsYouEntry(
    /** `'request' | 'question'`. */
    val kind: String,
    val sessionId: String? = null,
    val requestId: String? = null,
    val tool: String? = null,
    val createdAt: Long? = null,
    val itemId: String? = null,
    val number: Int? = null,
    val title: String? = null,
    val ask: BotItemAsk? = null,
    val workerSessionId: String? = null,
    val updatedAt: Long? = null,
)

@Serializable
data class NeedsYouResponse(
    val entries: List<NeedsYouEntry> = emptyList(),
)

@Serializable
data class BotWorker(
    val sessionId: String,
    val name: String? = null,
    val active: Boolean = false,
    val thinking: Boolean = false,
    val pendingRequests: Int = 0,
    val itemNumber: Int? = null,
)

@Serializable
data class BotWorkersResponse(
    val workers: List<BotWorker> = emptyList(),
)

enum class BotStatusKey {
    CREATING,
    RUNNING,
    PAUSED,
    FAILED,
    MACHINE_OFFLINE,
}

enum class BotStatusTone {
    NORMAL,
    WARNING,
    DANGER,
}

data class BotDisplayStatus(
    val key: BotStatusKey,
    val tone: BotStatusTone,
)

fun botDisplayStatus(bot: BotSummary): BotDisplayStatus? = when (bot.state) {
    "archived" -> null
    "creating" -> BotDisplayStatus(BotStatusKey.CREATING, BotStatusTone.NORMAL)
    "failed" -> BotDisplayStatus(BotStatusKey.FAILED, BotStatusTone.DANGER)
    "paused" -> BotDisplayStatus(BotStatusKey.PAUSED, BotStatusTone.NORMAL)
    "active" -> if (bot.machineOnline) {
        BotDisplayStatus(BotStatusKey.RUNNING, BotStatusTone.NORMAL)
    } else {
        BotDisplayStatus(BotStatusKey.MACHINE_OFFLINE, BotStatusTone.WARNING)
    }
    else -> null
}

fun listableBots(bots: List<BotSummary>): List<BotSummary> =
    bots.filter { it.state != "archived" }
        .sortedWith(compareByDescending<BotSummary> { it.createdAt }.thenBy { it.id })

fun botOwningSession(bots: List<BotSummary>, sessionId: String?): BotSummary? {
    if (sessionId.isNullOrEmpty()) return null
    return bots.firstOrNull {
        it.homeChatSessionId == sessionId && it.state != "failed" && it.state != "archived"
    }
}

private val CONTROL_OR_SLASH = Regex("[\\u0000-\\u001f\\u007f/\\\\]")
private val CONTROL_ONLY = Regex("[\\u0000-\\u001f\\u007f]")
private val NON_SLUG_CHAR = Regex("[^ \\p{L}\\p{N}._-]+")
private val SPACES = Regex(" +")
private val LEADING_DOT_DASH = Regex("^[.-]+")
private val WINDOWS_ABS = Regex("^[A-Za-z]:[\\\\/].*")

fun botHomeSlug(name: String): String =
    Normalizer.normalize(name, Normalizer.Form.NFKC)
        .lowercase(Locale.ROOT)
        .replace(CONTROL_OR_SLASH, " ")
        .replace(NON_SLUG_CHAR, " ")
        .trim()
        .replace(SPACES, "-")
        .replace(LEADING_DOT_DASH, "")
        .take(48)

fun defaultBotHomeDir(name: String): String = "$BOT_HOME_DEFAULT_ROOT/${botHomeSlug(name)}"

fun previewBotHomeDir(name: String): String? {
    val trimmed = name.trim()
    if (trimmed.isEmpty() || botHomeSlug(trimmed).isEmpty()) return null
    return defaultBotHomeDir(trimmed)
}

fun isAbsoluteHomePath(path: String): Boolean =
    path == "~" ||
        path.startsWith("~/") ||
        path.startsWith("/") ||
        WINDOWS_ABS.matches(path) ||
        path.startsWith("\\\\")

data class CreateBotDraft(
    val name: String = "",
    val purpose: String = "",
    val machineId: String? = null,
    val agent: String? = null,
    val permissionMode: String? = null,
    val homeDir: String = "",
)

enum class CreateBotDraftError {
    NAME_REQUIRED,
    NAME_TOO_LONG,
    NAME_CHARS,
    NAME_SLUG,
    PURPOSE_TOO_LONG,
    MACHINE,
    HOME_DIR,
}

sealed interface BuildCreateBotResult {
    data class Ok(val request: CreateBotRequest) : BuildCreateBotResult
    data class Err(val error: CreateBotDraftError) : BuildCreateBotResult
}

fun buildCreateBotRequest(draft: CreateBotDraft): BuildCreateBotResult {
    val name = draft.name.trim()
    if (name.isEmpty()) return BuildCreateBotResult.Err(CreateBotDraftError.NAME_REQUIRED)
    if (name.length > BOT_NAME_MAX_LENGTH) return BuildCreateBotResult.Err(CreateBotDraftError.NAME_TOO_LONG)
    if (CONTROL_OR_SLASH.containsMatchIn(name)) return BuildCreateBotResult.Err(CreateBotDraftError.NAME_CHARS)
    val machineId = draft.machineId?.takeIf { it.isNotBlank() }
        ?: return BuildCreateBotResult.Err(CreateBotDraftError.MACHINE)
    val purpose = draft.purpose.trim()
    if (purpose.length > BOT_PURPOSE_MAX_LENGTH) return BuildCreateBotResult.Err(CreateBotDraftError.PURPOSE_TOO_LONG)
    val homeDir = draft.homeDir.trim()
    val isHomeRoot = homeDir == "~" || (homeDir.startsWith("~/") && homeDir.drop(2).trim().isEmpty())
    if (isHomeRoot) return BuildCreateBotResult.Err(CreateBotDraftError.HOME_DIR)
    if (homeDir.isNotEmpty() && (CONTROL_ONLY.containsMatchIn(homeDir) || !isAbsoluteHomePath(homeDir))) {
        return BuildCreateBotResult.Err(CreateBotDraftError.HOME_DIR)
    }
    if (homeDir.isEmpty() && previewBotHomeDir(name) == null) {
        return BuildCreateBotResult.Err(CreateBotDraftError.NAME_SLUG)
    }
    return BuildCreateBotResult.Ok(
        CreateBotRequest(
            name = name,
            purpose = purpose.takeIf { it.isNotEmpty() },
            machineId = machineId,
            homeDir = homeDir.takeIf { it.isNotEmpty() },
            agent = draft.agent?.takeIf { it.isNotBlank() },
            permissionMode = draft.permissionMode?.takeIf { it.isNotBlank() },
        ),
    )
}

// ── Ledger items & workers ───────────────────────────────────────────

enum class BotItemTab {
    NEEDS_YOU,
    IN_PROGRESS,
    DONE,
}

data class BotItemSplit(
    val inProgress: List<BotItem>,
    val done: List<BotItem>,
)

fun splitBotItems(items: List<BotItem>, needsYou: List<NeedsYouEntry>): BotItemSplit {
    val questionIds = needsYou
        .filter { it.kind == "question" && it.itemId != null }
        .mapNotNull { it.itemId }
        .toSet()
    val inProgress = mutableListOf<BotItem>()
    val done = mutableListOf<BotItem>()
    for (item in items) {
        when {
            item.status == "done" || item.status == "canceled" -> done += item
            item.status == "needs_you" && item.id in questionIds -> Unit
            else -> inProgress += item
        }
    }
    inProgress.sortWith(
        compareBy<BotItem> { it.snoozedUntil != null }
            .thenByDescending { it.number },
    )
    done.sortByDescending { it.number }
    return BotItemSplit(inProgress = inProgress, done = done)
}

const val SNOOZE_ONE_HOUR_MS: Long = 60 * 60_000L

fun snoozeOneHourFrom(nowMs: Long = System.currentTimeMillis()): Long = nowMs + SNOOZE_ONE_HOUR_MS

fun isBotItemSnoozed(item: BotItem, nowMs: Long = System.currentTimeMillis()): Boolean =
    item.snoozedUntil != null && item.snoozedUntil > nowMs

fun tomorrowNineAm(nowMs: Long = System.currentTimeMillis(), zone: ZoneId = ZoneId.systemDefault()): Long =
    Instant.ofEpochMilli(nowMs)
        .atZone(zone)
        .toLocalDate()
        .plusDays(1)
        .atTime(9, 0)
        .atZone(zone)
        .toInstant()
        .toEpochMilli()

enum class BotItemDraftError {
    TITLE_REQUIRED,
    TITLE_TOO_LONG,
    DETAIL_TOO_LONG,
    COMMENT_REQUIRED,
    COMMENT_TOO_LONG,
}

fun validateBotItemTitle(title: String): BotItemDraftError? {
    val trimmed = title.trim()
    if (trimmed.isEmpty()) return BotItemDraftError.TITLE_REQUIRED
    if (trimmed.length > BOT_ITEM_TITLE_MAX_LENGTH) return BotItemDraftError.TITLE_TOO_LONG
    return null
}

fun validateBotItemDetail(detail: String): BotItemDraftError? =
    if (detail.length > BOT_ITEM_DETAIL_MAX_LENGTH) BotItemDraftError.DETAIL_TOO_LONG else null

fun validateBotItemComment(text: String): BotItemDraftError? {
    val trimmed = text.trim()
    if (trimmed.isEmpty()) return BotItemDraftError.COMMENT_REQUIRED
    if (trimmed.length > BOT_ITEM_COMMENT_MAX_LENGTH) return BotItemDraftError.COMMENT_TOO_LONG
    return null
}

enum class BotWorkerActivity {
    BUSY,
    IDLE,
    STOPPED,
}

fun botWorkerActivity(worker: BotWorker): BotWorkerActivity = when {
    !worker.active -> BotWorkerActivity.STOPPED
    worker.thinking -> BotWorkerActivity.BUSY
    else -> BotWorkerActivity.IDLE
}
