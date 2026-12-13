package app.hapi.companion.feature.settings

import kotlin.test.Test
import kotlin.test.assertEquals

class ComposerToolbarLayoutTest {

    @Test
    fun `normalize preserves order and appends missing defaults`() {
        val layout = ComposerToolbarLayout.normalize(
            mode = ComposerToolbarLayoutMode.SPLIT,
            rawLeft = listOf(ComposerToolbarItemId.SETTINGS),
            rawRight = listOf(ComposerToolbarItemId.ABORT, ComposerToolbarItemId.SETTINGS),
            rawHidden = listOf(ComposerToolbarItemId.SCHEDULE),
        )
        assertEquals(ComposerToolbarLayoutMode.SPLIT, layout.mode)
        assertEquals(
            listOf(
                ComposerToolbarItemId.SETTINGS,
                ComposerToolbarItemId.ATTACHMENT,
                ComposerToolbarItemId.EXPAND,
                ComposerToolbarItemId.TERMINAL,
                ComposerToolbarItemId.SCRATCHLIST,
            ),
            layout.left,
        )
        assertEquals(listOf(ComposerToolbarItemId.ABORT), layout.right)
        // The P6r actions are native but start out of the row: a stored layout gets them in the hidden
        // tools, where the settings page lists them and one tap moves one into the row.
        assertEquals(
            listOf(
                ComposerToolbarItemId.SCHEDULE,
                ComposerToolbarItemId.MODEL,
                ComposerToolbarItemId.FAST,
                ComposerToolbarItemId.EFFORT,
                ComposerToolbarItemId.VOICE_MIC,
            ),
            layout.hidden,
        )
    }

    @Test
    fun `the default row has expand between settings and scratchlist`() {
        assertEquals(
            listOf(
                ComposerToolbarItemId.ATTACHMENT,
                ComposerToolbarItemId.SETTINGS,
                ComposerToolbarItemId.EXPAND,
                ComposerToolbarItemId.TERMINAL,
                ComposerToolbarItemId.SCRATCHLIST,
                ComposerToolbarItemId.SCHEDULE,
                ComposerToolbarItemId.ABORT,
            ),
            ComposerToolbarLayout.DEFAULT.visibleLeftItems(),
        )
        assertEquals("expand", ComposerToolbarItemId.EXPAND.storageKey)
        assertEquals(ComposerToolbarItemId.EXPAND, ComposerToolbarItemId.fromStorageKey("expand"))
    }

    @Test
    fun `the terminal item is the web's id and is appended to a layout stored before it`() {
        assertEquals("terminal", ComposerToolbarItemId.TERMINAL.storageKey)
        assertEquals(ComposerToolbarItemId.TERMINAL, ComposerToolbarItemId.fromStorageKey("terminal"))
        // What this client wrote in P6i: attachment, settings, expand, scratchlist, schedule, abort.
        val legacy = """{"mode":"left","left":["attachment","settings","expand","scratchlist","schedule","abort"],"right":[],"hidden":[]}"""
        val layout = ComposerToolbarLayout.decodeJson(legacy)
        assertEquals(
            listOf(
                ComposerToolbarItemId.ATTACHMENT,
                ComposerToolbarItemId.SETTINGS,
                ComposerToolbarItemId.EXPAND,
                ComposerToolbarItemId.SCRATCHLIST,
                ComposerToolbarItemId.SCHEDULE,
                ComposerToolbarItemId.ABORT,
                // Appended at the end, as the Web's normalize appends an item it has never seen.
                ComposerToolbarItemId.TERMINAL,
            ),
            layout.left,
        )
        assertEquals(ComposerToolbarLayout.DEFAULT_HIDDEN, layout.hidden)
        assertEquals(ComposerToolbarGroup.LEFT, layout.groupOf(ComposerToolbarItemId.TERMINAL))
        // And it round-trips as a native item from then on.
        val moved = layout.moveItem(ComposerToolbarItemId.TERMINAL, ComposerToolbarGroup.RIGHT)
        assertEquals(moved, ComposerToolbarLayout.decodeJson(moved.encodeJson()))
        assertEquals(listOf(ComposerToolbarItemId.TERMINAL), moved.right)
    }

    @Test
    fun `a web layout that has the terminal item imports it without a residual copy`() {
        // The Web's own stored layout: `terminal` sits after its model/effort
        // pickers — all of them native now (P6r made `model`, `fast`, `effort`
        // and `voiceMic` real items), so the Web's order imports as it stands.
        val web = """{"mode":"split","left":["attachment","fast","model","settings"],"right":["expand","effort"],"hidden":["terminal","abort"]}"""
        val layout = SettingsBackupValueCodecs.decodeToolbar(web)
        assertEquals(ComposerToolbarItemId.TERMINAL, layout.hidden.first())
        assertEquals(
            listOf(
                ComposerToolbarItemId.ATTACHMENT,
                ComposerToolbarItemId.FAST,
                ComposerToolbarItemId.MODEL,
                ComposerToolbarItemId.SETTINGS,
                // The two the Web layout does not name are appended, as any missing row item is.
                ComposerToolbarItemId.SCRATCHLIST,
                ComposerToolbarItemId.SCHEDULE,
            ),
            layout.left,
            "the Web's own order, kept, with what it does not name appended",
        )
        assertEquals(
            listOf(ComposerToolbarItemId.EXPAND, ComposerToolbarItemId.EFFORT),
            layout.right,
        )
        // Nothing of it is opaque any more: these are the client's own items.
        assertEquals(null, SettingsBackupValueCodecs.toolbarResidual(web))
        // And a layout whose only leftovers are what this client still cannot draw keeps those
        // (`switch`), writing no native item twice.
        val switched = web.replace("\"abort\"", "\"abort\",\"switch\"")
        val switchedLayout = SettingsBackupValueCodecs.decodeToolbar(switched)
        val residual = SettingsBackupValueCodecs.toolbarResidual(switched)!!
        assertEquals(true, residual.contains("\"switch\""))
        val exported = SettingsBackupValueCodecs.encodeToolbar(switchedLayout, residual)!!
        assertEquals(1, exported.split("switch").size - 1, "switch is written once")
        assertEquals(1, exported.split("terminal").size - 1, "terminal is written once")
    }

    @Test
    fun `the four P6r actions are native items under the web's ids`() {
        assertEquals("model", ComposerToolbarItemId.MODEL.storageKey)
        assertEquals("fast", ComposerToolbarItemId.FAST.storageKey)
        assertEquals("effort", ComposerToolbarItemId.EFFORT.storageKey)
        assertEquals("voiceMic", ComposerToolbarItemId.VOICE_MIC.storageKey)
        assertEquals(ComposerToolbarItemId.MODEL, ComposerToolbarItemId.fromStorageKey("model"))
        assertEquals(ComposerToolbarItemId.FAST, ComposerToolbarItemId.fromStorageKey("fast"))
        assertEquals(ComposerToolbarItemId.EFFORT, ComposerToolbarItemId.fromStorageKey("effort"))
        assertEquals(ComposerToolbarItemId.VOICE_MIC, ComposerToolbarItemId.fromStorageKey("voiceMic"))
        // The one Web item this client still has no button for is not one of them.
        assertEquals(null, ComposerToolbarItemId.fromStorageKey("switch"))
        // Every placeable action the editor lists: the row's own, then the hidden four.
        assertEquals(11, ComposerToolbarLayout.ALL_ITEMS.size)
        // A fresh layout keeps the shipped row as it was, with the four out of it.
        assertEquals(ComposerToolbarLayout.DEFAULT_LEFT, ComposerToolbarLayout.DEFAULT.visibleLeftItems())
        assertEquals(ComposerToolbarLayout.DEFAULT_HIDDEN, ComposerToolbarLayout.DEFAULT.hidden)
    }

    @Test
    fun `fast lands beside the model a stored layout already places`() {
        // A layout the Web wrote with a model pill and no fast switch (an older Web, a hand-written row).
        val legacy = """{"mode":"left","left":["attachment","model","settings","terminal"],"right":[],"hidden":[]}"""
        val layout = ComposerToolbarLayout.decodeJson(legacy)
        assertEquals(
            listOf(
                ComposerToolbarItemId.ATTACHMENT,
                ComposerToolbarItemId.MODEL,
                // The Web's own rule: `fast` goes right after the model it switches.
                ComposerToolbarItemId.FAST,
                ComposerToolbarItemId.SETTINGS,
                ComposerToolbarItemId.TERMINAL,
                ComposerToolbarItemId.EXPAND,
                ComposerToolbarItemId.SCRATCHLIST,
                ComposerToolbarItemId.SCHEDULE,
                ComposerToolbarItemId.ABORT,
            ),
            layout.left,
        )
        assertEquals(
            listOf(ComposerToolbarItemId.EFFORT, ComposerToolbarItemId.VOICE_MIC),
            layout.hidden,
        )
    }

    @Test
    fun `a layout stored before expand existed gets the item appended`() {
        // What the client wrote before P6i: no `expand` anywhere.
        val legacy = """{"mode":"left","left":["attachment","settings","scratchlist","schedule","abort"],"right":[],"hidden":[]}"""
        val layout = ComposerToolbarLayout.decodeJson(legacy)
        assertEquals(
            listOf(
                ComposerToolbarItemId.ATTACHMENT,
                ComposerToolbarItemId.SETTINGS,
                ComposerToolbarItemId.SCRATCHLIST,
                ComposerToolbarItemId.SCHEDULE,
                ComposerToolbarItemId.ABORT,
                // Appended in the default row's order, as the Web's normalize appends an
                // item its stored layout lacks — P6i's expand, then P6l's terminal.
                ComposerToolbarItemId.EXPAND,
                ComposerToolbarItemId.TERMINAL,
            ),
            layout.left,
        )
        assertEquals(ComposerToolbarGroup.LEFT, layout.groupOf(ComposerToolbarItemId.EXPAND))
        // And it round-trips as part of the layout from then on, so a Web/client
        // hand-off keeps it where the operator moved it.
        val moved = layout.moveItem(ComposerToolbarItemId.EXPAND, ComposerToolbarGroup.RIGHT)
        assertEquals(moved, ComposerToolbarLayout.decodeJson(moved.encodeJson()))
        assertEquals(listOf(ComposerToolbarItemId.EXPAND), moved.right)
    }

    @Test
    fun `an expanded-layout backup keeps the expand item native`() {
        // The Web's stored layout: `expand` sits third, as its default row has it.
        val web = """{"mode":"left","left":["attachment","settings","expand","scratchlist","schedule","abort"],"right":[],"hidden":[]}"""
        val layout = ComposerToolbarLayout.decodeJson(web)
        assertEquals(ComposerToolbarItemId.EXPAND, layout.left[2])
        // Nothing about it is left over as an opaque Web-only item any more.
        assertEquals(null, SettingsBackupValueCodecs.toolbarResidual(web))
        assertEquals(layout, SettingsBackupValueCodecs.decodeToolbar(web))
    }

    @Test
    fun `json round trip and moveItem update group cleanly`() {
        val moved = ComposerToolbarLayout.DEFAULT
            .copy(mode = ComposerToolbarLayoutMode.SPLIT)
            .moveItem(ComposerToolbarItemId.ABORT, ComposerToolbarGroup.RIGHT)
            .moveItem(ComposerToolbarItemId.SCHEDULE, ComposerToolbarGroup.HIDDEN)

        val decoded = ComposerToolbarLayout.decodeJson(moved.encodeJson())
        assertEquals(moved, decoded)
        assertEquals(ComposerToolbarGroup.RIGHT, decoded.groupOf(ComposerToolbarItemId.ABORT))
        assertEquals(ComposerToolbarGroup.HIDDEN, decoded.groupOf(ComposerToolbarItemId.SCHEDULE))
    }

    @Test
    fun `a single toolbar can reorder across the split boundary`() {
        val settings = ComposerToolbarItemId.SETTINGS
        val abort = ComposerToolbarItemId.ABORT
        val layout = ComposerToolbarLayout.DEFAULT.moveItem(abort, ComposerToolbarGroup.RIGHT)
        val lastIndex = layout.left.lastIndex
        val reordered = layout.moveByOffset(abort, -1)
        assertEquals(layout.left.take(lastIndex) + abort, reordered.left)
        assertEquals(listOf(layout.left.last()), reordered.right)
        assertEquals(layout, reordered.moveByOffset(abort, 1))
        assertEquals(layout, layout.moveByOffset(abort, 1))
        assertEquals(layout, layout.moveByOffset(settings, 0))
    }

    @Test
    fun `split and hidden items only reorder within their group`() {
        val abort = ComposerToolbarItemId.ABORT
        val schedule = ComposerToolbarItemId.SCHEDULE
        val scratchlist = ComposerToolbarItemId.SCRATCHLIST
        val layout = ComposerToolbarLayout.DEFAULT.copy(mode = ComposerToolbarLayoutMode.SPLIT)
            .moveItem(abort, ComposerToolbarGroup.RIGHT)
            .moveItem(schedule, ComposerToolbarGroup.HIDDEN)
            .moveItem(scratchlist, ComposerToolbarGroup.HIDDEN)

        assertEquals(layout, layout.moveByOffset(abort, -1))
        val reordered = layout.moveByOffset(scratchlist, -1)
        // The hidden group is its own order: the four the row never had, then the two tools just hidden,
        // which swap places and nothing else.
        assertEquals(
            listOf(
                ComposerToolbarItemId.MODEL,
                ComposerToolbarItemId.FAST,
                ComposerToolbarItemId.EFFORT,
                ComposerToolbarItemId.VOICE_MIC,
                scratchlist,
                schedule,
            ),
            reordered.hidden,
        )
        assertEquals(layout.left, reordered.left)
        assertEquals(layout.right, reordered.right)
    }
}
