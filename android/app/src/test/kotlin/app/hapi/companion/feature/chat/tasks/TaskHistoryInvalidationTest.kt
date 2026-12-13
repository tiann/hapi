package app.hapi.companion.feature.chat.tasks

import androidx.compose.material3.Surface
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.junit4.createComposeRule
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.data.store.TaskHistory
import kotlin.test.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The History panel re-asks while it is open when the session's tasks change
 * (web: `session-tasks-changed` invalidates the `sessionTasks` query the
 * History lives under, so React Query refetches it): the invalidation word is
 * the panel's key, and the runs are asked for again only when it moves.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35])
class TaskHistoryInvalidationTest {
    @get:Rule val compose = createComposeRule()

    @Test
    fun `a moved invalidation word asks for the runs again`() {
        var loads = 0
        val answer = TaskHistory.Runs(emptyList())
        val invalidate = mutableStateOf<Any?>(null)
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface {
                    TaskHistoryView(
                        source = TaskHistorySource { loads += 1; answer },
                        onUnsupported = {},
                        invalidateOn = invalidate.value,
                    )
                }
            }
        }
        compose.waitForIdle()
        assertEquals(1, loads, "asked once while shown")

        // The same word again: nothing new is said (the store dedups its generations).
        compose.runOnUiThread { invalidate.value = null }
        compose.waitForIdle()
        assertEquals(1, loads)

        // The store moved the generation: asked again, once.
        compose.runOnUiThread { invalidate.value = 2L }
        compose.waitForIdle()
        assertEquals(2, loads)
        compose.runOnUiThread { invalidate.value = 2L }
        compose.waitForIdle()
        assertEquals(2, loads, "the same generation asks nothing")
    }
}
