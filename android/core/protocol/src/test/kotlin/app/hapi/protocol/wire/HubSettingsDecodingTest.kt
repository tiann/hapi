package app.hapi.protocol.wire

import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * `GET /api/hub-settings` as the Settings → General "Session status
 * summaries" switch reads it. The two summary fields are optional on the
 * wire: an older hub omits them and the client must still decode (the
 * section stays hidden rather than showing a switch that cannot work).
 */
class HubSettingsDecodingTest {

    @Test
    fun `decodes the summary switches alongside the other hub settings`() {
        val settings = HapiJson.decodeFromString(
            HubSettingsResponse.serializer(),
            """
            {
              "sessionSummaryContract": true,
              "sessionSummaryInChat": false,
              "autoBridgeTransientModelErrors": true,
              "translateInputByDefault": true,
              "followUpDefault": "queue"
            }
            """,
        )
        assertTrue(settings.sessionSummaryContract == true)
        assertFalse(settings.sessionSummaryInChat == true)
        assertTrue(settings.autoBridgeTransientModelErrors == true)
        assertTrue(settings.translateInputByDefault)
    }

    @Test
    fun `older hub without the summary switches decodes with both null`() {
        val settings = HapiJson.decodeFromString(
            HubSettingsResponse.serializer(),
            """{"translateInputByDefault": true}""",
        )
        assertNull(settings.sessionSummaryContract)
        assertNull(settings.sessionSummaryInChat)
        assertTrue(settings.translateInputByDefault)
    }

    @Test
    fun `unknown keys from a newer hub are ignored`() {
        val settings = HapiJson.decodeFromString(
            HubSettingsResponse.serializer(),
            """
            {
              "sessionSummaryContract": false,
              "sessionSummaryInChat": true,
              "someFutureSwitch": true
            }
            """,
        )
        assertFalse(settings.sessionSummaryContract == true)
        assertTrue(settings.sessionSummaryInChat == true)
    }
}
