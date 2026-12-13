package app.hapi.companion.feature.settings

import app.hapi.protocol.wire.HapiJson
import kotlinx.serialization.Serializable

/**
 * Android composer toolbar layout customization (twin of web
 * `web/src/hooks/useComposerToolbarLayout.ts`, storage key
 * `hapi-composer-toolbar-layout`).
 */
enum class ComposerToolbarItemId(val storageKey: String) {
    ATTACHMENT("attachment"),
    SETTINGS("settings"),

    /**
     * Expand the composer into the full-screen editor, and back (web
     * `ComposerExpandButton`, `ComposerButtons.tsx:291-316`; the strip it
     * grows into is `HappyComposer.tsx:2653-2668`). A layout stored before
     * this item existed gets it appended by [ComposerToolbarLayout.normalize],
     * the way the web's own normalize appends an item it has never seen.
     */
    EXPAND("expand"),

    /**
     * The session's interactive terminal (web `TerminalButton`,
     * `ComposerButtons.tsx:1016-1030`; the item id is `terminal` in
     * `useComposerToolbarLayout.ts:3-38`). The web has had the id all along —
     * the client only gained the button now, so a layout stored before this
     * item existed gets it appended by [ComposerToolbarLayout.normalize].
     */
    TERMINAL("terminal"),

    /**
     * The model pill (web `ComposerButtons.tsx:966-989`, the layout's `model`
     * item): the session's current model, and a way into the rows that change
     * it (the settings sheet). Web's order puts it after `fast`; this client
     * gained it in P6r, so [ComposerToolbarLayout.normalize] files it with the
     * items that start out of the row — see [ComposerToolbarLayout.DEFAULT_HIDDEN].
     */
    MODEL("model"),

    /**
     * The fast-mode switch (web `ComposerButtons.tsx:937-965`, `misc.fastMode`
     * over the codex service tier): the same two states the settings sheet's
     * fast section posts, as one button.
     */
    FAST("fast"),

    /** The effort pill (web `ComposerButtons.tsx:991-1014`): the session's reasoning effort, tapping into the sheet's rows. */
    EFFORT("effort"),

    /**
     * The voice microphone (web `ComposerButtons.tsx:1050-1074`, shown only
     * while a voice session is connected): mutes and unmutes the take in
     * flight without leaving the conversation.
     */
    VOICE_MIC("voiceMic"),
    SCRATCHLIST("scratchlist"),
    SCHEDULE("schedule"),
    ABORT("abort");

    companion object {
        fun fromStorageKey(key: String): ComposerToolbarItemId? =
            entries.firstOrNull { it.storageKey == key }
    }
}

enum class ComposerToolbarLayoutMode(val storageKey: String) {
    LEFT("left"),
    CENTER("center"),
    RIGHT("right"),
    SPLIT("split");

    companion object {
        fun fromStorageKey(key: String?): ComposerToolbarLayoutMode =
            entries.firstOrNull { it.storageKey == key } ?: LEFT
    }
}

enum class ComposerToolbarGroup {
    LEFT,
    RIGHT,
    HIDDEN,
}

@Serializable
private data class WireComposerToolbarLayout(
    val mode: String = "left",
    val left: List<String> = emptyList(),
    val right: List<String> = emptyList(),
    val hidden: List<String> = emptyList(),
)

data class ComposerToolbarLayout(
    val mode: ComposerToolbarLayoutMode = ComposerToolbarLayoutMode.LEFT,
    val left: List<ComposerToolbarItemId> = DEFAULT_LEFT,
    val right: List<ComposerToolbarItemId> = emptyList(),
    val hidden: List<ComposerToolbarItemId> = DEFAULT_HIDDEN,
) {
    fun groupOf(item: ComposerToolbarItemId): ComposerToolbarGroup = when (item) {
        in left -> ComposerToolbarGroup.LEFT
        in right -> ComposerToolbarGroup.RIGHT
        else -> ComposerToolbarGroup.HIDDEN
    }

    /** Normalized order of visible items when mode != SPLIT, or left + spacer + right in SPLIT. */
    fun visibleLeftItems(): List<ComposerToolbarItemId> =
        if (mode == ComposerToolbarLayoutMode.SPLIT) left else left + right

    fun visibleRightItems(): List<ComposerToolbarItemId> =
        if (mode == ComposerToolbarLayoutMode.SPLIT) right else emptyList()

    fun moveItem(
        item: ComposerToolbarItemId,
        targetGroup: ComposerToolbarGroup,
        targetIndex: Int = Int.MAX_VALUE,
    ): ComposerToolbarLayout {
        val nextLeft = left.filter { it != item }.toMutableList()
        val nextRight = right.filter { it != item }.toMutableList()
        val nextHidden = hidden.filter { it != item }.toMutableList()
        val target = when (targetGroup) {
            ComposerToolbarGroup.LEFT -> nextLeft
            ComposerToolbarGroup.RIGHT -> nextRight
            ComposerToolbarGroup.HIDDEN -> nextHidden
        }
        target.add(targetIndex.coerceIn(0, target.size), item)
        return copy(left = nextLeft, right = nextRight, hidden = nextHidden)
    }

    /** In a single-row layout the two visible groups form one order. */
    fun orderFor(item: ComposerToolbarItemId): List<ComposerToolbarItemId> = when (groupOf(item)) {
        ComposerToolbarGroup.LEFT -> if (mode == ComposerToolbarLayoutMode.SPLIT) left else left + right
        ComposerToolbarGroup.RIGHT -> if (mode == ComposerToolbarLayoutMode.SPLIT) right else left + right
        ComposerToolbarGroup.HIDDEN -> hidden
    }

    fun moveByOffset(item: ComposerToolbarItemId, delta: Int): ComposerToolbarLayout {
        val order = orderFor(item)
        val index = order.indexOf(item)
        if (index < 0) return this
        val nextIndex = (index + delta).coerceIn(0, order.lastIndex)
        if (nextIndex == index) return this
        val group = groupOf(item)
        if (mode == ComposerToolbarLayoutMode.SPLIT || group == ComposerToolbarGroup.HIDDEN) {
            return moveItem(item, group, nextIndex)
        }
        val reordered = order.toMutableList().apply { add(nextIndex, removeAt(index)) }
        return copy(left = reordered.take(left.size), right = reordered.drop(left.size))
    }

    fun encodeJson(): String = HapiJson.encodeToString(
        WireComposerToolbarLayout.serializer(),
        WireComposerToolbarLayout(
            mode = mode.storageKey,
            left = left.map { it.storageKey },
            right = right.map { it.storageKey },
            hidden = hidden.map { it.storageKey },
        ),
    )

    companion object {
        /**
         * The web's order, minus the items this client has no button for:
         * attachment, session settings, expand, then the terminal (the web's
         * `terminal` sits after its model/effort pickers, which this client
         * had no button for until P6r — they are [DEFAULT_HIDDEN]), the two
         * that arrived later — scratchlist and schedule — and abort last.
         */
        val DEFAULT_LEFT = listOf(
            ComposerToolbarItemId.ATTACHMENT,
            ComposerToolbarItemId.SETTINGS,
            ComposerToolbarItemId.EXPAND,
            ComposerToolbarItemId.TERMINAL,
            ComposerToolbarItemId.SCRATCHLIST,
            ComposerToolbarItemId.SCHEDULE,
            ComposerToolbarItemId.ABORT,
        )

        /**
         * The items P6r made placeable — model, fast, effort, the voice
         * microphone — start out of the row.
         *
         * The web puts all four in its default row; its row scrolls sideways
         * (`overflow-x-auto`) and a 412dp phone's row does not, so four more
         * controls there would push the dictation button and the send block
         * off the card. They are real items all the same: the settings page
         * lists them under "Hidden" and moves them into the row in one tap,
         * and a Web layout that already has them keeps them where the Web put
         * them ([normalize] only files an item it has never seen).
         */
        val DEFAULT_HIDDEN = listOf(
            ComposerToolbarItemId.MODEL,
            ComposerToolbarItemId.FAST,
            ComposerToolbarItemId.EFFORT,
            ComposerToolbarItemId.VOICE_MIC,
        )

        /** Every placeable action, as the editor lists a row it has not placed yet. */
        val ALL_ITEMS: List<ComposerToolbarItemId> = DEFAULT_LEFT + DEFAULT_HIDDEN

        val DEFAULT = ComposerToolbarLayout()

        fun normalize(
            mode: ComposerToolbarLayoutMode,
            rawLeft: List<ComposerToolbarItemId>,
            rawRight: List<ComposerToolbarItemId>,
            rawHidden: List<ComposerToolbarItemId>,
        ): ComposerToolbarLayout {
            val seen = LinkedHashSet<ComposerToolbarItemId>()
            val left = rawLeft.filter { seen.add(it) }.toMutableList()
            val right = rawRight.filter { seen.add(it) }.toMutableList()
            val hidden = rawHidden.filter { seen.add(it) }.toMutableList()
            DEFAULT_LEFT.forEach { id ->
                if (seen.add(id)) left.add(id)
            }
            for (id in DEFAULT_HIDDEN) {
                if (!seen.add(id)) continue
                // The Web's own rule for `fast`: beside the model it switches,
                // then after the settings button that holds it, and the end of
                // the hidden tools when neither is placed (2026-12-11 web
                // `normalizeComposerToolbarLayout`).
                if (id == ComposerToolbarItemId.FAST) {
                    val modelInRight = right.contains(ComposerToolbarItemId.MODEL)
                    val modelInLeft = left.contains(ComposerToolbarItemId.MODEL)
                    if (modelInRight || modelInLeft) {
                        if (modelInRight) {
                            right.add(right.indexOf(ComposerToolbarItemId.MODEL) + 1, id)
                        } else {
                            left.add(left.indexOf(ComposerToolbarItemId.MODEL) + 1, id)
                        }
                        continue
                    }
                }
                hidden.add(id)
            }
            return ComposerToolbarLayout(mode = mode, left = left, right = right, hidden = hidden)
        }

        fun decodeJson(raw: String?): ComposerToolbarLayout {
            if (raw.isNullOrBlank()) return DEFAULT
            val wire = runCatching { HapiJson.decodeFromString(WireComposerToolbarLayout.serializer(), raw) }
                .getOrNull() ?: return DEFAULT
            return normalize(
                mode = ComposerToolbarLayoutMode.fromStorageKey(wire.mode),
                rawLeft = wire.left.mapNotNull(ComposerToolbarItemId::fromStorageKey),
                rawRight = wire.right.mapNotNull(ComposerToolbarItemId::fromStorageKey),
                rawHidden = wire.hidden.mapNotNull(ComposerToolbarItemId::fromStorageKey),
            )
        }
    }
}
