package app.hapi.protocol.wire

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class CancelMessageResponseTest {

    @Test
    fun `decodes cancelled response with unconfirmed flag`() {
        val unconfirmed = HapiJson.decodeFromString<CancelMessageResponse>(
            """{"status":"cancelled","localId":"loc-1","unconfirmed":true}""",
        )
        assertEquals("cancelled", unconfirmed.status)
        assertEquals("loc-1", unconfirmed.localId)
        assertEquals(true, unconfirmed.unconfirmed)
        assertTrue(unconfirmed.isUnconfirmedCancel)

        val confirmed = HapiJson.decodeFromString<CancelMessageResponse>(
            """{"status":"cancelled","localId":"loc-2","unconfirmed":false}""",
        )
        assertEquals(false, confirmed.unconfirmed)
        assertFalse(confirmed.isUnconfirmedCancel)

        val omitted = HapiJson.decodeFromString<CancelMessageResponse>(
            """{"status":"cancelled","localId":"loc-3"}""",
        )
        assertNull(omitted.unconfirmed)
        assertFalse(omitted.isUnconfirmedCancel)

        val busy = HapiJson.decodeFromString<CancelMessageResponse>(
            """{"status":"busy","localId":"loc-4","unconfirmed":true}""",
        )
        assertEquals("busy", busy.status)
        assertFalse(busy.isUnconfirmedCancel)
    }
}
