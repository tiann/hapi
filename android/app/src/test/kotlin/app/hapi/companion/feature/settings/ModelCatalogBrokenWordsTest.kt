package app.hapi.companion.feature.settings

import androidx.compose.material3.Surface
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.wire.ModelCatalogStatusResponse
import kotlin.test.Test
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The model list's broken states (web `BROKEN_WORDS`): each way the hub says
 * the list is broken has its own pair of words — the migration that could not
 * clear the old keys, and a list that is the wrong shape and could not even
 * be set aside — and a value the web has not worded yet falls back to the
 * generic pair.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35])
class ModelCatalogBrokenWordsTest {
    @get:Rule val compose = createComposeRule()

    private fun mount(broken: String?) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface {
                    SettingsModelsContent(
                        state = ModelCatalogScreenState(
                            loading = false,
                            status = ModelCatalogStatusResponse(broken = broken, catalog = null),
                        ),
                        onBack = {},
                        onRetry = {},
                        onToggleModelShown = { _, _ -> },
                        onToggleManyShown = { _, _ -> },
                        onRenameSource = { _, _ -> },
                        onSetSourceAddress = { _, _ -> },
                        onSetSourceFastModel = { _, _ -> },
                        onSetSourceContext1m = { _, _ -> },
                        onDiscoverSource = {},
                        onDeleteSource = {},
                        onAddModel = { _, _, _ -> },
                        onRenameModel = { _, _ -> },
                        onDeleteModel = {},
                        onRecollectMachine = {},
                        onRecollectAll = {},
                        onProbeMachine = {},
                        onForgetMachine = {},
                        onAcknowledgeUnreadable = {},
                        onDisableCatalog = {},
                        onSelectCallsMachine = {},
                        onRefreshCalls = {},
                    )
                }
            }
        }
        compose.waitForIdle()
    }

    @Test
    fun `a migration that could not clear the old keys says the web's pair`() {
        mount("migration-failed")
        compose.onNodeWithText("The model list is broken").assertExists()
        compose.onNodeWithText(
            "The hub could not clear the keys an older version of hapi kept in the list, though it tried twice. " +
                "Until it is repaired by hand, it is not read, not changed and not used; the hub's log says which step failed.",
        ).assertExists()
    }

    @Test
    fun `a list that could not be set aside says its own pair`() {
        mount("unreadable-not-set-aside")
        compose.onNodeWithText("The model list could not be read, and could not be set aside").assertExists()
        compose.onNodeWithText(
            "The list kept in the hub's settings is not the shape this version reads, and the hub could not move it aside " +
                "(the disk is full, or not writable). Nothing was changed: the list is still there as it was. " +
                "Free some space, or make the disk writable, then restart the hub; the page then asks you to confirm, " +
                "and the list is built again.",
        ).assertExists()
    }

    @Test
    fun `a broken value without its own words keeps the generic pair`() {
        mount("a-way-not-worded-yet")
        compose.onNodeWithText("Catalog could not be read").assertExists()
        compose.onNodeWithText("The stored catalog could not be read or set aside. Fix the hub settings file and restart.").assertExists()
    }
}
