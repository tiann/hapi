package app.hapi.companion.ui.components

import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.vector.ImageVector
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.float
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

/**
 * The Android icons against the web client's own. `shared/icons/hapi-icons.json`
 * is generated from the web's JSX (`bun run gen:icons`): the path data of each
 * SVG with the stroke or fill its shapes are painted with. This suite goes red
 * when an icon the app draws is not the web's — a hand edit to the generated
 * `HapiIcons.kt`, an icon added on one side only.
 */
class HapiIconsParityTest {

    private val document: JsonObject by lazy {
        val path = System.getProperty("hapi.icons.file")
            ?: error("hapi.icons.file is not set (see the unitTests block in app/build.gradle.kts)")
        Json.parseToJsonElement(File(path).readText()).jsonObject.getValue("icons").jsonObject
    }

    private fun JsonObject.number(key: String): Float? =
        if (containsKey(key) && getValue(key) !is JsonNull) getValue(key).jsonPrimitive.float else null

    private fun JsonObject.flag(key: String): Boolean? =
        if (containsKey(key)) getValue(key).jsonPrimitive.boolean else null

    private fun JsonObject.text(key: String): String? =
        if (containsKey(key)) getValue(key).jsonPrimitive.content else null

    private fun cap(name: String?) = when (name) {
        "round" -> StrokeCap.Round
        "square" -> StrokeCap.Square
        "butt", null -> StrokeCap.Butt
        else -> error("unknown stroke-linecap $name")
    }

    private fun join(name: String?) = when (name) {
        "round" -> StrokeJoin.Round
        "bevel" -> StrokeJoin.Bevel
        "miter", null -> StrokeJoin.Miter
        else -> error("unknown stroke-linejoin $name")
    }

    private fun capName(cap: StrokeCap) = when (cap) {
        StrokeCap.Round -> "round"
        StrokeCap.Square -> "square"
        else -> "butt"
    }

    private fun joinName(join: StrokeJoin) = when (join) {
        StrokeJoin.Round -> "round"
        StrokeJoin.Bevel -> "bevel"
        else -> "miter"
    }

    private fun near(expected: Float, actual: Float, where: String) {
        assertTrue(kotlin.math.abs(expected - actual) < 0.0005f, "$where: $actual, the web's is $expected")
    }

    @Test
    fun `every icon is specified as the web draws it`() {
        assertTrue(document.size > 20, "the file holds the web's icons")
        assertEquals(document.keys, HapiIcons.specs.keys, "the same icons, in the file's order")

        for ((id, value) in document) {
            val icon = value.jsonObject
            val spec = HapiIcons.specs.getValue(id)
            val box = icon.getValue("viewBox").jsonArray.map { it.jsonPrimitive.float }
            near(0f, box[0], "$id viewBox x")
            near(0f, box[1], "$id viewBox y")
            near(box[2], spec.viewport, "$id viewport")
            assertEquals(box[2], box[3], "$id is square")

            assertEquals(icon.getValue("fill").jsonPrimitive.boolean, spec.fill, "$id fill")
            assertEquals(icon.number("strokeWidth"), spec.stroke, "$id stroke width")
            assertEquals(cap(icon.text("strokeLinecap")), spec.cap, "$id line cap")
            assertEquals(join(icon.text("strokeLinejoin")), spec.join, "$id line join")

            val shapes = icon.getValue("shapes").jsonArray.map { it.jsonObject }
            assertEquals(shapes.size, spec.shapes.size, "$id shapes")
            for ((index, pair) in shapes.zip(spec.shapes.toList()).withIndex()) {
                val (shape, actual) = pair
                val where = "$id shape $index"
                assertEquals(shape.getValue("d").jsonPrimitive.content, actual.path, "$where path")
                assertEquals(shape.flag("fill"), actual.fill, "$where fill")
                assertEquals(shape.flag("stroke"), actual.stroke, "$where stroke")
                assertEquals(shape.number("strokeWidth"), actual.strokeWidth, "$where stroke width")
                assertEquals(shape.text("strokeLinecap"), actual.cap?.let(::capName), "$where stroke cap")
                assertEquals(shape.text("strokeLinejoin"), actual.join?.let(::joinName), "$where stroke join")
                near(shape.number("opacity") ?: 1f, actual.alpha, "$where opacity")
                near(shape.number("fillOpacity") ?: 1f, actual.fillAlpha, "$where fill opacity")
                near(shape.number("strokeOpacity") ?: 1f, actual.strokeAlpha, "$where stroke opacity")
                assertEquals(shape["evenOdd"]?.jsonPrimitive?.boolean == true, actual.evenOdd, "$where fill rule")
            }
        }
    }

    /** `val X: ImageVector by lazy { … }` keeps its vector in the field `X$delegate`. */
    private fun built(id: String): ImageVector {
        val name = propertyName(id)
        val field = HapiIcons::class.java.declaredFields.singleOrNull { it.name == "$name\$delegate" }
            ?: error("HapiIcons has no icon '$id' ($name)")
        field.isAccessible = true
        return (field.get(HapiIcons) as Lazy<*>).value as ImageVector
    }

    /** The web's `sort-filter` is the Kotlin `SortFilter`. */
    private fun propertyName(id: String): String =
        id.split('-').joinToString("") { part -> part.replaceFirstChar { it.uppercase() } }

    @Test
    fun `every icon of the file is an ImageVector built from its spec`() {
        val drawn = HapiIcons::class.java.declaredFields
            .map { it.name }
            .filter { it.endsWith("\$delegate") }
            .map { it.removeSuffix("\$delegate") }
            .sorted()
        assertEquals(document.keys.map(::propertyName).sorted(), drawn, "no icon beyond the file's")

        for (id in document.keys) {
            val vector = built(id)
            val spec = HapiIcons.specs.getValue(id)
            assertEquals(spec.name, vector.name, id)
            near(spec.viewport, vector.viewportWidth, "$id viewport width")
            near(spec.viewport, vector.viewportHeight, "$id viewport height")
        }
    }

    @Test
    fun `a shape keeps its own paint inside an icon painted another way`() {
        // The web's PinnedSectionIcon: two stroked lines under a filled pin.
        val (line, base, pin) = HapiIcons.specs.getValue("pinned-section").shapes.toList()
        assertEquals(false, line.fill)
        assertEquals(true, line.stroke)
        assertEquals(2f, line.strokeWidth)
        assertEquals(StrokeCap.Round, line.cap)
        assertEquals(true, base.stroke)
        // The pin takes the icon's own paint, so it carries no override.
        assertNull(pin.fill)
        assertNull(pin.stroke)
    }
}
