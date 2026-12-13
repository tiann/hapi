package app.hapi.protocol.wire

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.test.assertFalse
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * The queue's delivery word on the wire: `AgentState.
 * codexCompactionPendingMessageIds`, `DecryptedMessage.deliveryPending`, the
 * `messages-indeterminate {dispatching}` SSE marker, and the queued-state
 * answer's `dispatchingLocalIds` (web evidence: `shared/src/schemas.ts`,
 * `shared/src/apiTypes.ts`, hub `delivery_state = 'dispatching'`).
 */
class QueueDeliveryWireTest {

    // ------------------------------------------------------ agent state --

    @Test
    fun `agent state decodes the compaction pending local ids`() {
        val state = HapiJson.decodeFromString(
            AgentState.serializer(),
            """{"steeringActive":true,"codexCompactionPendingMessageIds":["l-1","l-2"]}""",
        )
        assertEquals(listOf("l-1", "l-2"), state.codexCompactionPendingMessageIds)
    }

    @Test
    fun `agent state leaves the compaction ids absent or null`() {
        assertNull(HapiJson.decodeFromString(AgentState.serializer(), """{}""").codexCompactionPendingMessageIds)
        assertNull(
            HapiJson.decodeFromString(
                AgentState.serializer(),
                """{"codexCompactionPendingMessageIds":null}""",
            ).codexCompactionPendingMessageIds,
        )
    }

    // ---------------------------------------------------- decrypted rows --

    @Test
    fun `a queued row decodes deliveryPending only when literally true`() {
        fun row(extra: String) =
            """{"id":"srv-1","createdAt":1000,"invokedAt":null,"localId":"l-1"""" + extra + "}"
        val pending = HapiJson.decodeFromString(DecryptedMessage.serializer(), row(""","deliveryPending":true"""))
        assertEquals(true, pending.deliveryPending)
        // The hub never writes false; an old client's echo of it is not one.
        val notPending = HapiJson.decodeFromString(DecryptedMessage.serializer(), row(""","deliveryPending":false"""))
        assertNull(notPending.deliveryPending)
        val absent = HapiJson.decodeFromString(DecryptedMessage.serializer(), row(""))
        assertNull(absent.deliveryPending)
    }

    @Test
    fun `deliveryPending round-trips through the serializer only when true`() {
        val content = buildJsonObject { put("role", "user") }
        val written = HapiJson.encodeToString(
            DecryptedMessage.serializer(),
            DecryptedMessage(id = "srv-1", createdAt = 1, content = content, deliveryPending = true),
        )
        assertTrue(written.contains("\"deliveryPending\":true"), written)
        val back = HapiJson.decodeFromString(DecryptedMessage.serializer(), written)
        assertEquals(true, back.deliveryPending)

        val without = HapiJson.encodeToString(
            DecryptedMessage.serializer(),
            DecryptedMessage(id = "srv-1", createdAt = 1, content = content),
        )
        assertFalse(without.contains("deliveryPending"), without)
    }

    @Test
    fun `an unknown deliveryPending shape degrades to absent`() {
        val row = HapiJson.decodeFromString(
            DecryptedMessage.serializer(),
            """{"id":"srv-1","createdAt":1000,"invokedAt":null,"deliveryPending":"yes"}""",
        )
        assertNull(row.deliveryPending)
    }

    // ---------------------------------------------------------- SSE frame --

    @Test
    fun `messages-indeterminate decodes the dispatching marker and defaults it to false`() {
        val dispatching = assertIs<SyncEvent.MessagesIndeterminate>(
            SyncEvents.parse(
                """{"type":"messages-indeterminate","sessionId":"s-1","localIds":["a"],"dispatching":true}""",
            )
        )
        assertTrue(dispatching.dispatching)
        assertEquals(listOf("a"), dispatching.localIds)

        // Older clients conservatively retain the unresolved row: absent means false.
        val unknown = assertIs<SyncEvent.MessagesIndeterminate>(
            SyncEvents.parse("""{"type":"messages-indeterminate","sessionId":"s-1","localIds":["a"]}"""),
        )
        assertFalse(unknown.dispatching)

        // The web's safeParse drops a frame with a wrong-typed marker; the
        // Kotlin port degrades it the same way rather than guessing.
        assertIs<SyncEvent.Unknown>(
            SyncEvents.parse("""{"type":"messages-indeterminate","sessionId":"s-1","localIds":["a"],"dispatching":"yes"}"""),
        )
    }

    // ---------------------------------------------------- queued-state ask --

    @Test
    fun `queued-state answer decodes the dispatching subset`() {
        val answer = HapiJson.decodeFromString(
            QueuedStateResponse.serializer(),
            """
            {
              "queuedLocalIds": ["q-1"],
              "indeterminateLocalIds": ["q-1", "d-1", "u-1"],
              "dispatchingLocalIds": ["d-1"],
              "invokedLocalMessages": []
            }
            """,
        )
        assertEquals(listOf("d-1"), answer.dispatchingLocalIds)
        assertEquals(listOf("q-1", "d-1", "u-1"), answer.indeterminateLocalIds)

        // An older hub omits the key: empty, not null.
        val older = HapiJson.decodeFromString(
            QueuedStateResponse.serializer(),
            """{"queuedLocalIds":["q-1"],"invokedLocalMessages":[]}""",
        )
        assertTrue(older.dispatchingLocalIds.isEmpty())
    }
}
