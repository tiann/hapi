package app.hapi.companion.feature.chat

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import app.hapi.companion.R
import app.hapi.data.api.ApiError
import java.io.IOException
import java.net.SocketTimeoutException
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * Web `lib/sessionResume.ts`'s `resumeFailure` and `lib/requestFailure.ts`, ported: what is said of a
 * resume that did not happen, in each of the cases the web tells apart (`sessionResume.test.ts`,
 * "what is said of a resume that did not happen").
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class ResumeFailuresTest {
    private val context: Context = ApplicationProvider.getApplicationContext()

    private fun hub(status: Int, code: String, error: String) =
        ApiError(status, code = code, body = """{"error":"$error","code":"$code"}""")

    @Test
    fun `says the session cannot be resumed right now when the hub answers resume_unavailable, not the HTTP line`() {
        val words = resumeFailure(hub(409, "resume_unavailable", "Session metadata missing path"))
        assertEquals(ResumeFailure.Unavailable, words)
        assertEquals("This session cannot be resumed right now", context.getString(words.title))
        assertEquals(
            "The server lacks what it needs to resume this session, or something else has to finish first. Try again later.",
            words.body(context),
        )
        assertEquals("This session cannot be resumed right now, so the message was not sent. Try again later.", words.message(context))
        assertTrue(words.message(context) != context.getString(R.string.chat_send_error_session_inactive))
    }

    @Test
    fun `says the machine is offline when the hub has no machine online for the session`() {
        val words = resumeFailure(hub(503, "no_machine_online", "No machine online"))
        assertEquals(ResumeFailure.NoMachine, words)
        assertEquals("The session could not be resumed: its machine is offline", context.getString(words.title))
        assertEquals("Try again once it is back.", words.body(context))
        assertEquals("The session could not be resumed because its machine is offline, so the message was not sent.", words.message(context))
    }

    @Test
    fun `says the server could not be reached when the line failed, in the page's words`() {
        val words = resumeFailure(IOException("failed to connect"))
        assertEquals(ResumeFailure.Unreachable, words)
        assertEquals("Resume failed", context.getString(words.title))
        assertEquals("Could not reach the server. Check the connection and try again.", words.body(context))
        assertEquals("The server could not be reached, so the session was not resumed and the message was not sent.", words.message(context))
        assertTrue(words.neverAnswered)
    }

    @Test
    fun `says how long it waited when the page gave up on the answer`() {
        val words = resumeFailure(RequestTimedOutException(30))
        assertEquals(ResumeFailure.NoAnswer(30), words)
        assertEquals("Resume failed", context.getString(words.title))
        assertEquals("The server did not answer within 30 seconds. Check the connection and try again.", words.body(context))
        assertEquals("The session could not be resumed, so the message was not sent.", words.message(context))
    }

    @Test
    fun `keeps the hub's own sentence when it refused for another reason`() {
        val words = resumeFailure(hub(500, "resume_failed", "Archived fork is pending"))
        assertEquals(ResumeFailure.Refused("Archived fork is pending"), words)
        assertEquals("Resume failed", context.getString(words.title))
        assertEquals("Archived fork is pending", words.body(context))
    }

    @Test
    fun `a refusal whose body says nothing falls back to the page's sentence`() {
        val words = resumeFailure(ApiError(503, code = "rpc_target_missing", body = null))
        assertEquals(ResumeFailure.Refused("rpc_target_missing"), words)
        assertEquals("rpc_target_missing", words.body(context))
        assertEquals(ResumeFailure.Refused(""), resumeFailure(ApiError(500, body = "   ")))
        assertEquals("Operation failed. Please try again.", ResumeFailure.Refused("").body(context))
    }

    @Test
    fun `a read that ran out of time is a line failure like any other`() {
        // OkHttp's own timeouts are IOExceptions: said as unreachable, as the web's `TypeError('Failed to fetch')` is.
        assertEquals(ResumeFailure.Unreachable, resumeFailure(SocketTimeoutException("timeout")))
    }

    @Test
    fun `the session-inactive refusal is its own case, with the web's sentence and no toast title of its own`() {
        val words = ResumeFailure.SessionInactive
        assertEquals("This session is archived. Reopen it to send your message.", words.message(context))
    }
}
