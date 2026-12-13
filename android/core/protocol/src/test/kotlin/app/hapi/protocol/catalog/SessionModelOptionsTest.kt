package app.hapi.protocol.catalog

import app.hapi.protocol.wire.AgyModelSummary
import app.hapi.protocol.wire.CopilotModelSummary
import app.hapi.protocol.wire.KimiModelSummary
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/**
 * The session's agy / copilot / kimi pickers: `shared/src/agyModels.test.ts`
 * ported, and the option lists `SessionChat.tsx` builds for them.
 */
class SessionModelOptionsTest {

    private val presets = agyPresetCatalog(
        linkedMapOf(
            "gemini-3.7-flash-high" to "Gemini 3.7 Flash (High)",
            "gemini-3.7-flash-medium" to "Gemini 3.7 Flash (Medium)",
            "gemini-3.7-flash-low" to "Gemini 3.7 Flash (Low)",
            "gpt-oss-120b-medium" to "GPT-OSS 120B (Medium)",
        ),
    )

    @Test
    fun `splitAgyModelSelection separates native model variants including newer effort levels`() {
        AGY_EFFORT_LEVELS.forEach { effort ->
            assertEquals("gemini-4-argon" to effort, splitAgyModelSelection("gemini-4-argon-$effort"))
        }
        assertEquals("claude-opus-5-5" to "high", splitAgyModelSelection(" claude-opus-5-5-high "))
    }

    @Test
    fun `splitAgyModelSelection preserves base ids, thinking variants and custom model names`() {
        listOf("gemini-4-argon", "claude-opus-4-6-thinking", "custom-high", "provider/custom-low").forEach {
            assertEquals(it to null, splitAgyModelSelection(it))
        }
    }

    @Test
    fun `splitAgyModelSelection normalizes default selections to no explicit model`() {
        listOf(null, "", "  ", "auto", "default").forEach {
            assertEquals(null to null, splitAgyModelSelection(it))
        }
    }

    @Test
    fun `getAgyModelChoices groups available variants in catalog order and sorts only supported efforts`() {
        assertEquals(
            listOf(
                AgyModelChoice("gemini-4-argon", "Gemini 4 Argon", listOf("low", "high")),
                AgyModelChoice("claude-opus-5-5", "Claude Opus 5.5", listOf("xhigh", "max")),
            ),
            getAgyModelChoices(
                listOf(
                    AgyModelSummary("gemini-4-argon-high", "Gemini 4 Argon (High)"),
                    AgyModelSummary("claude-opus-5-5-max", "Claude Opus 5.5 (Max)"),
                    AgyModelSummary("gemini-4-argon-low", "Gemini 4 Argon (Low)"),
                    AgyModelSummary("gemini-4-argon-high", "Gemini 4 Argon (High)"),
                    AgyModelSummary("claude-opus-5-5-xhigh", "Claude Opus 5.5 (XHigh)"),
                ),
            ),
        )
    }

    @Test
    fun `getAgyModelChoices keeps single variants, thinking models and custom models unchanged`() {
        assertEquals(
            listOf(
                AgyModelChoice("gpt-oss-120b-medium", "GPT-OSS 120B (Medium)", emptyList()),
                AgyModelChoice("claude-opus-4-6-thinking", "Claude Opus 4.6 (Thinking)", emptyList()),
                AgyModelChoice("custom-high", "Custom (High)", emptyList()),
                AgyModelChoice("custom-low", "Custom (Low)", emptyList()),
            ),
            getAgyModelChoices(
                listOf(
                    AgyModelSummary("gpt-oss-120b-medium", "GPT-OSS 120B (Medium)"),
                    AgyModelSummary("gpt-oss-120b-medium", "GPT-OSS 120B (Medium)"),
                    AgyModelSummary("claude-opus-4-6-thinking", "Claude Opus 4.6 (Thinking)"),
                    AgyModelSummary("custom-high", "Custom (High)"),
                    AgyModelSummary("custom-low", "Custom (Low)"),
                ),
            ),
        )
    }

    @Test
    fun `getAgyModelChoices uses base ids as names when the catalog has no labels`() {
        assertEquals(
            listOf(
                AgyModelChoice("gemini-4-argon", "gemini-4-argon", listOf("medium", "high")),
                AgyModelChoice("custom", "custom", emptyList()),
            ),
            getAgyModelChoices(listOf(AgyModelSummary("gemini-4-argon-medium"), AgyModelSummary("gemini-4-argon-high"), AgyModelSummary("custom"))),
        )
        assertEquals(emptyList(), getAgyModelChoices(emptyList()))
    }

    @Test
    fun `the session selection reads the base model, the effort in force and the model's rows`() {
        val choices = getAgyModelChoices(presets)
        // A variant on record: its base is the current model, the variant's effort the one in force.
        val variant = agySessionSelection(choices, sessionModel = "gemini-3.7-flash-high", sessionEffort = null)
        assertEquals("gemini-3.7-flash", variant.currentModel)
        assertEquals("high", variant.currentEffort)
        assertEquals(listOf("low" to "Low", "medium" to "Medium", "high" to "High"), variant.effortOptions.map { it.value to it.label })

        // The session's own effort wins over the one its model string carries.
        assertEquals("low", agySessionSelection(choices, "gemini-3.7-flash-high", sessionEffort = "low").currentEffort)

        // A model without adjustable effort has none, and no rows.
        val single = agySessionSelection(choices, "gpt-oss-120b-medium", sessionEffort = "high")
        assertEquals("gpt-oss-120b-medium", single.currentModel)
        assertNull(single.currentEffort)
        assertEquals(emptyList(), single.effortOptions)

        // A model the choices do not have stays what the session says.
        assertEquals("custom-model", agySessionSelection(choices, "custom-model", null).currentModel)
    }

    @Test
    fun `a model change sends the effort in force only when the picked model offers it`() {
        val choices = getAgyModelChoices(presets)
        assertEquals("medium", agyEffortForModelChange(choices, "gemini-3.7-flash", "medium"))
        assertNull(agyEffortForModelChange(choices, "gemini-3.7-flash", "xhigh"))
        assertNull(agyEffortForModelChange(choices, "gpt-oss-120b-medium", "high"))
        assertNull(agyEffortForModelChange(choices, "custom-model", "high"))
    }

    @Test
    fun `the session's rows are the machine catalog's choices, else the presets', and never a default row`() {
        val values = agySessionModelOptions(null, presets, currentModel = null).map { it.value }
        assertEquals(listOf("gemini-3.7-flash", "gpt-oss-120b-medium"), values)

        val machine = listOf(AgyModelSummary("custom-a", "Custom A"), AgyModelSummary("custom-b", "Custom B"))
        assertEquals(
            listOf(CatalogOption("custom-a", "Custom A"), CatalogOption("custom-b", "Custom B")),
            agySessionModelOptions(machine, presets, currentModel = "custom-a"),
        )
        // A session model no list has stays selectable, first, named by the preset table when it is one.
        val kept = agySessionModelOptions(machine, presets, currentModel = "gemini-3.7-flash-high")
        assertEquals(CatalogOption("gemini-3.7-flash-high", "Gemini 3.7 Flash (High)"), kept.first())
        assertEquals(3, kept.size)
        assertEquals("custom-model", agySessionModelOptions(machine, presets, "custom-model").first().label)
    }

    @Test
    fun `copilot rows are Auto plus the discovered models without the catalog's own auto`() {
        assertEquals(
            listOf(CatalogOption(null, "Auto"), CatalogOption("gpt-5", "GPT-5"), CatalogOption("custom", "custom")),
            copilotSessionModelOptions(listOf(CopilotModelSummary("auto", "Auto"), CopilotModelSummary("gpt-5", "GPT-5"), CopilotModelSummary("custom"))),
        )
    }

    @Test
    fun `kimi rows are Default plus the discovered models under provider-qualified labels`() {
        assertEquals(
            listOf(CatalogOption(null, "Default"), CatalogOption("m1", "TheHive — GLM-5.3-flash"), CatalogOption("m2", "K2"), CatalogOption("m3", "m3")),
            kimiSessionModelOptions(listOf(KimiModelSummary("m1", "GLM-5.3-flash", "TheHive"), KimiModelSummary("m2", "K2"), KimiModelSummary("m3"))),
        )
    }
}
