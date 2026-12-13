package app.hapi.companion.ui.components

import java.io.File
import kotlin.test.assertEquals
import org.junit.Test

/**
 * Every text goes through the app's own [Text] — the app's, and the specimens'
 * that stand in for it. Material's draws a line with Chinese, an arrow or an
 * emoji in it taller than the web's line (see [Text]), so a screen that starts
 * importing it again drifts from the web, and a specimen that does shows a
 * text the app would never draw.
 */
class TextImportsTest {
    @Test fun `no screen and no specimen draws its text with Material's Text`() {
        val material = "import androidx.compose.material3.Text\n"
        val sources =
            sequenceOf("src/main/java", "src/main/kotlin", "src/test/kotlin").map(::File).filter { it.isDirectory }
        val offenders =
            sources
                .flatMap { it.walkTopDown().asSequence() }
                .filter { it.isFile && it.extension == "kt" }
                .filter { material in it.readText() }
                .map { it.path }
                .sorted()
                .toList()
        assertEquals(emptyList(), offenders)
    }
}
