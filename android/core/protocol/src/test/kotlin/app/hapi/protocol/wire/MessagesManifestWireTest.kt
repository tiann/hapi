package app.hapi.protocol.wire

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlinx.serialization.encodeToString

class MessagesManifestWireTest {

    @Test
    fun `DecryptedMessage rowHash and MessagesPage rowHashes decode and round-trip cleanly`() {
        val raw = """
            {
              "messages": [
                {
                  "id": "m-1",
                  "seq": 10,
                  "createdAt": 1700000000,
                  "content": {"role": "user", "content": {"type": "text", "text": "hi"}},
                  "rowHash": "abcdef012345"
                }
              ],
              "page": {
                "direction": "latest",
                "limit": 200,
                "epoch": 7,
                "reset": false,
                "hasMore": true,
                "rowHashes": [
                  {"id": "m-1", "hash": "abcdef012345"},
                  {"id": "m-2", "hash": "998877665544"}
                ]
              }
            }
        """.trimIndent()

        val decoded = HapiJson.decodeFromString<MessagesResponse>(raw)
        assertEquals("abcdef012345", decoded.messages.single().rowHash)
        assertEquals(
            listOf(RowHashEntry("m-1", "abcdef012345"), RowHashEntry("m-2", "998877665544")),
            decoded.page.rowHashes,
        )

        val encoded = HapiJson.encodeToString(decoded)
        val reparsed = HapiJson.decodeFromString<MessagesResponse>(encoded)
        assertEquals(decoded, reparsed)
    }

    @Test
    fun `legacy hub responses without rowHash or rowHashes decode with null defaults`() {
        val raw = """
            {
              "messages": [
                {
                  "id": "m-legacy",
                  "seq": 1,
                  "createdAt": 1000,
                  "content": {"role": "user"}
                }
              ],
              "page": {
                "direction": "latest",
                "limit": 20,
                "epoch": 1,
                "reset": false,
                "hasMore": false
              }
            }
        """.trimIndent()

        val decoded = HapiJson.decodeFromString<MessagesResponse>(raw)
        assertNull(decoded.messages.single().rowHash)
        assertNull(decoded.page.rowHashes)
    }
}
