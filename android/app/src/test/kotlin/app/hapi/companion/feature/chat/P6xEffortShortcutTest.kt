package app.hapi.companion.feature.chat

import app.hapi.protocol.catalog.ModelCatalog
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * P6x D — the reasoning-effort keyboard shortcuts move through the flavor's
 * real ladder, not through one hardcoded list.
 *
 * The three shortcuts used to walk `low/medium/high/max` for every flavor,
 * which is literally nobody's set: codex tops out at `xhigh` and has no `max`,
 * dsh has no `medium` at all, hermes has eight levels, claude starts at `Auto`.
 * The ladder is now the session sheet's own rows — the same
 * `SessionConfigSections` preset functions the sheet draws — so the two can
 * never disagree about which levels exist, and a flavor whose rows come from a
 * catalog moves nothing until that catalog answers instead of posting a level
 * the agent does not have.
 */
class P6xEffortShortcutTest {

    private fun config(
        flavor: String,
        effort: String?,
        options: List<app.hapi.protocol.catalog.CatalogOption>?,
    ) = SessionConfigUi(
        flavor = flavor,
        active = true,
        controlledByUser = false,
        permissionMode = "default",
        permissionModes = emptyList(),
        model = "auto",
        modelOptions = null,
        modelOptionsLoading = false,
        effort = effort,
        effortOptions = options,
    )

    /**
     * What one press of [step] sends, through the same helper `ChatScreen` calls.
     * `"untouched"` means the press changed nothing.
     */
    private fun press(flavor: String, effort: String?, step: SessionConfigSections.EffortStep): Any? {
        val options = when (flavor) {
            "codex" -> SessionConfigSections.codexReasoningEffortOptions(effort, null)
            "dsh" -> SessionConfigSections.dshReasoningEffortOptions(effort)
            "hermes" -> SessionConfigSections.hermesReasoningEffortOptions(effort)
            "claude" -> ModelCatalog.claudeEffortOptions(effort)
            else -> null
        }
        var sent: Any? = UNTOUCHED
        applyEffortShortcut(config(flavor, effort, options), step) { sent = it }
        return sent
    }

    /** A press that sends nothing leaves this in place. */
    private val UNTOUCHED = Any()

    // --------------------------------------------------------------- codex --

    @Test
    fun `codex walks low medium high xhigh and its top is xhigh`() {
        val cycle = SessionConfigSections.EffortStep.CYCLE
        assertEquals("low", press("codex", null, cycle), "an unset codex session starts at the first concrete level")
        assertEquals("medium", press("codex", "low", cycle))
        assertEquals("high", press("codex", "medium", cycle))
        // The old list stopped at `max`, a level codex does not have.
        assertEquals("xhigh", press("codex", "high", cycle))
        // …and wraps to the bottom, never through the null "Default" row.
        assertEquals("low", press("codex", "xhigh", cycle))

        val increase = SessionConfigSections.EffortStep.INCREASE
        assertEquals("xhigh", press("codex", "high", increase))
        // The top is a wall: the press is consumed and nothing is posted, so the
        // session is never re-sent a level it already has.
        assertTrue(press("codex", "xhigh", increase) === UNTOUCHED, "the top level is a wall, not a wrap")
        // …and the bottom is the other wall.
        assertTrue(press("codex", "low", SessionConfigSections.EffortStep.DECREASE) === UNTOUCHED)
    }

    // ----------------------------------------------------------------- dsh --

    @Test
    fun `dsh has no medium and tops out at max`() {
        val options = SessionConfigSections.dshReasoningEffortOptions("high")
        val values = options.map { it.value }
        assertEquals(listOf(null, "off", "low", "high", "max"), values)
        assertFalse(values.contains("medium"), "dsh advertises no medium level: $values")

        val cycle = SessionConfigSections.EffortStep.CYCLE
        assertEquals("max", press("dsh", "high", cycle))
        // Cycling includes the Default row here: `max` → Default → `off`.
        assertEquals(null, press("dsh", "max", cycle))
        assertEquals("off", press("dsh", null, cycle))
        assertEquals("high", press("dsh", "low", SessionConfigSections.EffortStep.INCREASE))
    }

    // -------------------------------------------------------------- hermes --

    @Test
    fun `hermes walks its eight levels`() {
        val values = SessionConfigSections.hermesReasoningEffortOptions("medium").mapNotNull { it.value }
        assertEquals(listOf("none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"), values)
        assertEquals(8, values.size)

        assertEquals("minimal", press("hermes", "none", SessionConfigSections.EffortStep.CYCLE))
        // The top is a wall for increasing, and one step down is still a real level.
        assertTrue(press("hermes", "ultra", SessionConfigSections.EffortStep.INCREASE) === UNTOUCHED)
        assertEquals("max", press("hermes", "ultra", SessionConfigSections.EffortStep.DECREASE))
    }

    // -------------------------------------------------------------- claude --

    @Test
    fun `claude cycles through Auto and its own levels`() {
        val values = ModelCatalog.claudeEffortOptions("high").map { it.value }
        assertEquals(null, values.first(), "claude's ladder starts at Auto")
        assertTrue(values.contains("high"))
        // Auto is a stop on the way round, so cycling can clear the override.
        assertEquals(values[1], press("claude", null, SessionConfigSections.EffortStep.CYCLE))
        assertEquals(null, press("claude", values.last(), SessionConfigSections.EffortStep.CYCLE))
        // A stored level the rows were not built around is injected as a row of
        // its own (web `getClaudeComposerEffortOptions`), so it is a real stop on
        // the ladder: increasing from it lands on the level after it.
        assertEquals("low", press("claude", "unheard-of", SessionConfigSections.EffortStep.INCREASE))
    }

    // ------------------------------------------------------- not ready yet --

    @Test
    fun `a ladder that is not ready moves nothing instead of a hardcoded four`() {
        // opencode/grok/pi/cursor/copilot/kimi build their rows from a catalog:
        // until it answers there is no section and no level to post.
        for (flavor in listOf("opencode", "grok", "pi", "cursor", "copilot", "kimi")) {
            for (step in SessionConfigSections.EffortStep.values()) {
                var sent: Any? = UNTOUCHED
                applyEffortShortcut(config(flavor, "medium", null), step) { sent = it }
                assertTrue(sent === UNTOUCHED, "$flavor/$step must not invent a level")
            }
        }
        assertNull(
            SessionConfigSections.effortShortcutNext(
                config("opencode", "medium", null),
                SessionConfigSections.EffortStep.INCREASE,
            ),
        )
    }

    // ------------------------------------------------------------ the rule --

    @Test
    fun `the step rule is the web's getNextEffortOption`() {
        val options = listOf(
            app.hapi.protocol.catalog.CatalogOption(null, "Default"),
            app.hapi.protocol.catalog.CatalogOption("low", "Low"),
            app.hapi.protocol.catalog.CatalogOption("high", "High"),
        )
        val cycle = SessionConfigSections.EffortStep.CYCLE
        // Cycle: the list as drawn, Default included, wrapping.
        assertEquals(null, SessionConfigSections.nextEffortOption(options, "high", cycle, true)?.value)
        assertEquals("low", SessionConfigSections.nextEffortOption(options, null, cycle, true)?.value)
        // Cycle without the Default row: concrete levels only (codex's shape).
        assertEquals("low", SessionConfigSections.nextEffortOption(options, "high", cycle, false)?.value)
        // Up/down never land on Default, wherever it sits.
        assertEquals(
            "high",
            SessionConfigSections.nextEffortOption(options, "low", SessionConfigSections.EffortStep.INCREASE, true)?.value,
        )
        // An effort the ladder does not name counts as "before the first row".
        assertEquals(
            "low",
            SessionConfigSections.nextEffortOption(options, "elsewhere", SessionConfigSections.EffortStep.DECREASE, true)?.value,
        )
        assertEquals(
            "high",
            SessionConfigSections.nextEffortOption(options, "elsewhere", SessionConfigSections.EffortStep.INCREASE, true)?.value,
        )
        // One level is no ladder.
        val single = listOf(app.hapi.protocol.catalog.CatalogOption("low", "Low"))
        assertNull(SessionConfigSections.nextEffortOption(single, "low", cycle, true))
    }

    @Test
    fun `a press that would land where the session already is sends nothing`() {
        val config = config(
            flavor = "dsh",
            effort = "max",
            options = SessionConfigSections.dshReasoningEffortOptions("max"),
        )
        var sent: Any? = UNTOUCHED
        // At the top, increase is a no-op — and a no-op must not re-post `max`.
        applyEffortShortcut(config, SessionConfigSections.EffortStep.INCREASE) { sent = it }
        assertTrue(sent === UNTOUCHED)
    }
}
