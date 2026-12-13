package app.hapi.data.api

import app.hapi.protocol.wire.SessionContentMatch
import app.hapi.protocol.wire.SessionContentSearchResponse
import app.hapi.protocol.wire.SessionContentSearchResult
import app.hapi.protocol.wire.SessionSummary
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class SessionContentSearchChunkingTest {
    @Test
    fun `empty scope produces no chunks and a single id stays intact`() {
        assertEquals(emptyList(), SessionContentSearchChunking.chunkSessionIds(emptyList()))
        assertEquals(listOf(listOf("会话")), SessionContentSearchChunking.chunkSessionIds(listOf("会话")))
    }

    @Test
    fun `scope array splits just above 192 KiB including brackets quotes and commas`() {
        val first = "a".repeat(192 * 1024 - 8) // ["first","b"] has eight other bytes.
        val exact = listOf(first, "b")
        assertEquals(listOf(exact), SessionContentSearchChunking.chunkSessionIds(exact))
        assertEquals(
            listOf(listOf(first), listOf("bc")),
            SessionContentSearchChunking.chunkSessionIds(listOf(first, "bc")),
        )
    }

    @Test
    fun `chunk sizing uses UTF-8 JSON bytes including escaped characters`() {
        val escaped = "é界🤖\"\\\n\u0001"
        // Two, three and four UTF-8 bytes, three two-byte escapes and one six-byte escape,
        // plus two quotes: 23 bytes. Add the brackets, comma, and the other id's quotes.
        val padding = "a".repeat(192 * 1024 - 23 - 5)
        val exact = listOf(padding, escaped)
        assertEquals(listOf(exact), SessionContentSearchChunking.chunkSessionIds(exact))
        assertEquals(
            listOf(listOf(padding), listOf(escaped + "x")),
            SessionContentSearchChunking.chunkSessionIds(listOf(padding, escaped + "x")),
        )
    }

    @Test
    fun `an individually oversized id stays whole in its own chunk`() {
        val large = "a".repeat(192 * 1024)
        assertEquals(
            listOf(listOf("before"), listOf(large), listOf("after")),
            SessionContentSearchChunking.chunkSessionIds(listOf("before", large, "after")),
        )
    }

    @Test
    fun `merge compares recency then seq then creation time then id before taking limit`() {
        val old = hit("old", Long.MIN_VALUE, Long.MAX_VALUE, Long.MAX_VALUE)
        val highSeq = hit("z", Long.MAX_VALUE, 5, 0)
        val newMatch = hit("y", Long.MAX_VALUE, 4, 2)
        val a = hit("a", Long.MAX_VALUE, 4, 1)
        val b = hit("b", Long.MAX_VALUE, 4, 1)
        val merged = SessionContentSearchChunking.merge(
            listOf(
                SessionContentSearchResponse(listOf(b, old, highSeq), hasPotentiallyIncompleteResults = false),
                SessionContentSearchResponse(listOf(a, newMatch), hasPotentiallyIncompleteResults = false),
            ),
            limit = 4,
        )

        assertEquals(listOf(highSeq, newMatch, a, b), merged.results)
        assertFalse(merged.hasPotentiallyIncompleteResults)
    }

    @Test
    fun `an empty chunk can still make the merged coverage incomplete`() {
        val result = hit("session", 1, 2, 3)
        val merged = SessionContentSearchChunking.merge(
            listOf(SessionContentSearchResponse(emptyList(), true), SessionContentSearchResponse(listOf(result), false)),
            limit = 1,
        )

        assertEquals(listOf(result), merged.results)
        assertTrue(merged.hasPotentiallyIncompleteResults)
        assertEquals(SessionContentSearchResponse(emptyList(), false), SessionContentSearchChunking.merge(emptyList(), 1))
    }

    private fun hit(id: String, updatedAt: Long, seq: Long, createdAt: Long) = SessionContentSearchResult(
        session = SessionSummary(id = id, updatedAt = updatedAt),
        match = SessionContentMatch("m-$id", "assistant", seq, createdAt, "needle", false),
    )
}
