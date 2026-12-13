package app.hapi.companion.specimens

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hapi.companion.ui.components.AgentFlavorIcon
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.protocol.catalog.AgentFlavor
import com.github.takahirom.roborazzi.captureRoboImage
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * Every agent flavor icon [AgentFlavorIcon] draws, beside its id, in light and
 * dark themes — including the "Un" fallback at the end.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h400dp-xxhdpi")
class AgentFlavorIconSpecimenTest {
    @get:Rule val compose = createComposeRule()

    @Test fun light() = sheet(SpecimenTheme.Light)
    @Test fun dark() = sheet(SpecimenTheme.Dark)

    private fun sheet(theme: SpecimenTheme) {
        val entries = AgentFlavor.KNOWN.map { it.id } + "unknown"
        compose.setContent {
            HapiTheme(darkTheme = theme.dark, dynamicColor = false, oled = theme.oled) {
                Surface(color = MaterialTheme.colorScheme.background) {
                    Column(Modifier.fillMaxWidth().padding(12.dp)) {
                        entries.chunked(5).forEach { row ->
                            Row(Modifier.fillMaxWidth()) {
                                row.forEach { flavor ->
                                    Column(
                                        Modifier.weight(1f).padding(vertical = 8.dp),
                                        horizontalAlignment = Alignment.CenterHorizontally,
                                    ) {
                                        CompositionLocalProvider(LocalContentColor provides MaterialTheme.hapiTokens.fg) {
                                            AgentFlavorIcon(flavor, modifier = Modifier.size(24.dp))
                                        }
                                        Text(
                                            flavor,
                                            fontSize = 10.sp,
                                            lineHeight = 14.sp,
                                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                                            modifier = Modifier.padding(top = 4.dp),
                                        )
                                    }
                                }
                                repeat(5 - row.size) { Box(Modifier.weight(1f)) }
                            }
                        }
                    }
                }
            }
        }
        compose.waitForIdle()
        compose.onRoot().captureRoboImage("build/outputs/roborazzi/specimens/agent-flavors-${theme.name.lowercase()}.png")
    }
}
