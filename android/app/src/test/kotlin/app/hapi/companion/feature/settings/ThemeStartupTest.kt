package app.hapi.companion.feature.settings

import android.app.Activity
import android.content.Context
import android.graphics.drawable.ColorDrawable
import androidx.compose.material3.dynamicDarkColorScheme
import androidx.compose.material3.dynamicLightColorScheme
import androidx.compose.ui.graphics.toArgb
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.ui.theme.ColorThemePreset
import app.hapi.companion.ui.theme.HapiTokensDark
import app.hapi.companion.ui.theme.HapiTokensLight
import app.hapi.companion.ui.theme.HapiTokensOled
import app.hapi.companion.ui.theme.palette
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * P6c — the appearance a cold start knows before the DataStore answers.
 *
 * `MainActivity` used to compose its first frames from the follow-the-system
 * default and flash those colors before a pinned light / OLED / preset /
 * Material-You choice arrived. These pin the two halves of the fix: the window
 * behind the first frame is painted from the synchronous mirror (and from the
 * system when nothing has been persisted yet), and the mirror carries the
 * choice plus the canvas it resolved to.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class ThemeStartupTest {

    private val context: Context get() = ApplicationProvider.getApplicationContext()

    @BeforeTest
    fun clearMirror() {
        context.getSharedPreferences(ThemeStartupSnapshot.FILE, Context.MODE_PRIVATE).edit().clear().commit()
    }

    // -------------------------------------------------------- what it paints --

    @Test
    fun `a pinned dark theme paints the dark canvas while the system is light`() {
        assertEquals(
            HapiTokensDark.bg.toArgb(),
            ThemeStartup.windowBackground(ThemeSettings(mode = ThemeMode.DARK), systemDark = false, storedArgb = null, context = context),
        )
    }

    @Test
    fun `a pinned light theme paints the light canvas while the system is dark`() {
        assertEquals(
            HapiTokensLight.bg.toArgb(),
            ThemeStartup.windowBackground(ThemeSettings(mode = ThemeMode.LIGHT), systemDark = true, storedArgb = null, context = context),
        )
    }

    @Test
    fun `OLED paints pure black`() {
        assertEquals(
            0xFF000000.toInt(),
            ThemeStartup.windowBackground(ThemeSettings(mode = ThemeMode.OLED), systemDark = false, storedArgb = null, context = context),
        )
    }

    @Test
    fun `a preset paints its own canvas, dark or light`() {
        val light = ThemeSettings(mode = ThemeMode.LIGHT, preset = ColorThemePreset.NOTION)
        val dark = ThemeSettings(mode = ThemeMode.DARK, preset = ColorThemePreset.NOTION)
        assertEquals(
            ColorThemePreset.NOTION.palette(dark = false).background.toArgb(),
            ThemeStartup.windowBackground(light, systemDark = true, storedArgb = null, context = context),
            "a preset wins over the system's scheme, as HapiTheme resolves it",
        )
        assertEquals(
            ColorThemePreset.NOTION.palette(dark = true).background.toArgb(),
            ThemeStartup.windowBackground(dark, systemDark = false, storedArgb = null, context = context),
        )
    }

    @Test
    fun `Material You paints the wallpaper scheme's background`() {
        val theme = ThemeSettings(mode = ThemeMode.SYSTEM, dynamicColor = true)
        assertEquals(
            dynamicLightColorScheme(context).background.toArgb(),
            ThemeStartup.windowBackground(theme, systemDark = false, storedArgb = null, context = context),
        )
        assertEquals(
            dynamicDarkColorScheme(context).background.toArgb(),
            ThemeStartup.windowBackground(theme, systemDark = true, storedArgb = null, context = context),
        )
    }

    @Test
    fun `nothing persisted follows the system`() {
        assertEquals(
            HapiTokensLight.bg.toArgb(),
            ThemeStartup.windowBackground(ThemeSettings(), systemDark = false, storedArgb = null, context = context),
        )
        assertEquals(
            HapiTokensDark.bg.toArgb(),
            ThemeStartup.windowBackground(ThemeSettings(), systemDark = true, storedArgb = null, context = context),
        )
    }

    @Test
    fun `a custom canvas the last run resolved wins over the palette`() {
        val custom = 0xFF201234.toInt()
        assertEquals(
            custom,
            ThemeStartup.windowBackground(
                ThemeSettings(mode = ThemeMode.LIGHT, preset = ColorThemePreset.NOTION),
                systemDark = false,
                storedArgb = custom,
                context = context,
            ),
            "custom color overrides live in their own keys; the mirror's resolved canvas carries them",
        )
    }

    // ------------------------------------------------------------- the mirror --

    @Test
    fun `the mirror round-trips the choice and its canvas`() {
        val mirror = ThemeStartupSnapshot(context)
        assertNull(mirror.read(), "a fresh install has nothing to go on")
        val theme = ThemeSettings(mode = ThemeMode.OLED, dynamicColor = false, preset = ColorThemePreset.NORD)
        mirror.write(theme, 0xFF000000.toInt())
        val restored = mirror.read()
        assertEquals(theme, restored?.theme)
        assertEquals(0xFF000000.toInt(), restored?.windowBackgroundArgb)
    }

    @Test
    fun `corrupt values degrade instead of crashing`() {
        context.getSharedPreferences(ThemeStartupSnapshot.FILE, Context.MODE_PRIVATE).edit()
            .putString(ThemeStartupSnapshot.KEY_MODE, "solar-flare")
            .putString(ThemeStartupSnapshot.KEY_PRESET, "no-such-preset")
            .putBoolean(ThemeStartupSnapshot.KEY_DYNAMIC_COLOR, true)
            .commit()
        val restored = ThemeStartupSnapshot(context).read()
        assertEquals(ThemeSettings(mode = ThemeMode.SYSTEM, dynamicColor = true, preset = ColorThemePreset.DEFAULT), restored?.theme)
        assertNull(restored?.windowBackgroundArgb, "no canvas recorded yet")
    }

    // ----------------------------------------------------------- the first frame --

    @Test
    fun `the first frame's window wears the persisted theme`() {
        ThemeStartupSnapshot(context).write(ThemeSettings(mode = ThemeMode.OLED), HapiTokensOled.bg.toArgb())
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()

        val started = ThemeStartup.paintFirstFrame(activity, ThemeStartupSnapshot(context), systemDark = false)

        assertEquals(ThemeMode.OLED, started.mode, "the composition starts from the persisted choice, not the default")
        assertEquals(0xFF000000.toInt(), windowColor(activity), "the window behind the first frame is the OLED canvas")
    }

    @Test
    fun `the first frame wears the last resolved canvas, custom colors included`() {
        ThemeStartupSnapshot(context).write(ThemeSettings(mode = ThemeMode.LIGHT), 0xFF201234.toInt())
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()

        ThemeStartup.paintFirstFrame(activity, ThemeStartupSnapshot(context), systemDark = false)

        assertEquals(0xFF201234.toInt(), windowColor(activity))
    }

    @Test
    fun `with nothing persisted the first frame follows the system`() {
        val light = Robolectric.buildActivity(Activity::class.java).setup().get()
        val lightTheme = ThemeStartup.paintFirstFrame(light, ThemeStartupSnapshot(context), systemDark = false)
        assertEquals(ThemeSettings(), lightTheme)
        assertEquals(HapiTokensLight.bg.toArgb(), windowColor(light))

        val dark = Robolectric.buildActivity(Activity::class.java).setup().get()
        ThemeStartup.paintFirstFrame(dark, ThemeStartupSnapshot(context), systemDark = true)
        assertEquals(HapiTokensDark.bg.toArgb(), windowColor(dark))
    }

    @Test
    fun `a theme change repaints the window behind the running app`() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        ThemeStartup.paintWindow(activity, HapiTokensDark.bg.toArgb())
        assertEquals(HapiTokensDark.bg.toArgb(), windowColor(activity))
    }

    private fun windowColor(activity: Activity): Int = (activity.window.decorView.background as ColorDrawable).color
}
