package app.hapi.companion.feature.settings

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.runTest

/**
 * Pure-model tests for the P2 Chat preference types: storage-key round-trips
 * and corruption degradation for both enums, the web-evidence defaults of
 * [ChatSettings] (including each documented Android divergence), and the
 * in-memory fake. Values hand-verified against the Study-Web hooks
 * (`hapi-composer-enter-behavior`, `hapi-reasoning-collapsed`,
 * `hapi-codex-exploration-collapsed`, `hapi-tool-group-bg`,
 * `hapi-user-message-bg`).
 */
class ChatPrefsTest {

    @Test
    fun `enter behavior round-trips its storage keys and degrades unknowns`() {
        assertEquals("send", ComposerEnterBehavior.SEND.storageKey)
        assertEquals("newline", ComposerEnterBehavior.NEWLINE.storageKey)
        ComposerEnterBehavior.entries.forEach { behavior ->
            assertEquals(behavior, ComposerEnterBehavior.fromStorageKey(behavior.storageKey))
        }
        // Absent, junk, and case-mismatched values all degrade to the Android
        // default NEWLINE (the web stores lowercase keys only).
        assertEquals(ComposerEnterBehavior.NEWLINE, ComposerEnterBehavior.fromStorageKey(null))
        assertEquals(ComposerEnterBehavior.NEWLINE, ComposerEnterBehavior.fromStorageKey("enter"))
        assertEquals(ComposerEnterBehavior.NEWLINE, ComposerEnterBehavior.fromStorageKey("Send"))
    }

    @Test
    fun `surface colors round-trip their storage keys and degrade unknowns`() {
        assertEquals("default", ChatSurfaceColor.DEFAULT.storageKey)
        assertEquals("soft-blue", ChatSurfaceColor.SOFT_BLUE.storageKey)
        assertEquals("soft-green", ChatSurfaceColor.SOFT_GREEN.storageKey)
        assertEquals("soft-yellow", ChatSurfaceColor.SOFT_YELLOW.storageKey)
        ChatSurfaceColor.entries.forEach { color ->
            assertEquals(color, ChatSurfaceColor.fromStorageKey(color.storageKey))
        }
        assertEquals(ChatSurfaceColor.DEFAULT, ChatSurfaceColor.fromStorageKey(null))
        assertEquals(ChatSurfaceColor.DEFAULT, ChatSurfaceColor.fromStorageKey("soft-red"))
        assertEquals(ChatSurfaceColor.DEFAULT, ChatSurfaceColor.fromStorageKey("Soft-Blue"))
    }

    @Test
    fun `a custom hex is one preference value, normalized like the web writes it`() {
        // web `toCustomChatSurfaceColorPreference` → `custom:#rrggbb`, lower case.
        val custom = assertNotNull(ChatSurfaceColor.custom(" #FF8800 "))
        assertEquals("custom:#ff8800", custom.storageKey)
        assertTrue(custom.isCustom)
        assertEquals("#ff8800", custom.customHex)
        assertEquals(custom, ChatSurfaceColor.fromStorageKey("custom:#FF8800"))
        assertEquals(custom, ChatSurfaceColor.fromStorageKey(custom.storageKey))

        // Not `#rrggbb`: no custom preference (the web falls back to its default picker color).
        assertNull(ChatSurfaceColor.custom("ff8800"))
        assertNull(ChatSurfaceColor.custom("#ff880"))
        assertNull(ChatSurfaceColor.custom("#gg0000"))
        assertNull(ChatSurfaceColor.custom("preset:soft-blue"))

        // Presets never read as custom, and a malformed custom degrades to the default.
        assertFalse(ChatSurfaceColor.SOFT_BLUE.isCustom)
        assertNull(ChatSurfaceColor.DEFAULT.customHex)
        assertEquals(ChatSurfaceColor.DEFAULT, ChatSurfaceColor.fromStorageKey("custom:nothex"))
        assertEquals(ChatSurfaceColor.DEFAULT, ChatSurfaceColor.fromStorageKey("custom:"))
        assertEquals(ChatSurfaceColor.DEFAULT, ChatSurfaceColor.fromStorageKey("preset:custom:#ff8800"))
        // The picker's four presets, in the web's order; no custom among them.
        assertEquals(
            listOf("default", "soft-blue", "soft-green", "soft-yellow"),
            ChatSurfaceColor.presets.map { it.storageKey },
        )
    }

    @Test
    fun `defaults follow the web field-for-field except the documented divergences`() {
        val settings = ChatSettings()

        // Divergence: web default 'send'; Android ships NEWLINE (a soft keyboard
        // with an IME Send action offers no newline entry — opt-in).
        assertEquals(ComposerEnterBehavior.NEWLINE, settings.enterBehavior)
        // Divergence: web hook default false, but the web twin only auto-expands
        // while streaming and keeps resumed blocks folded; Android has no
        // streaming auto-expand, so collapsed matches the shipped presentation.
        assertTrue(settings.reasoningCollapsed)
        // Divergence: web codex-exploration-collapsed defaults true for group
        // cards; its nearest Android surface (plan-proposal cards) shipped
        // expanded, and the stored default keeps that.
        assertFalse(settings.toolCardsCollapsed)
        assertEquals(ChatSurfaceColor.DEFAULT, settings.toolGroupBackground)
        assertEquals(ChatSurfaceColor.DEFAULT, settings.userMessageBackground)
        // Web `hapi-concise-chat-mode` hook default false: the full conversation.
        assertFalse(settings.conciseView)
    }

    @Test
    fun `in-memory fake emits its initial value and applies updates`() = runTest {
        val initial = ChatSettings(enterBehavior = ComposerEnterBehavior.SEND)
        val prefs = InMemoryChatPrefs(initial)

        assertEquals(initial, prefs.settings.first())

        prefs.update { it.copy(reasoningCollapsed = false, toolGroupBackground = ChatSurfaceColor.SOFT_GREEN) }
        assertEquals(ComposerEnterBehavior.SEND, prefs.settings.value.enterBehavior)
        assertFalse(prefs.settings.value.reasoningCollapsed)
        assertEquals(ChatSurfaceColor.SOFT_GREEN, prefs.settings.value.toolGroupBackground)
        // Untouched fields keep their defaults through the transform.
        assertFalse(prefs.settings.value.toolCardsCollapsed)
        assertEquals(ChatSurfaceColor.DEFAULT, prefs.settings.value.userMessageBackground)
    }

    @Test
    fun `the concise view turns on through the fake and stays on until turned off`() = runTest {
        val prefs = InMemoryChatPrefs()
        assertFalse(prefs.settings.first().conciseView)
        prefs.update { it.copy(conciseView = true) }
        assertTrue(prefs.settings.first().conciseView)
        prefs.update { it.copy(enterBehavior = ComposerEnterBehavior.SEND) }
        assertTrue(prefs.settings.first().conciseView)
        prefs.update { it.copy(conciseView = false) }
        assertFalse(prefs.settings.first().conciseView)
    }
}
