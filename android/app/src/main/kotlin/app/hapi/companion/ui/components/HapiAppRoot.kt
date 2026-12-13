package app.hapi.companion.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.displayCutout
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier

/**
 * What the pages of the app are composed in, under [MaterialTheme].
 *
 * The window is edge-to-edge (`enableEdgeToEdge()` in `MainActivity`): every
 * page pads itself past the status bar at the top and the navigation bar and
 * keyboard at the bottom, and paints its own background. The display cutout is
 * kept clear here instead, once for every page: a cutout can be deeper than
 * the status bar (a corner one on a tablet, a tall notch on some phones), and
 * a page's top bar must not end up under it whichever bar draws it. Pages
 * still ask for the status bar themselves — a pad below an already-consumed
 * inset adds nothing, so nothing is padded twice.
 *
 * The page background is painted under the padding too, so the strip the
 * cutout keeps free is the colour of the page and not of the window's
 * framework theme (which follows the system's dark mode, not the app's).
 */
@Composable
fun HapiAppRoot(modifier: Modifier = Modifier, content: @Composable () -> Unit) {
    Box(
        modifier
            .fillMaxSize()
            .background(MaterialTheme.colorScheme.background)
            .windowInsetsPadding(WindowInsets.displayCutout),
    ) {
        content()
    }
}
