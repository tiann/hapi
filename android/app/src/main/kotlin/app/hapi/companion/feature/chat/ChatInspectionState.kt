package app.hapi.companion.feature.chat

import androidx.compose.runtime.staticCompositionLocalOf
import app.hapi.companion.feature.chat.blocks.isPlanProposalTool
import app.hapi.companion.feature.chat.blocks.isTerminalToolCard
import app.hapi.protocol.chat.*
import java.lang.ref.WeakReference
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

internal data class Inspected<T>(val value: T, val stale: Boolean)

/** Screen-owned selection snapshots. Recycled rows never own an inspector or a payload Bundle. */
internal class ChatInspectionState {
    private class Index(
        val tools: Map<String, ToolCallBlock>,
        val groups: Map<String, ToolGroupBlock>,
        val messages: Map<String, UserTextBlock>,
    )

    private var currentBlocks = emptyList<VisibleChatBlock>()
    private var index: Index? = null
    private val savedTools = mutableMapOf<String, ToolCallBlock>()
    private val savedGroups = mutableMapOf<String, ToolGroupBlock>()
    private val savedMessages = mutableMapOf<String, UserTextBlock>()
    private var epoch: Long? = null
    private val mutableRevision = MutableStateFlow(0L)
    val revision = mutableRevision.asStateFlow()
    private val mutableReset = MutableStateFlow(0L)
    val reset = mutableReset.asStateFlow()

    @Synchronized fun update(blocks: List<VisibleChatBlock>, epoch: Long? = null) {
        // Reset and publication share the pipeline's ordering: a UI observer
        // cannot clear maps just after the new epoch has been published.
        if (epoch != null) {
            if (this.epoch != null && this.epoch != epoch) invalidate()
            this.epoch = epoch
        }
        // Loading/truncation status can publish another revision of the same
        // immutable projection. Readers still need that event, but the row index
        // is a property of the snapshot, not of its status revision.
        if (currentBlocks !== blocks) {
            currentBlocks = blocks
            index = null
        }
        // The thread itself cannot read inspection maps. Keep this update O(1) until
        // the reader opens details; retained selections still observe every new window.
        if (savedTools.isNotEmpty() || savedGroups.isNotEmpty() || savedMessages.isNotEmpty()) {
            val live = liveIndex()
            savedTools.entries.forEach { entry -> live.tools[entry.key]?.let(entry::setValue) }
            savedMessages.entries.forEach { entry -> live.messages[entry.key]?.let(entry::setValue) }
            savedGroups.entries.forEach { entry ->
                // A missing group keeps its membership, including during regrouping.
                val group = live.groups[entry.key] ?: entry.value
                var updated: MutableList<ToolCallBlock>? = null
                for ((position, tool) in group.tools.withIndex()) {
                    val latest = live.tools[tool.id] ?: tool
                    if (updated == null && latest !== tool) {
                        updated = ArrayList<ToolCallBlock>(group.tools.size).apply { addAll(group.tools.subList(0, position)) }
                    }
                    updated?.add(latest)
                }
                entry.setValue(updated?.let(group::withTools) ?: group)
            }
        }
        // Inspector readers also use the revision to refresh loading/status signals.
        mutableRevision.value++
    }

    /** Must be called while holding the inspection monitor. */
    private fun liveIndex(): Index {
        index?.let { return it }
        val tools = mutableMapOf<String, ToolCallBlock>()
        val groups = mutableMapOf<String, ToolGroupBlock>()
        val messages = mutableMapOf<String, UserTextBlock>()
        fun collect(block: VisibleChatBlock) {
            when (block) {
                is ToolCallBlock -> { tools[block.id] = block; block.children.forEach(::collect) }
                is ToolGroupBlock -> { groups[block.id] = block; block.tools.forEach(::collect) }
                is UserTextBlock -> messages[block.id] = block
                else -> Unit
            }
        }
        currentBlocks.forEach(::collect)
        return Index(tools, groups, messages).also { index = it }
    }

    @Synchronized fun tool(id: String): Inspected<ToolCallBlock>? {
        val live = liveIndex().tools[id]
        val value = live ?: savedTools[id] ?: savedGroups.values.firstNotNullOfOrNull { group -> group.tools.find { it.id == id } }
        return value?.let { Inspected(it, live == null) }
    }

    @Synchronized fun group(id: String): Inspected<ToolGroupBlock>? {
        val live = liveIndex().groups[id]
        return (live ?: savedGroups[id])?.let { Inspected(it, live == null) }
    }

    @Synchronized fun message(id: String): Inspected<UserTextBlock>? {
        val live = liveIndex().messages[id]
        return (live ?: savedMessages[id])?.let { Inspected(it, live == null) }
    }

    @Synchronized fun retainTool(id: String) { tool(id)?.value?.let { savedTools[id] = it } }
    @Synchronized fun retainGroup(id: String) { group(id)?.value?.let { savedGroups[id] = it } }
    @Synchronized fun retainMessage(id: String) { message(id)?.value?.let { savedMessages[id] = it } }

    @Synchronized fun clearSelections() {
        savedTools.clear(); savedGroups.clear(); savedMessages.clear()
    }

    @Synchronized fun invalidate() {
        clearSelections()
        currentBlocks = emptyList()
        index = null
        epoch = null
        mutableReset.value++
        mutableRevision.value++
    }
}

internal fun opensToolProcess(block: ToolCallBlock): Boolean =
    block.children.isNotEmpty() || isSubagentToolName(block.tool.name) || block.tool.name == "CodexAgent"

internal interface ChatInspectionActions {
    fun openTool(id: String)
    fun openGroup(id: String)
    fun openMessage(id: String)
}

internal val LocalChatInspection = staticCompositionLocalOf<ChatInspectionActions?> { null }

/** Protocol grouping remains authoritative. Only the conversation presentation omits payloads. */
internal class TranscriptProjection(
    private val onHeaderInputRebuilt: (() -> Unit)? = null,
) {
    private data class Entry(val key: Any, val block: VisibleChatBlock)
    private data class GroupKey(
        val createdAt: Long,
        val invokedAt: Long?,
        val firstId: String,
        val lastId: String,
        val summary: ToolGroupSummary,
        val activity: String?,
        val history: String,
        val needsOlderHistory: Boolean,
        val defaultOpen: Boolean,
        val presentationMode: String,
        val round: RoundSummary?,
        val members: List<ToolCallBlock>,
    )
    private data class GroupMember(
        val source: WeakReference<ChatToolCall>,
        val sourceInput: WeakReference<JsonObject>?,
        val projected: ToolCallBlock,
    )
    private var previous = emptyMap<String, Entry>()
    private var previousMembers = emptyMap<String, GroupMember>()

    // Plans stay inline in every mode; only detailed standalone terminal
    // cards retain their result. Full group/tool payloads live in inspection.
    private fun toolForTranscript(block: ToolCallBlock, detailedTerminal: Boolean): ChatToolCall =
        if (isPlanProposalTool(block.tool.name) || (detailedTerminal && isTerminalToolCard(block))) block.tool
        else if (block.tool.result == null) block.tool else block.tool.copy(result = null)

    // The header sees a compact projection of the immutable protocol JSON.
    // Keep command action arrays intact: their structured actions name some tool groups.
    private val headerInputKeys = setOf(
        "file_path", "path", "file", "filePath", "notebook_path", "pattern", "query", "command", "cmd",
        "command_actions", "commandActions",
    )
    private val headerInputLimit = 240

    private fun headerInput(obj: JsonObject): JsonObject? {
        onHeaderInputRebuilt?.invoke()
        val kept = LinkedHashMap<String, JsonElement>()
        for ((key, value) in obj) {
            if (key !in headerInputKeys) continue
            val short = when {
                value is JsonPrimitive && value.isString -> JsonPrimitive(value.content.take(headerInputLimit))
                value is JsonArray -> JsonArray(value.map { if (it is JsonPrimitive && it.isString) JsonPrimitive(it.content.take(headerInputLimit)) else it })
                value is JsonPrimitive -> value
                else -> continue // a nested object is no part of a title
            }
            kept[key] = short
        }
        return kept.takeIf { it.isNotEmpty() }?.let(::JsonObject)
    }

    private fun groupMember(member: ToolCallBlock, existing: GroupMember?): GroupMember {
        val tool = member.tool
        val old = existing?.projected
        val samePlacement = old != null && old.localId == member.localId &&
            old.createdAt == member.createdAt && old.invokedAt == member.invokedAt
        if (existing != null && samePlacement && existing.source.get() === tool) return existing
        val input = tool.input as? JsonObject
        val titleInput = when {
            input == null -> null
            existing?.sourceInput?.get() === input -> old?.tool?.input
            else -> headerInput(input)
        }
        val projectedTool = tool.copy(input = titleInput, result = null, permission = null)
        val projected = if (old != null && samePlacement && old.tool == projectedTool) old else ToolCallBlock(
            member.id, member.localId, member.createdAt, member.invokedAt,
            tool = projectedTool, children = emptyList(), meta = null,
        )
        // A transcript projection must not pin full inputs or output payloads after inspection drops them.
        return GroupMember(WeakReference(tool), input?.let(::WeakReference), projected)
    }

    fun project(blocks: List<VisibleChatBlock>, detailedTerminal: Boolean = false): List<VisibleChatBlock> {
        val next = HashMap<String, Entry>()
        val nextMembers = HashMap<String, GroupMember>()
        val result = blocks.map { block ->
            val key = when (block) {
                is ToolGroupBlock -> GroupKey(
                    block.createdAt, block.invokedAt, block.firstToolId, block.lastToolId,
                    block.summary, block.activityTitle, block.historyState, block.needsOlderHistory,
                    block.defaultOpen, block.presentationMode, block.roundSummary,
                    block.tools.map { member ->
                        groupMember(member, nextMembers[member.id] ?: previousMembers[member.id]).also {
                            nextMembers[member.id] = it
                        }.projected
                    },
                )
                is ToolCallBlock -> toolForTranscript(block, detailedTerminal)
                else -> block
            }
            val retained = previous[block.stableId]?.takeIf { it.key == key }
            val entry = retained ?: Entry(key, when (block) {
                is ToolGroupBlock -> block.withTools((key as GroupKey).members)
                is ToolCallBlock -> ToolCallBlock(block.id, block.localId, block.createdAt, block.invokedAt,
                    durationMs = block.durationMs, usage = block.usage, model = block.model,
                    roundSummary = block.roundSummary,
                    tool = key as ChatToolCall, children = emptyList(), meta = block.meta)
                else -> block
            })
            next[block.stableId] = entry
            entry.block
        }
        previous = next
        previousMembers = nextMembers
        return result
    }
}

private fun ToolGroupBlock.withTools(members: List<ToolCallBlock>) = ToolGroupBlock(
    id, createdAt, invokedAt, firstToolId, lastToolId, members, defaultOpen,
    historyState, needsOlderHistory, activityTitle, presentationMode,
    roundSummary, summary,
)
