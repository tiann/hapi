package app.hapi.data.send

import app.hapi.data.store.apiFor
import app.hapi.protocol.wire.SendMessageRequest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlinx.coroutines.test.runTest
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer

/** What goes on the wire for a send stopped on its wire, read off the socket. */
class AbortedSendWireTest {

    @Test
    fun `the page's own cancel carries automatic=1, and the user's own carries nothing`() = runTest {
        val server = MockWebServer()
        server.start()
        server.enqueue(MockResponse().setBody("""{"status":"cancelled","localId":null}"""))
        server.enqueue(MockResponse().setBody("""{"status":"cancelled","localId":"l-1"}"""))
        val api = apiFor(server)
        try {
            val ofThePage = api.cancelMessageOfThePage("s/1", "local-1")
            val ofTheUser = api.cancelMessage("s/1", "srv-1")

            assertEquals("cancelled", ofThePage.status)
            assertEquals("l-1", ofTheUser.localId)
            val first = server.takeRequest()
            val second = server.takeRequest()
            assertEquals("DELETE", first.method)
            // By its local id, and marked as the page's own: the hub leaves by it a row it cannot make out.
            assertEquals("/api/sessions/s%2F1/messages/local-1?automatic=1", first.path)
            assertEquals("DELETE", second.method)
            assertEquals("/api/sessions/s%2F1/messages/srv-1", second.path)
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun `the hub's word on a cancel it remembers is read, and asked for by local id`() = runTest {
        val server = MockWebServer()
        server.start()
        server.enqueue(MockResponse().setBody(
            """{"queuedLocalIds":["l-2"],"invokedLocalMessages":[{"localId":"l-3","invokedAt":9}],""" +
                """"indeterminateLocalIds":[],"cancelledBeforeArrivalLocalIds":["l-1"]}""",
        ))
        val api = apiFor(server)
        try {
            val state = api.getQueuedState("s1", listOf("l-1", "l-2", "l-3"))

            assertEquals(listOf("l-1"), state.cancelledBeforeArrivalLocalIds)
            assertEquals(listOf("l-2"), state.queuedLocalIds)
            assertEquals(9L, state.invokedLocalMessages.single().invokedAt)
            val request = server.takeRequest()
            assertEquals("POST", request.method)
            assertEquals("/api/sessions/s1/messages/queued-state", request.path)
            assertEquals("""{"localIds":["l-1","l-2","l-3"]}""", request.body.readUtf8())
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun `a hub that says nothing of remembered cancels is read as remembering none`() = runTest {
        val server = MockWebServer()
        server.start()
        server.enqueue(MockResponse().setBody("""{"queuedLocalIds":[],"invokedLocalMessages":[]}"""))
        val api = apiFor(server)
        try {
            assertEquals(emptyList(), api.getQueuedState("s1", listOf("l-1")).cancelledBeforeArrivalLocalIds)
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun `a send is read - the hub that took nothing in, having been told of a cancel, says so`() = runTest {
        val server = MockWebServer()
        server.start()
        // A request of a message the hub was already told to cancel: taken nothing in.
        server.enqueue(MockResponse().setBody("""{"ok":true,"cancelledBeforeArrival":true}"""))
        // A send the hub took.
        server.enqueue(MockResponse().setBody("""{"ok":true,"actualSessionId":"s1","createdAt":9}"""))
        val api = apiFor(server)
        try {
            assertEquals(false, api.postMessage("s1", SendMessageRequest(text = "stopped on the wire", localId = "local-1")))
            assertEquals(true, api.postMessage("s1", SendMessageRequest(text = "taken", localId = "local-2")))
            val request = server.takeRequest()
            assertEquals("POST", request.method)
            assertEquals("/api/sessions/s1/messages", request.path)
            assertEquals("""{"text":"stopped on the wire","localId":"local-1"}""", request.body.readUtf8())
        } finally {
            server.shutdown()
        }
    }
}
