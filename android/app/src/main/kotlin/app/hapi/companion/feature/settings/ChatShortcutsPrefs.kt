package app.hapi.companion.feature.settings

import android.view.KeyEvent as AndroidKeyEvent
import androidx.compose.ui.input.key.KeyEvent
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.isAltPressed
import androidx.compose.ui.input.key.isCtrlPressed
import androidx.compose.ui.input.key.isMetaPressed
import androidx.compose.ui.input.key.isShiftPressed
import androidx.compose.ui.input.key.type
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.emptyPreferences
import androidx.datastore.preferences.core.stringPreferencesKey
import app.hapi.protocol.wire.HapiJson
import java.io.IOException
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive

enum class ChatShortcutAction(val storageKey: String) {
    SEND("send"),
    PERMISSION("permission"),
    PLAN_MODE("planMode"),
    MODEL("model"),
    EFFORT("effort"),
    EFFORT_DECREASE("effortDecrease"),
    EFFORT_INCREASE("effortIncrease"),
    DICTATION("dictation"),
    SCRATCHLIST("scratchlist"),
}

data class ChatShortcuts(
    val bindings: Map<ChatShortcutAction, String?> = DEFAULT_BINDINGS,
) {
    operator fun get(action: ChatShortcutAction): String? = bindings[action]

    fun withBinding(action: ChatShortcutAction, shortcut: String?): ChatShortcuts =
        copy(bindings = bindings + (action to shortcut))

    fun matchingAction(shortcut: String): ChatShortcutAction? =
        ChatShortcutAction.entries.firstOrNull { bindings[it] == shortcut }

    companion object {
        val DEFAULT_BINDINGS: Map<ChatShortcutAction, String?> = mapOf(
            ChatShortcutAction.SEND to "alt+s",
            ChatShortcutAction.PERMISSION to "shift+Tab",
            ChatShortcutAction.PLAN_MODE to null,
            ChatShortcutAction.MODEL to "mod+m",
            ChatShortcutAction.EFFORT to null,
            ChatShortcutAction.EFFORT_DECREASE to null,
            ChatShortcutAction.EFFORT_INCREASE to null,
            ChatShortcutAction.DICTATION to "mod+shift+d",
            ChatShortcutAction.SCRATCHLIST to "mod+shift+s",
        )

        val DEFAULT = ChatShortcuts(DEFAULT_BINDINGS)

        private val COMPOSER_ONLY_REGEX = Regex("""^shift\+(?:Tab|Arrow(?:Up|Down|Left|Right))$""")
        private val RESERVED_MOD_REGEX = Regex("""^mod\+(?:[acvxyz0-9=\-]|shift\+[yz])$""")
        private val GENERAL_SHORTCUT_REGEX = Regex(
            """^(?:mod\+(?:alt\+)?|alt\+)(?:shift\+)?(?:[a-z0-9,.;'/\\\[\]`\-=]|Arrow(?:Up|Down|Left|Right))$""",
        )

        fun isComposerOnly(shortcut: String): Boolean = COMPOSER_ONLY_REGEX.matches(shortcut)

        fun isAssignable(shortcut: String): Boolean {
            if (isComposerOnly(shortcut)) return true
            if (RESERVED_MOD_REGEX.matches(shortcut)) return false
            return GENERAL_SHORTCUT_REGEX.matches(shortcut)
        }

        fun formatLabel(shortcut: String): String {
            val names = mapOf(
                "mod" to "Ctrl/Cmd",
                "alt" to "Alt",
                "shift" to "Shift",
                "ArrowUp" to "↑",
                "ArrowDown" to "↓",
                "ArrowLeft" to "←",
                "ArrowRight" to "→",
            )
            return shortcut.split("+").joinToString(" + ") { part ->
                names[part] ?: if (part.length == 1) part.uppercase() else part
            }
        }

        fun encodeJson(shortcuts: ChatShortcuts): String = buildJsonObject {
            for (action in ChatShortcutAction.entries) {
                val binding = shortcuts[action]
                put(action.storageKey, binding?.let(::JsonPrimitive) ?: JsonNull)
            }
        }.toString()

        fun decodeJson(raw: String?): ChatShortcuts {
            if (raw.isNullOrBlank()) return DEFAULT
            val obj = runCatching { HapiJson.parseToJsonElement(raw) as? JsonObject }.getOrNull() ?: return DEFAULT
            val next = DEFAULT_BINDINGS.toMutableMap()
            for (action in ChatShortcutAction.entries) {
                if (action.storageKey !in obj) continue
                val el = obj[action.storageKey]
                if (el is JsonNull) {
                    next[action] = null
                } else {
                    val str = runCatching { el?.jsonPrimitive?.contentOrNull }.getOrNull()
                    if (str != null && isAssignable(str)) {
                        next[action] = str
                    }
                }
            }
            val nonNull = next.values.filterNotNull()
            return if (nonNull.size == nonNull.toSet().size) ChatShortcuts(next) else DEFAULT
        }

        fun shortcutFromComposeKeyEvent(event: KeyEvent): String? {
            if (event.type != KeyEventType.KeyDown) return null
            val native = event.nativeKeyEvent
            if (native.repeatCount > 0) return null
            val keyName = keyCodeToShortcutKey(native.keyCode) ?: return null
            val parts = buildList {
                if (event.isCtrlPressed || event.isMetaPressed) add("mod")
                if (event.isAltPressed) add("alt")
                if (event.isShiftPressed) add("shift")
                add(keyName)
            }
            return parts.joinToString("+")
        }

        fun isModifierOnlyKeyCode(keyCode: Int): Boolean = keyCode in setOf(
            AndroidKeyEvent.KEYCODE_SHIFT_LEFT,
            AndroidKeyEvent.KEYCODE_SHIFT_RIGHT,
            AndroidKeyEvent.KEYCODE_CTRL_LEFT,
            AndroidKeyEvent.KEYCODE_CTRL_RIGHT,
            AndroidKeyEvent.KEYCODE_ALT_LEFT,
            AndroidKeyEvent.KEYCODE_ALT_RIGHT,
            AndroidKeyEvent.KEYCODE_META_LEFT,
            AndroidKeyEvent.KEYCODE_META_RIGHT,
        )

        private fun keyCodeToShortcutKey(keyCode: Int): String? = when (keyCode) {
            AndroidKeyEvent.KEYCODE_TAB -> "Tab"
            AndroidKeyEvent.KEYCODE_DPAD_UP -> "ArrowUp"
            AndroidKeyEvent.KEYCODE_DPAD_DOWN -> "ArrowDown"
            AndroidKeyEvent.KEYCODE_DPAD_LEFT -> "ArrowLeft"
            AndroidKeyEvent.KEYCODE_DPAD_RIGHT -> "ArrowRight"
            AndroidKeyEvent.KEYCODE_COMMA -> ","
            AndroidKeyEvent.KEYCODE_PERIOD -> "."
            AndroidKeyEvent.KEYCODE_SEMICOLON -> ";"
            AndroidKeyEvent.KEYCODE_APOSTROPHE -> "'"
            AndroidKeyEvent.KEYCODE_SLASH -> "/"
            AndroidKeyEvent.KEYCODE_LEFT_BRACKET -> "["
            AndroidKeyEvent.KEYCODE_RIGHT_BRACKET -> "]"
            AndroidKeyEvent.KEYCODE_BACKSLASH -> "\\"
            AndroidKeyEvent.KEYCODE_GRAVE -> "`"
            AndroidKeyEvent.KEYCODE_MINUS -> "-"
            AndroidKeyEvent.KEYCODE_EQUALS -> "="
            in AndroidKeyEvent.KEYCODE_A..AndroidKeyEvent.KEYCODE_Z ->
                ('a' + (keyCode - AndroidKeyEvent.KEYCODE_A)).toString()
            in AndroidKeyEvent.KEYCODE_0..AndroidKeyEvent.KEYCODE_9 ->
                ('0' + (keyCode - AndroidKeyEvent.KEYCODE_0)).toString()
            else -> null
        }
    }
}

interface ChatShortcutsPrefs {
    val shortcuts: Flow<ChatShortcuts>
    suspend fun setShortcuts(next: ChatShortcuts)
}

class InMemoryChatShortcutsPrefs(initial: ChatShortcuts = ChatShortcuts.DEFAULT) : ChatShortcutsPrefs {
    private val state = MutableStateFlow(initial)
    override val shortcuts: StateFlow<ChatShortcuts> = state.asStateFlow()
    override suspend fun setShortcuts(next: ChatShortcuts) {
        state.value = next
    }
}

class DataStoreChatShortcutsPrefs(private val dataStore: DataStore<Preferences>) : ChatShortcutsPrefs {
    override val shortcuts: Flow<ChatShortcuts> = dataStore.data
        .catch { e -> if (e is IOException) emit(emptyPreferences()) else throw e }
        .map { prefs -> ChatShortcuts.decodeJson(prefs[SHORTCUTS_KEY]) }
        .distinctUntilChanged()

    override suspend fun setShortcuts(next: ChatShortcuts) {
        dataStore.edit { prefs ->
            if (next == ChatShortcuts.DEFAULT) prefs.remove(SHORTCUTS_KEY)
            else prefs[SHORTCUTS_KEY] = ChatShortcuts.encodeJson(next)
        }
    }

    companion object {
        val SHORTCUTS_KEY = stringPreferencesKey("chat_shortcuts_json")
    }
}
