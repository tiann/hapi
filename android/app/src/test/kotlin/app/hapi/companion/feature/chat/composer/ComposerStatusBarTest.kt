package app.hapi.companion.feature.chat.composer

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import app.hapi.companion.feature.chat.ContextUsageIndicator
import app.hapi.companion.feature.chat.ContextUsageWarning
import app.hapi.protocol.catalog.PermissionMode
import app.hapi.protocol.catalog.PermissionModeTone
import app.hapi.protocol.catalog.PermissionModes
import app.hapi.protocol.wire.AgentStateRequest
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The line above the composer, against the web's `StatusBar.tsx`: which word
 * it says, in what color, and which settings it shows on the right.
 */
class ComposerStatusBarTest {

    // ------------------------------------------------------------- the word --

    @Test fun theFirstWordThatAppliesWinsInTheWebOrder() {
        // restoring → offline → pending → thinking → background → online
        assertEquals(StatusWord.RESTORING, statusWord(connected = false, status = ComposerStatus(restoring = true)))
        assertEquals(
            StatusWord.OFFLINE,
            statusWord(connected = false, status = ComposerStatus(thinking = true, pendingRequests = 2)),
        )
        assertEquals(
            StatusWord.PENDING,
            statusWord(connected = true, status = ComposerStatus(thinking = true, pendingRequests = 1)),
        )
        assertEquals(
            StatusWord.THINKING,
            statusWord(connected = true, status = ComposerStatus(thinking = true, backgroundTasks = 3)),
        )
        assertEquals(StatusWord.BACKGROUND_TASKS, statusWord(connected = true, status = ComposerStatus(backgroundTasks = 3)))
        assertEquals(StatusWord.ONLINE, statusWord(connected = true, status = ComposerStatus()))
    }

    @Test fun onlyTheBusyWordsPulse() {
        assertTrue(StatusWord.RESTORING.pulses)
        assertTrue(StatusWord.PENDING.pulses)
        assertTrue(StatusWord.THINKING.pulses)
        assertTrue(StatusWord.BACKGROUND_TASKS.pulses)
        assertFalse(StatusWord.OFFLINE.pulses)
        assertFalse(StatusWord.ONLINE.pulses)
    }

    @Test fun wordColorsAreTheWebLiterals() {
        val warning = Color(0xFFB45309)
        assertEquals(StatusColors.Green, StatusColors.of(StatusWord.ONLINE, warning))
        assertEquals(StatusColors.Green, StatusColors.of(StatusWord.RESTORING, warning))
        assertEquals(StatusColors.Gray, StatusColors.of(StatusWord.OFFLINE, warning))
        assertEquals(StatusColors.Blue, StatusColors.of(StatusWord.THINKING, warning))
        assertEquals(StatusColors.Blue, StatusColors.of(StatusWord.BACKGROUND_TASKS, warning))
        assertEquals(warning, StatusColors.of(StatusWord.PENDING, warning))
    }

    // ---------------------------------------------------------- the settings --

    @Test fun flavorsWhoseModelsAlwaysTakeAnEffortShowDefaultWhenUnset() {
        assertEquals("default", effortStatusLabel("claude", null))
        assertEquals("default", effortStatusLabel("claude", ""))
        assertEquals("default", effortStatusLabel("claude", "   "))
        assertEquals("default", effortStatusLabel("codex", null))
        assertEquals("default", effortStatusLabel("opencode", null))
        assertEquals("default", effortStatusLabel("grok", null))
    }

    @Test fun aSetEffortShowsLowercased() {
        assertEquals("high", effortStatusLabel("claude", " High "))
        // P7b: the label is still the wire token — the *line* localizes it
        // (`effortStatusText`), so this stays comparable and loggable.
        assertEquals("xhigh", effortStatusLabel("claude", "XHIGH"))
        assertEquals("xhigh", effortStatusLabel("codex", "xhigh"))
        assertEquals("xhigh", effortStatusLabel("dsh", "xhigh"))
        assertEquals("medium", effortStatusLabel("pi", "medium"))
    }

    @Test fun theOtherFlavorsOnlyShowAnEffortThatWasSet() {
        // dsh publishes no Effort capability: '' (provider default) stays silent.
        assertNull(effortStatusLabel("dsh", null))
        assertNull(effortStatusLabel("dsh", ""))
        assertNull(effortStatusLabel("pi", null))
    }

    @Test fun aFlavorWithoutAnEffortAxisNeverShowsOne() {
        for (flavor in listOf("hermes", "agy", "cursor", "berry", "copilot", "gemini", "kimi", "zcode", "unknown", null)) {
            assertNull(effortStatusLabel(flavor, "high"), "flavor $flavor")
        }
    }

    /** Web `StatusBar.tsx`: `isPermissionModeAllowedForFlavor`, and `default` only for Copilot. */
    @Test fun defaultPermissionModeHidesEverywhereExceptCopilot() {
        assertNull(displayedPermissionMode("default", "claude"))
        assertNull(displayedPermissionMode("default", "codex"))
        assertNull(displayedPermissionMode("default", null))
        assertEquals(PermissionMode.Default, displayedPermissionMode("default", "copilot"))
    }

    @Test fun nonDefaultPermissionModeShowsWhenTheFlavorOffersIt() {
        assertEquals(PermissionMode.AcceptEdits, displayedPermissionMode("acceptEdits", "claude"))
        assertEquals(PermissionMode.ReadOnly, displayedPermissionMode("read-only", "codex"))
        assertEquals(PermissionMode.Plan, displayedPermissionMode("plan", null))
        assertEquals(PermissionMode.AlwaysProceed, displayedPermissionMode("always-proceed", "agy"))
    }

    @Test fun permissionModeOutsideTheFlavorListHides() {
        // acceptEdits is claude-only; a stale value on a codex session hides.
        assertNull(displayedPermissionMode("acceptEdits", "codex"))
        assertNull(displayedPermissionMode("read-only", "claude"))
    }

    @Test fun piOffersNoModesAndDshMirrorsTheCatalog() {
        assertNull(displayedPermissionMode("acceptEdits", "pi"))
        assertNull(displayedPermissionMode("default", "pi"))
        // The line mirrors whatever the flavor catalog offers; derive the
        // expectation from the catalog instead of hardcoding "no modes".
        val dshOffersYolo = PermissionModes.forFlavor("dsh").contains(PermissionMode.Yolo)
        assertEquals(PermissionMode.Yolo.takeIf { dshOffersYolo }, displayedPermissionMode("yolo", "dsh"))
    }

    @Test fun unknownWireIdAndNullModeHide() {
        assertNull(displayedPermissionMode("future-mode", "claude"))
        assertNull(displayedPermissionMode(null, "claude"))
        assertNull(displayedPermissionMode("", "copilot"))
    }

    @Test fun permissionModeTonesAreTheWebOnes() {
        val hint = Color(0xFF6B7280)
        assertEquals(hint, permissionModeColor(PermissionModeTone.Neutral, hint))
        assertEquals(StatusColors.Blue500, permissionModeColor(PermissionModeTone.Info, hint))
        assertEquals(StatusColors.Amber500, permissionModeColor(PermissionModeTone.Warning, hint))
        assertEquals(StatusColors.Red500, permissionModeColor(PermissionModeTone.Danger, hint))
        // Tailwind's palette as Chrome paints it (read back from it; `designTokens.test.ts` says how).
        assertEquals(0xFF2B7FFF.toInt(), StatusColors.Blue500.toArgbInt())
        assertEquals(0xFFFE9A00.toInt(), StatusColors.Amber500.toArgbInt())
        assertEquals(0xFFFB2C36.toInt(), StatusColors.Red500.toArgbInt())
        assertEquals(0xFF34C759.toInt(), StatusColors.Green.toArgbInt())
        assertEquals(0xFF999999.toInt(), StatusColors.Gray.toArgbInt())
        assertEquals(0xFF007AFF.toInt(), StatusColors.Blue.toArgbInt())
    }

    @Test fun theContextFigureIsHintUntilSevenInTenThenAmberThenRed() {
        val hint = Color(0xFF6B7280)
        assertEquals(hint, contextMeterColor(ContextUsageWarning.NORMAL, hint))
        assertEquals(StatusColors.Amber500, contextMeterColor(ContextUsageWarning.ELEVATED, hint))
        assertEquals(StatusColors.Red500, contextMeterColor(ContextUsageWarning.CRITICAL, hint))
    }

    @Test fun theStatusCarriesTheIndicatorUnchanged() {
        val indicator = ContextUsageIndicator(used = "73k", budget = "190k", usedPercent = 38, remainingPercent = 62)
        val status = ComposerStatus(contextUsage = indicator, effortLabel = "default")
        assertEquals(indicator, status.contextUsage)
        assertEquals("default", status.effortLabel)
        assertNull(status.permissionMode)
        assertEquals(0, status.pendingRequests)
    }

    private fun Color.toArgbInt(): Int = toArgb()

    // ------------------------------------------------------ pending requests --

    private fun request(
        tool: String,
        createdAt: Long? = null,
        arguments: JsonElement = JsonNull,
    ) = AgentStateRequest(tool = tool, arguments = arguments, createdAt = createdAt)

    @Test fun thePendingRowsComeOldestFirstWithTheIdAsTheTieBreak() {
        val targets = pendingRequestTargets(
            mapOf(
                "b-request" to request("Bash", createdAt = 20),
                "a-request" to request("Edit", createdAt = 20),
                "oldest" to request("Write", createdAt = 5),
                "undated" to request("Read"),
            ),
        )
        assertEquals(listOf("undated", "oldest", "a-request", "b-request"), targets.map { it.id })
    }

    @Test fun aQuestionRowSaysWhatWasAskedAndHowManyFollowIt() {
        val questions = buildJsonObject {
            putJsonArray("questions") {
                addJsonObject { put("question", "Which branch?") }
                addJsonObject { put("prompt", "And the tag?") }
                addJsonObject { put("header", "Notes") }
            }
        }
        val row = pendingRequestTargets(mapOf("q" to request("AskUserQuestion", arguments = questions))).single()
        assertEquals("input", row.kind)
        assertEquals("Which branch?", row.detail)
        // The two questions after the first are counted, and said as "+N more" on the line.
        assertEquals(2, row.moreCount)

        // A flat `question`, a `prompt` and a bare `header` answer in that order.
        assertEquals(
            "Flat?",
            pendingRequestTargets(mapOf("q" to request("request_user_input", arguments = buildJsonObject { put("question", "Flat?") })))
                .single().detail,
        )
        assertEquals(
            "Headed",
            pendingRequestTargets(
                mapOf(
                    "q" to request(
                        "ExitPlanMode",
                        arguments = buildJsonObject { putJsonArray("questions") { addJsonObject { put("header", "Headed") } } },
                    ),
                ),
            ).single().detail,
        )
        // A question with nothing readable in it says its tool rather than a blank line.
        val blank = pendingRequestTargets(mapOf("q" to request("AskUserQuestion", arguments = buildJsonObject {}))).single()
        assertEquals("AskUserQuestion", blank.detail)
        assertEquals(0, blank.moreCount)
    }

    @Test fun aPermissionRowSaysWhatItWouldActOnThenItsTool() {
        fun detail(tool: String, arguments: JsonElement) =
            pendingRequestTargets(mapOf("p" to request(tool, arguments = arguments))).single()

        val command = detail("Bash", buildJsonObject { put("command", "pnpm test") })
        assertEquals("permission", command.kind)
        assertEquals("pnpm test", command.detail)
        assertEquals(0, command.moreCount)
        // `description` after a blank `command`, then `path`/`file_path`, then the tool's own name.
        assertEquals(
            "Run the tests",
            detail("Bash", buildJsonObject {
                put("command", "  ")
                put("description", "Run the tests")
            }).detail,
        )
        assertEquals("/repo/app", detail("Edit", buildJsonObject { put("file_path", "/repo/app") }).detail)
        assertEquals("Write", detail("Write", buildJsonObject {}).detail)
        assertEquals("Mystery", detail("Mystery", JsonNull).detail)
    }

    @Test fun noRequestsMeansNoRows() {
        assertEquals(emptyList(), pendingRequestTargets(null))
        assertEquals(emptyList(), pendingRequestTargets(emptyMap()))
    }

    @Test fun theModeLabelIsTheOneTheWebShowsInBlue() {
        // Codex says its mode only in plan; copilot says any but interactive.
        assertEquals("Plan", modeStatusLabel("codex", "plan", null))
        assertNull(modeStatusLabel("codex", "default", null))
        assertNull(modeStatusLabel("codex", null, null))
        assertEquals("Autopilot", modeStatusLabel("copilot", "default", "autopilot"))
        assertEquals("Plan", modeStatusLabel("copilot", "default", "plan"))
        assertNull(modeStatusLabel("copilot", "default", "interactive"))
        assertNull(modeStatusLabel("copilot", "default", null))
        // Each flavor speaks only for its own field.
        assertNull(modeStatusLabel("claude", "plan", "autopilot"))
        assertNull(modeStatusLabel(null, "plan", "autopilot"))
    }
}