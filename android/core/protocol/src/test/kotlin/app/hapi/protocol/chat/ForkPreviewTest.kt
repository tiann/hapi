package app.hapi.protocol.chat

import app.hapi.protocol.wire.DecryptedMessage
import app.hapi.protocol.wire.ForkBoundary
import app.hapi.protocol.wire.ForkPreviewCounts
import app.hapi.protocol.wire.ForkPreviewResponse
import app.hapi.protocol.wire.OptionalField
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

/**
 * Unit tests for [buildForkPreviewView] (`web/src/lib/forkPreview.ts`).
 */
class ForkPreviewTest {

    private fun userMsg(id: String, text: String, at: Long): DecryptedMessage = DecryptedMessage(
        id = id,
        seq = at,
        localId = "l-$id",
        createdAt = at,
        invokedAt = OptionalField.Present(at),
        content = buildJsonObject {
            put("role", "user")
            putJsonObject("content") {
                put("type", "text")
                put("text", text)
            }
        },
    )

    private fun agentMsg(id: String, text: String, at: Long): DecryptedMessage = DecryptedMessage(
        id = id,
        seq = at,
        createdAt = at,
        invokedAt = OptionalField.Present(at),
        content = buildJsonObject {
            put("role", "agent")
            putJsonObject("content") {
                put("type", "output")
                putJsonObject("data") {
                    put("type", "assistant")
                    putJsonObject("message") {
                        put("role", "assistant")
                        put("content", buildJsonArray {
                            add(buildJsonObject {
                                put("type", "text")
                                put("text", text)
                            })
                        })
                    }
                }
            }
        },
    )

    private fun agentEventMsg(id: String, at: Long): DecryptedMessage = DecryptedMessage(
        id = id,
        seq = at,
        createdAt = at,
        invokedAt = OptionalField.Present(at),
        content = buildJsonObject {
            put("role", "agent")
            putJsonObject("content") {
                put("type", "event")
                putJsonObject("data") {
                    put("type", "ready")
                }
            }
        },
    )

    private fun reasoningMsg(id: String, at: Long): DecryptedMessage = DecryptedMessage(
        id = id,
        seq = at,
        createdAt = at,
        invokedAt = OptionalField.Present(at),
        content = buildJsonObject {
            put("role", "agent")
            putJsonObject("content") {
                put("type", "output")
                putJsonObject("data") {
                    put("type", "assistant")
                    putJsonObject("message") {
                        put("role", "assistant")
                        put("content", buildJsonArray {
                            add(buildJsonObject {
                                put("type", "thinking")
                                put("thinking", "silent")
                            })
                        })
                    }
                }
            }
        },
    )

    @Test
    fun `compacts turns, merges same-role runs, truncates long text and caps at last 3 turns`() {
        val response = ForkPreviewResponse(
            mode = "message",
            boundary = ForkBoundary(mode = "message", messageLocalId = "l-u3", epoch = 1, tailSeq = 5),
            keptTail = listOf(
                userMsg("u1", "first question", 1),
                agentMsg("a1", "first answer", 2),
                userMsg("u2", "second   question", 3),
                agentMsg("a2a", "part A", 4),
                agentMsg("a2b", "part B " + "x".repeat(260), 5),
            ),
            excluded = listOf(userMsg("u3", "excluded boundary", 6)),
            counts = ForkPreviewCounts(kept = 5, excluded = 1),
        )
        val view = buildForkPreviewView(response)
        assertEquals("message", view.kind)
        assertEquals(3, view.keptTurns.size)
        assertEquals(ForkPreviewTurn("assistant", "first answer"), view.keptTurns[0])
        assertEquals(ForkPreviewTurn("user", "second question"), view.keptTurns[1])
        assertEquals("assistant", view.keptTurns[2].role)
        assertEquals(241, view.keptTurns[2].text.length)
        assertTrue(view.keptTurns[2].text.endsWith("…"))
        assertEquals("excluded boundary", view.boundaryText)
        assertTrue(view.excludedTurns.isEmpty())
        assertTrue(view.prefixTruncated)
    }

    @Test
    fun `skips agent events without marking incomplete while non-text content marks prefixTruncated`() {
        val withEvent = buildForkPreviewView(
            ForkPreviewResponse(
                mode = "current",
                boundary = ForkBoundary(mode = "current", epoch = 1, tailSeq = 2),
                keptTail = listOf(userMsg("u1", "hello", 1), agentEventMsg("e1", 2)),
                excluded = emptyList(),
                counts = ForkPreviewCounts(kept = 2, excluded = 0),
            ),
        )
        assertFalse(withEvent.prefixTruncated)
        assertNull(withEvent.boundaryText)

        val withReasoning = buildForkPreviewView(
            ForkPreviewResponse(
                mode = "current",
                boundary = ForkBoundary(mode = "current", epoch = 1, tailSeq = 2),
                keptTail = listOf(userMsg("u1", "hello", 1), reasoningMsg("r1", 2)),
                excluded = emptyList(),
                counts = ForkPreviewCounts(kept = 2, excluded = 0),
            ),
        )
        assertTrue(withReasoning.prefixTruncated)
    }

    @Test
    fun `rewind quotes boundary once and puts later rows into excludedTurns with truncation counts`() {
        val view = buildForkPreviewView(
            ForkPreviewResponse(
                mode = "rewind",
                boundary = ForkBoundary(mode = "rewind", messageLocalId = "l-u2", epoch = 2, tailSeq = 4),
                keptTail = listOf(userMsg("u1", "kept prompt", 1)),
                excluded = listOf(
                    userMsg("u2", "rewind boundary", 2),
                    agentMsg("a2", "deleted reply", 3),
                ),
                counts = ForkPreviewCounts(kept = 1, excluded = 5),
            ),
        )
        assertEquals("rewind", view.kind)
        assertEquals("rewind boundary", view.boundaryText)
        assertEquals(listOf(ForkPreviewTurn("assistant", "deleted reply")), view.excludedTurns)
        assertTrue(view.excludedTruncated)
        assertEquals(3, view.excludedHidden)
    }
}
