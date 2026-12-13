package app.hapi.companion.ui.theme

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import java.io.File
import java.lang.reflect.Field
import java.lang.reflect.Modifier
import java.lang.reflect.Method
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

/**
 * The Android theme against the web client's own tokens.
 * `shared/tokens/hapi-tokens.json` is generated from the web's theme sources
 * (`bun run gen:tokens`): the built-in themes from `web/src/index.css`, the
 * color themes from the web's `applyColorTheme()`. This suite goes red when a
 * color the app paints with is not the web's -- a hand edit to the generated
 * `HapiTokens.kt`, a preset whose Android derivation drifted from the web's, a
 * color theme added on one side only — and a palette color (`HapiPalette`,
 * where the web names a Tailwind color by utility) that is not what the web
 * paints.
 */
class HapiTokensParityTest {

    private val document: JsonObject by lazy {
        val path = System.getProperty("hapi.tokens.file")
            ?: error("hapi.tokens.file is not set (see the unitTests block in app/build.gradle.kts)")
        Json.parseToJsonElement(File(path).readText()).jsonObject
    }

    /** The class's own properties (not the Compose compiler's static `$stable`). */
    private val properties: List<Field> =
        HapiTokenSet::class.java.declaredFields.filter { !Modifier.isStatic(it.modifiers) }

    /** `Color` is stored in a class as its packed `Long`. */
    private val colorFields: Map<String, Field> =
        properties
            .filter { it.type == Long::class.javaPrimitiveType }
            .associateBy { it.name }

    private val boxColor: Method =
        Color::class.java.getDeclaredMethod("box-impl", Long::class.javaPrimitiveType)

    init {
        // Every other property would be a token the loop below never compares.
        assertEquals(
            listOf("isDark"),
            properties.filter { it.name !in colorFields.keys }.map { it.name },
            "HapiTokenSet should hold colors and nothing else but isDark",
        )
    }

    private fun HapiTokenSet.color(token: String): Color {
        val field = colorFields[token]
            ?: error("HapiTokenSet has no property for the web token '$token' (add it next to its CSS custom property)")
        field.isAccessible = true
        return boxColor.invoke(null, field.getLong(this)) as Color
    }

    /**
     * The groups a node holds. In the design-token notation the file uses, a
     * group carries its own `$type` and `$description`; those are metadata,
     * not themes.
     */
    private val JsonObject.groups: Map<String, JsonObject>
        get() = filterKeys { !it.startsWith("$") }.mapValues { it.value.jsonObject }

    /** The web's `chat-user-bg` is the property `chatUserBg`. */
    private fun property(token: String): String {
        val parts = token.split('-')
        return parts.first() + parts.drop(1).joinToString("") { part -> part.replaceFirstChar { it.uppercase() } }
    }

    /** A theme's tokens as property name → hex. */
    private fun JsonObject.values(where: String): Map<String, String> =
        mapKeys { (name, _) -> property(name) }
            .mapValues { (name, value) ->
                val hex = runCatching { value.jsonObject.getValue("\$value").jsonPrimitive.content }
                    .getOrElse { error("$where.$name is not a token: $value") }
                assertTrue(hex.matches(Regex("#[0-9a-f]{6}([0-9a-f]{2})?")), "$where.$name is not a hex color: $hex")
                hex
            }

    /** `#rrggbb` / `#rrggbbaa` (the web's order) → `0xAARRGGBB`. */
    private fun argb(hex: String): Int {
        val rgb = hex.substring(1, 7).toLong(16).toInt()
        val alpha = if (hex.length == 9) hex.substring(7).toLong(16).toInt() else 0xFF
        return (alpha shl 24) or rgb
    }

    private fun tokens(scheme: String): HapiTokenSet = when (scheme) {
        "light" -> HapiTokensLight
        "dark" -> HapiTokensDark
        "oled" -> HapiTokensOled
        else -> error("unknown scheme $scheme")
    }

    @Test
    fun `every built-in theme is the web's`() {
        val themes = document.getValue("default").jsonObject.groups
        assertEquals(listOf("light", "dark", "oled"), themes.keys.toList(), "the web's theme blocks")

        for (scheme in themes.keys) {
            val expected = themes.getValue(scheme).jsonObject.values(scheme)
            val actual = tokens(scheme)
            assertEquals(
                expected.keys,
                colorFields.keys,
                "$scheme: HapiTokenSet and the web stylesheet declare different tokens",
            )
            for ((token, hex) in expected) {
                assertEquals(argb(hex), actual.color(token).toArgb(), "$scheme.$token")
            }
        }
    }

    @Test
    fun `every color theme resolves to what the web's applyColorTheme sets`() {
        val presets = document.getValue("presets").jsonObject.groups
        assertEquals(
            ColorThemePreset.entries.filter { it != ColorThemePreset.DEFAULT }.map { it.storageKey }.toSet(),
            presets.keys,
            "the color themes the web client and the Android picker list",
        )

        for ((name, schemes) in presets) {
            val preset = ColorThemePreset.fromStorageKey(name)
            assertTrue(preset != ColorThemePreset.DEFAULT, "the web lists '$name' as a color theme")
            for (dark in listOf(false, true)) {
                val scheme = if (dark) "dark" else "light"
                // The web layers a color theme over the built-in theme of the
                // same scheme (OLED over the dark one).
                val actual = tokens(scheme).withPreset(preset.palette(dark = dark), dark = dark)
                val expected = schemes.jsonObject.getValue(scheme).jsonObject.values("$name.$scheme")
                assertTrue(expected.isNotEmpty(), "$name.$scheme overrides nothing")
                for ((token, hex) in expected) {
                    assertEquals(argb(hex), actual.color(token).toArgb(), "$name.$scheme.$token")
                }
            }
        }
    }

    @Test
    fun `the palette colors are the web's`() {
        // The palette is a flat group: its entries are the colors, under the group's own `$type` and `$description`.
        val expected = JsonObject(document.getValue("palette").jsonObject.filterKeys { !it.startsWith("$") }).values("palette")
        // An object's `val Color` is a static field holding the packed long.
        val fields = HapiPalette::class.java.declaredFields
            .filter { !it.name.startsWith("$") && it.type == Long::class.javaPrimitiveType }
            .associateBy { it.name }
        assertEquals(expected.keys, fields.keys, "HapiPalette and the web's stylesheet name different palette colors")
        for ((name, hex) in expected) {
            val field = fields.getValue(name)
            field.isAccessible = true
            assertEquals(argb(hex), (boxColor.invoke(null, field.getLong(null)) as Color).toArgb(), "palette.$name")
        }
    }

    @Test
    fun `the color theme picker shows the web's swatches`() {
        val previews = document.getValue("previews").jsonObject.groups
        assertEquals(ColorThemePreset.entries.map { it.storageKey }.toSet(), previews.keys)

        for ((name, swatches) in previews) {
            val preview = ColorThemePreset.fromStorageKey(name).preview()
            val expected = swatches.jsonObject.values("previews.$name")
            assertEquals(argb(expected.getValue("light")), preview.light.toArgb(), "$name.light")
            assertEquals(argb(expected.getValue("dark")), preview.dark.toArgb(), "$name.dark")
            assertEquals(argb(expected.getValue("accent")), preview.accent.toArgb(), "$name.accent")
        }
    }
}
