package app.hapi.companion.feature.settings

import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * The Cursor automatic-retry row says one of two things when the hub did not
 * answer as asked (web `routes/settings/chat.tsx`): a refused write is the
 * setting sentence — "Setting was left unchanged." — while a failed read can
 * only report what the hub said about reading it.
 */
class CursorRetrySettingTest {

    @Test
    fun `a settled setting has nothing to say`() {
        assertEquals(CursorRetryFailure.None, cursorRetryFailure(CursorRetrySetting()))
        assertEquals(CursorRetryFailure.None, cursorRetryFailure(CursorRetrySetting(enabled = true)))
        assertEquals(CursorRetryFailure.None, cursorRetryFailure(CursorRetrySetting(enabled = false, pending = true)))
        assertEquals(CursorRetryFailure.None, cursorRetryFailure(CursorRetrySetting(enabled = true, error = "  ")))
    }

    @Test
    fun `a refused write is the setting's own sentence`() {
        // The ViewModel reconciles a failed write by reading the value back:
        // the setting is known, so the failure is about the setting.
        assertEquals(
            CursorRetryFailure.Sync,
            cursorRetryFailure(CursorRetrySetting(enabled = true, error = "HTTP 500: sync_failed")),
        )
    }

    @Test
    fun `a failed read keeps the hub's words`() {
        assertEquals(
            CursorRetryFailure.Detail,
            cursorRetryFailure(CursorRetrySetting(enabled = null, error = "HTTP 502: bad gateway")),
        )
    }
}
