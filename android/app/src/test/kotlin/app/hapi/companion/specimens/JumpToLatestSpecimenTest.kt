package app.hapi.companion.specimens

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.padding
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.unit.dp
import app.hapi.companion.feature.chat.JumpToLatestButton
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The floating round jump-to-latest button in idle and jumping states,
 * captured in light and dark themes.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h160dp-xxhdpi")
class JumpToLatestSpecimenTest {
    @get:Rule val compose = createComposeRule()

    @Test fun light() = capture(SpecimenTheme.Light)
    @Test fun dark() = capture(SpecimenTheme.Dark)

    private fun capture(theme: SpecimenTheme) {
        compose.setContent {
            Specimen(theme) {
                Row(
                    modifier = Modifier.padding(12.dp),
                    horizontalArrangement = Arrangement.spacedBy(20.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    JumpToLatestButton(jumping = false, onClick = {})
                    JumpToLatestButton(jumping = true, onClick = {})
                }
            }
        }
        compose.captureSpecimen("jump-to-latest", theme)
    }
}
