package app.hapi.companion.feature.newsession

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/**
 * The two launch-preference fields the web remembers and Android did not
 * (audit: "新会话上次启动方案字段"): the Cursor dual picker's base row and
 * the Codex service tier. Save rules follow web `handleCreate`
 * (`cursorSelectedBase` always, `serviceTier` only for codex while the fast
 * tier is visible); load/validate rules follow `resolvePreferredLaunchSettings`
 * (tier kept only for codex as fast/standard, base degrading to `auto`).
 */
class NewSessionLaunchPreferenceFieldsTest {

    private fun form(
        agent: String = "codex",
        model: String = "gpt-5.2-codex",
        cursorSelectedBase: String = "auto",
        serviceTier: String = "standard",
    ): NewSessionForm = NewSessionForm(
        machineId = "m1",
        directory = "/w",
        agent = agent,
        model = model,
        cursorSelectedBase = cursorSelectedBase,
        serviceTier = serviceTier,
    )

    // ── save (launchPreferenceFrom) ──────────────────────────────────────────

    @Test
    fun `captures the cursor base row verbatim`() {
        val preference = NewSessionLogic.launchPreferenceFrom(
            form(agent = "cursor", model = "cursor/agent/x", cursorSelectedBase = "agent-x"),
        )
        assertEquals("agent-x", preference.cursorSelectedBase)
    }

    @Test
    fun `captures the codex service tier only while the fast tier is visible`() {
        val visible = NewSessionLogic.launchPreferenceFrom(form(serviceTier = "fast"), codexFastTierVisible = true)
        assertEquals("fast", visible.serviceTier)

        val hidden = NewSessionLogic.launchPreferenceFrom(form(serviceTier = "fast"), codexFastTierVisible = false)
        assertNull(hidden.serviceTier)

        val otherFlavor = NewSessionLogic.launchPreferenceFrom(
            form(agent = "grok", serviceTier = "fast"),
            codexFastTierVisible = true,
        )
        assertNull(otherFlavor.serviceTier)
    }

    // ── load/validate (resolvePreferredLaunchSettings) ───────────────────────

    @Test
    fun `stored cursor base restores for cursor and defaults to auto otherwise`() {
        val stored = PreferredLaunchSettings(model = "cursor/agent/x", cursorSelectedBase = "agent-x")
        val resolved = NewSessionLogic.resolvePreferredLaunchSettings("cursor", stored)
        assertEquals("agent-x", resolved.cursorSelectedBase)
        assertEquals("cursor/agent/x", resolved.model)

        assertEquals("auto", NewSessionLogic.resolvePreferredLaunchSettings("claude", null).cursorSelectedBase)
    }

    @Test
    fun `stored service tier survives only for codex and only as fast or standard`() {
        val codex = PreferredLaunchSettings(model = "gpt-5.2-codex", serviceTier = "fast")
        assertEquals("fast", NewSessionLogic.resolvePreferredLaunchSettings("codex", codex).serviceTier)
        assertEquals("standard", NewSessionLogic.resolvePreferredLaunchSettings("codex", codex.copy(serviceTier = "standard")).serviceTier)
        assertNull(NewSessionLogic.resolvePreferredLaunchSettings("codex", codex.copy(serviceTier = "bogus")).serviceTier)
        assertNull(NewSessionLogic.resolvePreferredLaunchSettings("grok", PreferredLaunchSettings(serviceTier = "fast")).serviceTier)
    }

    @Test
    fun `no stored tier resolves null and the form applies its standard sentinel`() {
        val resolved = NewSessionLogic.resolvePreferredLaunchSettings("codex", null)
        assertNull(resolved.serviceTier)
    }
}
