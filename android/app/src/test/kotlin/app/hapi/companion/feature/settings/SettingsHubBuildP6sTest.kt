package app.hapi.companion.feature.settings

import androidx.compose.material3.Surface
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import app.hapi.companion.BuildConfig
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.wire.HapiJson
import app.hapi.protocol.wire.HubHealthResponse
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P6s C: the hub's own build, from `/health.version`, in Settings → About and in
 * the General page's hub row.
 *
 * The app's version is a different program's number, and a page that printed it
 * under "Hub build" answered a question nobody asked (2026-12-11 audit, D8). A
 * hub installed without a tag, and one from before the field, name nothing: the
 * row says so with the stand-in — and never with the app's version, nor with the
 * protocol version read as if it were a build.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en")
class SettingsHubBuildP6sTest {
    @get:Rule val compose = createComposeRule()

    @Test
    fun `the about page names the hub's build when the hub gave one`() {
        mountAbout(AboutHubBuild.Loaded("v29.247-stack"))

        compose.onNodeWithText("Hub build").assertExists()
        compose.onNodeWithText("v29.247-stack").assertExists()
        // The stand-in belongs to a hub that named nothing, not to one that did.
        compose.onNodeWithText("—").assertDoesNotExist()
    }

    @Test
    fun `a hub that named no build leaves the stand-in, not the app's version`() {
        mountAbout(AboutHubBuild.Loaded(null))

        // The app's own version has its own row above this one; the hub's row says it has nothing to say — and the
        // value it would otherwise print is the app's, which is a different program's number.
        compose.onNodeWithTag("settings-about-hub-build", useUnmergedTree = true).assertExists()
        compose.onNodeWithText("—").assertExists()
    }

    @Test
    fun `a hub that could not be asked claims nothing about its build`() {
        mountAbout(AboutHubBuild.Failed)

        compose.onNodeWithText("—").assertExists()
        assertNull(hubBuildValue(AboutHubBuild.Failed))
        assertNull(hubBuildValue(AboutHubBuild.Unknown))
        assertEquals("v29.247-stack", hubBuildValue(AboutHubBuild.Loaded("v29.247-stack")))
    }

    @Test
    fun `the general page's hub row carries the build, and says nothing where the hub did not`() {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface {
                    androidx.compose.foundation.layout.Column {
                        app.hapi.companion.ui.components.Text(
                            text = hubHealthLine(HubHealthResponse(status = "ok", protocolVersion = 1, version = "v29.247-stack")),
                        )
                        app.hapi.companion.ui.components.Text(
                            text = hubHealthLine(HubHealthResponse(status = "ok", protocolVersion = 1, version = null)),
                        )
                    }
                }
            }
        }
        compose.waitForIdle()

        compose.onNodeWithText("Status: ok · protocol v1 · build v29.247-stack").assertExists()
        // An older hub: the line is what it always was, and nothing is invented for the build.
        compose.onNodeWithText("Status: ok · protocol v1").assertExists()
    }

    @Test
    fun `a health answer without the field decodes, and a blank one is no build`() {
        val older = HapiJson.decodeFromString(
            HubHealthResponse.serializer(),
            """{"status":"ok","protocolVersion":1,"capabilities":{"workGraph":true}}""",
        )
        val blank = HapiJson.decodeFromString(
            HubHealthResponse.serializer(),
            """{"status":"ok","protocolVersion":1,"version":"  "}""",
        )
        val named = HapiJson.decodeFromString(
            HubHealthResponse.serializer(),
            """{"status":"ok","protocolVersion":1,"version":"v29.247-stack","capabilities":{"modelRelay":true}}""",
        )

        assertNull(older.buildName)
        assertNull(blank.buildName)
        assertEquals("v29.247-stack", named.buildName)
        assertEquals(true, named.capabilities?.modelRelay)
    }

    private fun mountAbout(hubBuild: AboutHubBuild) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface {
                    SettingsAboutContent(
                        onBack = {},
                        onExportBackup = {},
                        onImportBackup = {},
                        hubBuild = hubBuild,
                    )
                }
            }
        }
        compose.waitForIdle()
    }
}
