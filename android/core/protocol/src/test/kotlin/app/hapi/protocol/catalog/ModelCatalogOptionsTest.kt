package app.hapi.protocol.catalog

import app.hapi.protocol.wire.ClaudeModelSummary
import app.hapi.protocol.wire.DshModelSummary
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The picker rows of a list the hub's model catalog answered, as the web
 * builds them (`web/src/components/AssistantChat/modelOptions.ts`
 * `buildDshCatalogPickerOptions`): grouped by gateway, the unreachable rows
 * greyed out with the hub's code, the session's row marked. Names are made up.
 */
class ModelCatalogOptionsTest {

    private val home = DshModelSummary(
        modelId = """["hapi-11111111","made-up-model"]""", name = "Made-up",
        sourceId = "src_aaaaaaaa", sourceName = "gw-home", available = true,
    )
    private val away = DshModelSummary(
        modelId = """["hapi-22222222","made-up-model"]""", name = "Made-up",
        sourceId = "src_bbbbbbbb", sourceName = "gw-away", available = false, unavailableReason = "machine-offline",
    )
    private val awaySecond = DshModelSummary(
        modelId = """["hapi-22222222","made-up-small"]""", name = null,
        sourceId = "src_bbbbbbbb", sourceName = "gw-away", available = true,
    )

    @Test
    fun `a list the runner answered itself is Default and the flat rows`() {
        val options = ModelCatalog.dshModelOptions(listOf(home, away), catalogRevision = null, currentModel = away.modelId)!!
        assertEquals(
            listOf(
                CatalogOption(null, "Default"),
                CatalogOption(home.modelId, "Made-up"),
                CatalogOption(away.modelId, "Made-up"),
            ),
            options,
        )
        assertTrue(options.all { it.enabled })
        assertTrue(options.none { it.isCurrent })
    }

    @Test
    fun `a list from the catalog groups rows by gateway and greys out the unreachable ones with the hub's code`() {
        val options = ModelCatalog.dshModelOptions(listOf(home, away, awaySecond), catalogRevision = 7, currentModel = null)!!
        assertEquals(listOf(null, home.modelId, away.modelId, awaySecond.modelId), options.map { it.value })
        assertEquals(listOf("Default", "Made-up", "Made-up", awaySecond.modelId), options.map { it.label })
        assertEquals(listOf(null, "gw-home", "gw-away", "gw-away"), options.map { it.group })
        assertEquals(listOf(true, true, false, true), options.map { it.enabled })
        assertEquals(listOf(null, null, "machine-offline", null), options.map { it.unavailableReason })
        assertEquals(listOf(null, "src_aaaaaaaa", "src_bbbbbbbb", "src_bbbbbbbb"), options.map { it.sourceId })
    }

    @Test
    fun `the hub's own mark of the session's row is kept`() {
        val marked = awaySecond.copy(isCurrent = true)
        val options = ModelCatalog.dshModelOptions(listOf(home, away, marked), catalogRevision = 7, currentModel = "something-else")!!
        assertEquals(listOf(false, false, false, true), options.map { it.isCurrent })
    }

    @Test
    fun `the session's own value names its row first, whatever the hub marked when the list was read`() {
        // The list was read with the session on `home`; the session then moved to `away` (the app reads once per screen).
        val readOnce = listOf(home.copy(isCurrent = true), away)
        assertEquals(listOf(false, false, true), ModelCatalog.dshModelOptions(readOnce, catalogRevision = 7, currentModel = away.modelId)!!.map { it.isCurrent })
        // Back to Default: the Default row is the session's; the row the hub marked is not any more.
        assertEquals(listOf(true, false, false), ModelCatalog.dshModelOptions(readOnce, catalogRevision = 7, currentModel = null)!!.map { it.isCurrent })
        assertEquals(listOf(true, false, false), ModelCatalog.dshModelOptions(readOnce, catalogRevision = 7, currentModel = "default")!!.map { it.isCurrent })
        // Two rows the hub marked alike (same-named models on two routes of the machine's own): the value picks one.
        val twin = away.copy(modelId = """["hapi-33333333","made-up-model"]""", name = "Made-up", isCurrent = true)
        assertEquals(
            listOf(false, false, false, true),
            ModelCatalog.dshModelOptions(listOf(home.copy(isCurrent = true), away, twin), catalogRevision = 7, currentModel = twin.modelId)!!.map { it.isCurrent },
        )
        // An alias-like value no row has changes nothing: the hub's mark still decides (below).
    }

    @Test
    fun `the hub's mark still stands when the session's value names no row`() {
        // The stored value is under a route the list no longer uses: only the hub's mark knows the row, and no row of its own is added.
        val marked = away.copy(isCurrent = true)
        val options = ModelCatalog.dshModelOptions(
            listOf(home, marked), catalogRevision = 7, currentModel = """["deepseek-official","made-up-model"]""",
        )!!
        assertEquals(listOf(false, false, true), options.map { it.isCurrent })
        assertEquals(listOf(null, home.modelId, away.modelId), options.map { it.value })
    }

    @Test
    fun `without the hub's mark the session's value names the row`() {
        val options = ModelCatalog.dshModelOptions(listOf(home, away, awaySecond), catalogRevision = 7, currentModel = away.modelId)!!
        assertEquals(listOf(false, false, true, false), options.map { it.isCurrent })
        // The greyed row is still where the session is: marked, and not pickable.
        assertFalse(options[2].enabled)
    }

    @Test
    fun `a value under a route the list no longer uses is found through the session's gateway`() {
        val stored = """["deepseek-official","made-up-small"]"""
        val options = ModelCatalog.dshModelOptions(
            listOf(home, away, awaySecond), catalogRevision = 7, currentModel = stored, currentSourceId = "src_bbbbbbbb",
        )!!
        assertEquals(listOf(false, false, false, true), options.map { it.isCurrent })
        // Without the gateway it is a model no row lists: a row of its own under Default.
        val unowned = ModelCatalog.dshModelOptions(
            listOf(home, away, awaySecond), catalogRevision = 7, currentModel = stored, currentSourceId = null,
        )!!
        assertEquals(listOf(null, stored, home.modelId, away.modelId, awaySecond.modelId), unowned.map { it.value })
        assertEquals(listOf(false, true, false, false, false), unowned.map { it.isCurrent })
        assertEquals("made-up-small", unowned[1].label)
    }

    @Test
    fun `a session on a model no row lists keeps a row of its own under Default`() {
        val options = ModelCatalog.dshModelOptions(listOf(home), catalogRevision = 7, currentModel = "made-up-gone")!!
        assertEquals(listOf(null, "made-up-gone", home.modelId), options.map { it.value })
        assertEquals(listOf(false, true, false), options.map { it.isCurrent })
        assertTrue(options.all { it.enabled })
    }

    @Test
    fun `a session on the default model marks Default`() {
        val options = ModelCatalog.dshModelOptions(listOf(home), catalogRevision = 7, currentModel = "default")!!
        assertEquals(listOf(true, false), options.map { it.isCurrent })
    }

    @Test
    fun `an empty list is no list`() {
        assertNull(ModelCatalog.dshModelOptions(emptyList(), catalogRevision = 7, currentModel = null))
        assertNull(ModelCatalog.dshModelOptions(emptyList(), catalogRevision = null, currentModel = null))
    }

    // --------------------------------------------------------------- claude --

    private val claudeDefault = ClaudeModelSummary(value = "default", displayName = "Made-up Default")
    private val claudeBig = ClaudeModelSummary(
        value = "src_aaaaaaaa:made-up-big", displayName = "Made-up Big",
        sourceId = "src_aaaaaaaa", sourceName = "gw-home", available = true,
    )
    private val claudeSmall = ClaudeModelSummary(
        value = "src_bbbbbbbb:made-up-small[1m]", displayName = "Made-up Small",
        sourceId = "src_bbbbbbbb", sourceName = "gw-away", available = false, unavailableReason = "machine-old-runner",
    )
    private val claudeList = listOf(claudeDefault, claudeBig, claudeSmall)

    @Test
    fun `until the hub's catalog answers a claude session keeps its built-in list`() {
        assertEquals(ModelCatalog.claudeModelOptions("opus"), ModelCatalog.claudeCatalogModelOptions(claudeList, catalogRevision = null, currentModel = "opus"))
        assertEquals(ModelCatalog.claudeModelOptions("opus"), ModelCatalog.claudeCatalogModelOptions(emptyList(), catalogRevision = 3, currentModel = "opus"))
    }

    @Test
    fun `a claude list from the catalog replaces the aliases, names each row's gateway and greys out the unreachable ones`() {
        val options = ModelCatalog.claudeCatalogModelOptions(claudeList, catalogRevision = 3, currentModel = null)
        assertEquals(listOf(null, "src_aaaaaaaa:made-up-big", "src_bbbbbbbb:made-up-small[1m]"), options.map { it.value })
        assertEquals(listOf("Made-up Default", "Made-up Big", "Made-up Small"), options.map { it.label })
        assertEquals(listOf(null, "gw-home", "gw-away"), options.map { it.group })
        assertEquals(listOf(null, "src_aaaaaaaa", "src_bbbbbbbb"), options.map { it.sourceId })
        assertEquals(listOf(true, true, false), options.map { it.enabled })
        assertEquals(listOf(null, null, "machine-old-runner"), options.map { it.unavailableReason })
        assertTrue(options.none { it.value in ClaudeModels.PRESETS }, "the aliases are listed: $options")
        // No model named: Default is where the session is.
        assertEquals(listOf(true, false, false), options.map { it.isCurrent })
        // "Default" is named after the model the machine's own gateway starts on.
        assertEquals("Made-up Default", options[0].label)
        assertEquals("Default", ModelCatalog.claudeCatalogModelOptions(claudeList - claudeDefault, catalogRevision = 3, currentModel = null)[0].label)
    }

    @Test
    fun `the session's claude row is found by its value, by its gateway, or kept as a row of its own`() {
        fun current(model: String, sourceId: String? = null) =
            ModelCatalog.claudeCatalogModelOptions(claudeList, catalogRevision = 3, currentModel = model, currentSourceId = sourceId).map { it.isCurrent }
        // By value.
        assertEquals(listOf(false, false, true), current(claudeSmall.value))
        // A bare model id with the session's gateway: the qualified value, else that gateway's row of the model.
        assertEquals(listOf(false, true, false), current("made-up-big", "src_aaaaaaaa"))
        assertEquals(listOf(false, false, true), current("made-up-small", "src_bbbbbbbb"))
        // Without the gateway: the first row of that model, the `[1m]` suffix aside.
        assertEquals(listOf(false, true, false), current("made-up-big"))
        assertEquals(listOf(false, false, true), current("made-up-small"))
        // An alias names no row: it keeps a row of its own under Default and stays selectable.
        val alias = ModelCatalog.claudeCatalogModelOptions(claudeList, catalogRevision = 3, currentModel = "opus")
        assertEquals(listOf(null, "opus", claudeBig.value, claudeSmall.value), alias.map { it.value })
        assertEquals(listOf("Made-up Default", "Opus", "Made-up Big", "Made-up Small"), alias.map { it.label })
        assertEquals(listOf(false, true, false, false), alias.map { it.isCurrent })
        assertTrue(alias[1].enabled)
        // A catalog value the list does not have (unticked elsewhere): kept with its gateway, named by its model.
        val gone = ModelCatalog.claudeCatalogModelOptions(claudeList, catalogRevision = 3, currentModel = "src_cccccccc:made-up-gone")
        assertEquals(CatalogOption("src_cccccccc:made-up-gone", "made-up-gone", isCurrent = true), gone[1])
        // A bare id the list does not have, on a known gateway: the row carries the gateway in its value.
        val bare = ModelCatalog.claudeCatalogModelOptions(claudeList, catalogRevision = 3, currentModel = "made-up-gone", currentSourceId = "src_cccccccc")
        assertEquals("src_cccccccc:made-up-gone", bare[1].value)
        assertEquals("made-up-gone", bare[1].label)
    }

    @Test
    fun `a session on the default model has Default marked, whatever else the hub marked`() {
        assertEquals(listOf(true, false, false), ModelCatalog.claudeCatalogModelOptions(claudeList, catalogRevision = 3, currentModel = "default").map { it.isCurrent })
        // A hub that marked a row while the session is on another model (a list answered without the session
        // to compare with): the session's value decides, and one row only is marked.
        val marked = listOf(claudeBig, claudeSmall.copy(isCurrent = true))
        assertEquals(listOf(false, true, false), ModelCatalog.claudeCatalogModelOptions(marked, catalogRevision = 3, currentModel = claudeBig.value).map { it.isCurrent })
    }

    @Test
    fun `a claude catalog value is a source id, a colon and the model`() {
        assertEquals("src_aaaaaaaa:made-up-big", ModelCatalog.claudeCatalogValue("src_aaaaaaaa", "made-up-big"))
        assertEquals("src_aaaaaaaa" to "made-up-big", ModelCatalog.parseClaudeCatalogValue("src_aaaaaaaa:made-up-big"))
        assertEquals("src_0a1b2c3d" to "made:up", ModelCatalog.parseClaudeCatalogValue("src_0a1b2c3d:made:up"))
        for (other in listOf("opus", "made-up-big", "src_aaaaaaaa:", "SRC_AAAAAAAA:x", "src_AAAAAAAA:x", "src_aaaaaaa:x", "src_aaaaaaaa9:x", "src_aaaaaaaa", "xsrc_aaaaaaaa:y")) {
            assertNull(ModelCatalog.parseClaudeCatalogValue(other), other)
        }
    }

    @Test
    fun `the 1m suffix is not part of the model`() {
        assertEquals("made-up-small", ModelCatalog.stripClaude1mSuffix("made-up-small[1m]"))
        assertEquals("made-up-small", ModelCatalog.stripClaude1mSuffix("made-up-small[1M]"))
        assertEquals("", ModelCatalog.stripClaude1mSuffix("[1m]"))
        assertEquals("made-up-small", ModelCatalog.stripClaude1mSuffix("made-up-small"))
        assertEquals("made-up[1m]-small", ModelCatalog.stripClaude1mSuffix("made-up[1m]-small"))
    }

    @Test
    fun `a dsh value is the route and the model of a two-string tuple`() {
        assertEquals("deepseek-official" to "made-up-model", ModelCatalog.parseDshModelValue("""["deepseek-official","made-up-model"]"""))
        assertNull(ModelCatalog.parseDshModelValue("""["only-one"]"""))
        assertNull(ModelCatalog.parseDshModelValue("""["a","b","c"]"""))
        assertNull(ModelCatalog.parseDshModelValue("""["a",1]"""))
        assertNull(ModelCatalog.parseDshModelValue("""["","b"]"""))
        assertNull(ModelCatalog.parseDshModelValue("made-up-model"))
        assertNull(ModelCatalog.parseDshModelValue("not json"))
    }
}
