package app.hapi.companion.feature.sessions

import app.hapi.protocol.wire.NativeIdDedup
import app.hapi.protocol.wire.NativeIdDedupIdentity
import app.hapi.protocol.wire.SessionMetadata
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SessionSummaryMetadata
import app.hapi.protocol.wire.SummaryText
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * JVM tests for the sidebar visibility rules — semantics pinned to
 * `prepareSidebarSessions` / `getSessionDedupKey` / `isSidebarEmptySessionStub`
 * in `web/src/components/SessionList.tsx`.
 */
class SessionListFiltersTest {
    private fun summary(
        id: String,
        updatedAt: Long = 0,
        active: Boolean = false,
        name: String? = null,
        summaryText: String? = null,
        flavor: String? = "claude",
        agentSessionId: String? = null,
        machineId: String? = "m1",
        pinned: Boolean? = null,
        globalPinned: Boolean? = null,
        hasConversationContent: Boolean = true,
    ): SessionSummary = SessionSummary(
        id = id,
        active = active,
        updatedAt = updatedAt,
        hasConversationContent = hasConversationContent,
        pinned = pinned,
        globalPinned = globalPinned,
        metadata = SessionSummaryMetadata(
            name = name,
            path = "/repo/app",
            summary = summaryText?.let { SummaryText(it) },
            flavor = flavor,
            machineId = machineId,
            agentSessionId = agentSessionId,
            nativeIdDedup = hubIdentity(flavor, machineId, agentSessionId),
        ),
    )

    /** The identity the hub resolves for a row holding [nativeId] in its flavor's field (Codex's without a flavor). */
    private fun hubIdentity(flavor: String?, machineId: String?, nativeId: String?): NativeIdDedupIdentity? {
        if (nativeId == null) return null
        val base = SessionMetadata(path = "/repo/app", host = "h", flavor = flavor, machineId = machineId)
        val full = when (flavor) {
            "claude" -> base.copy(claudeSessionId = nativeId)
            "cursor" -> base.copy(cursorSessionId = nativeId)
            "gemini" -> base.copy(geminiSessionId = nativeId)
            "hermes" -> base.copy(hermesSessionId = nativeId)
            "kimi" -> base.copy(kimiSessionId = nativeId)
            "dsh" -> base.copy(dshSessionId = nativeId)
            else -> base.copy(codexSessionId = nativeId)
        }
        return NativeIdDedup.resolve(full)
    }

    // ------------------------------------------------------------ dedup key --

    @Test
    fun `dedup key follows the hub identity, not the flattened agent id`() {
        val key = { s: SessionSummary -> SessionListFilters.getSessionDedupKey(s) }
        assertEquals(key(summary("a", agentSessionId = "agent-1")), key(summary("b", agentSessionId = "agent-1")))
        // Machine-scoped ids never collapse without a recorded machine, or across machines.
        assertNull(key(summary("s", agentSessionId = "agent-1", machineId = null)))
        assertFalse(key(summary("a", agentSessionId = "agent-1", machineId = "m1")) == key(summary("b", agentSessionId = "agent-1", machineId = "m2")))
        // Raw values are compared untrimmed, as the hub compares them.
        assertFalse(key(summary("a", agentSessionId = " agent-1 ")) == key(summary("b", agentSessionId = "agent-1")))
        assertNull(key(summary("s", agentSessionId = null)))
        // A row without the hub identity never collapses, whatever its flattened id.
        assertNull(key(summary("s", agentSessionId = "agent-1").let { it.copy(metadata = it.metadata?.copy(nativeIdDedup = null)) }))
    }

    @Test
    fun `Hermes duplicates collapse only on the same machine`() {
        val rows = listOf(
            summary("first", flavor = "hermes", agentSessionId = "copied", machineId = "one"),
            summary("old", flavor = "hermes", agentSessionId = "copied", machineId = "two"),
            summary("new", updatedAt = 10, flavor = "hermes", agentSessionId = "copied", machineId = "two"),
        )
        assertEquals(listOf("first", "new"), SessionListFilters.deduplicateSessionsByAgentId(rows).map { it.id })
    }

    @Test
    fun `Kimi and DSH rows with the same id stay visible because clients never collapse them`() {
        for (flavor in listOf("kimi", "dsh")) {
            val first = summary("$flavor-a", updatedAt = 100, flavor = flavor, agentSessionId = "shared")
            val second = summary("$flavor-b", updatedAt = 200, flavor = flavor, agentSessionId = "shared")
            assertEquals(
                setOf("$flavor-a", "$flavor-b"),
                SessionListFilters.prepareSidebarSessions(listOf(first, second)).map { it.id }.toSet(),
            )
        }
    }

    @Test
    fun `machine and native ids containing delimiters do not join keys`() {
        val west = summary("west", flavor = "cursor", machineId = "runner:west", agentSessionId = "thread")
        val runner = summary("runner", flavor = "cursor", machineId = "runner", agentSessionId = "west:thread")
        assertEquals(
            setOf("west", "runner"),
            SessionListFilters.deduplicateSessionsByAgentId(listOf(west, runner)).map { it.id }.toSet(),
        )
    }

    @Test
    fun `dedup keeps the newest view and passes keyless sessions through`() {
        val stale = summary("stale", updatedAt = 500, agentSessionId = "agent-1", name = "Old")
        val fresh = summary("fresh", updatedAt = 900, agentSessionId = "agent-1", name = "New")
        val keyless = summary("keyless", updatedAt = 700, name = "Keyless")
        val result = SessionListFilters.deduplicateSessionsByAgentId(listOf(stale, fresh, keyless))
        assertEquals(listOf("keyless", "fresh"), result.map { it.id })
    }

    @Test
    fun `dedup winner prefers active over recency and selection over pins`() {
        // Active beats newer.
        val oldActive = summary("old-active", updatedAt = 100, active = true, agentSessionId = "a-1")
        val newIdle = summary("new-idle", updatedAt = 900, agentSessionId = "a-1")
        assertEquals(
            "old-active",
            SessionListFilters.deduplicateSessionsByAgentId(listOf(newIdle, oldActive)).single().id,
        )

        // Selection keeps the user's open row visible.
        val selected = summary("selected", updatedAt = 100, agentSessionId = "a-1")
        val other = summary("other", updatedAt = 900, agentSessionId = "a-1")
        assertEquals(
            "selected",
            SessionListFilters.deduplicateSessionsByAgentId(listOf(other, selected), selectedSessionId = "selected").single().id,
        )

        // An explicit pin survives when recency would otherwise choose.
        val pinned = summary("pinned", updatedAt = 100, agentSessionId = "a-1", pinned = true)
        val newer = summary("newer", updatedAt = 900, agentSessionId = "a-1")
        assertEquals(
            "pinned",
            SessionListFilters.deduplicateSessionsByAgentId(listOf(newer, pinned)).single().id,
        )
    }

    @Test
    fun `keeps a live flavorless Claude row beside a live labeled duplicate`() {
        val labeled = summary(
            id = "labeled",
            updatedAt = 200,
            active = true,
            flavor = "claude",
            agentSessionId = "claude-1",
        )
        val flavorless = summary(id = "flavorless", updatedAt = 100, active = true, flavor = null)
            .let { row ->
                val identity = NativeIdDedup.resolve(
                    SessionMetadata(
                        path = "/repo/app",
                        host = "h",
                        flavor = null,
                        machineId = "m1",
                        claudeSessionId = "claude-1",
                    ),
                )
                row.copy(metadata = row.metadata?.copy(nativeIdDedup = identity))
            }

        assertEquals(
            SessionListFilters.getSessionDedupKey(labeled),
            SessionListFilters.getSessionDedupKey(flavorless),
        )
        assertEquals(
            listOf("labeled", "flavorless"),
            SessionListFilters.prepareSidebarSessions(listOf(labeled, flavorless)).map { it.id },
        )
    }

    @Test
    fun `keeps a live flavorless Codex row beside a live labeled duplicate`() {
        val labeled = summary(
            id = "labeled",
            updatedAt = 200,
            active = true,
            flavor = "codex",
            agentSessionId = "thread-1",
        )
        val flavorless = summary(id = "flavorless", updatedAt = 100, active = true, flavor = null)
            .let { row ->
                val identity = NativeIdDedup.resolve(
                    SessionMetadata(
                        path = "/repo/app",
                        host = "h",
                        flavor = null,
                        machineId = "m1",
                        codexSessionId = "thread-1",
                    ),
                )
                row.copy(metadata = row.metadata?.copy(nativeIdDedup = identity))
            }

        assertEquals(
            SessionListFilters.getSessionDedupKey(labeled),
            SessionListFilters.getSessionDedupKey(flavorless),
        )
        assertEquals(
            listOf("labeled", "flavorless"),
            SessionListFilters.prepareSidebarSessions(listOf(labeled, flavorless)).map { it.id },
        )
    }

    @Test
    fun `keeps every live flavorless Pi row visible in a legacy-only group`() {
        fun piRow(id: String, updatedAt: Long): SessionSummary {
            val identity = NativeIdDedup.resolve(
                SessionMetadata(
                    path = "/repo/app",
                    host = "h",
                    flavor = null,
                    machineId = "m1",
                    piSessionId = "pi-1",
                ),
            )
            return summary(id = id, updatedAt = updatedAt, active = true, flavor = null)
                .let { row -> row.copy(metadata = row.metadata?.copy(nativeIdDedup = identity)) }
        }
        val first = piRow("pi-a", updatedAt = 100)
        val second = piRow("pi-b", updatedAt = 200)

        assertEquals(
            SessionListFilters.getSessionDedupKey(first),
            SessionListFilters.getSessionDedupKey(second),
        )
        assertEquals(
            listOf("pi-b", "pi-a"),
            SessionListFilters.prepareSidebarSessions(listOf(first, second)).map { it.id },
        )
    }

    @Test
    fun `same agent id under different flavors does not collapse`() {
        val claudeView = summary("claude", updatedAt = 900, flavor = "claude", agentSessionId = "shared")
        val codexView = summary("codex", updatedAt = 800, flavor = "codex", agentSessionId = "shared")
        assertEquals(
            setOf("claude", "codex"),
            SessionListFilters.deduplicateSessionsByAgentId(listOf(claudeView, codexView)).map { it.id }.toSet(),
        )
    }

    // ---------------------------------------------------------- stub rules --

    @Test
    fun `stub = inactive, conversation-less, no title signal, no agent id`() {
        assertTrue(SessionListFilters.isSidebarEmptySessionStub(summary("s", hasConversationContent = false)))
        // Conversation content beats every other signal.
        assertFalse(SessionListFilters.isSidebarEmptySessionStub(summary("s", hasConversationContent = true)))
        // Active sessions are never stubs (hub's live "new session" view).
        assertFalse(SessionListFilters.isSidebarEmptySessionStub(summary("s", active = true, hasConversationContent = false)))
        // A name or summary text is a title signal.
        assertFalse(SessionListFilters.isSidebarEmptySessionStub(summary("s", hasConversationContent = false, name = "Named")))
        assertFalse(SessionListFilters.isSidebarEmptySessionStub(summary("s", hasConversationContent = false, summaryText = "Started")))
        // An agent session id means the agent side already exists.
        assertFalse(SessionListFilters.isSidebarEmptySessionStub(summary("s", hasConversationContent = false, agentSessionId = "agent-9")))
        // No metadata at all → stub.
        assertTrue(
            SessionListFilters.isSidebarEmptySessionStub(
                SessionSummary(id = "s", active = false, hasConversationContent = false),
            ),
        )
    }

    @Test
    fun `selected active and pinned rows are never hidden`() {
        val stub = summary("stub", hasConversationContent = false)
        assertTrue(SessionListFilters.shouldShowSessionInSidebar(stub, selectedSessionId = "stub"))
        assertTrue(SessionListFilters.shouldShowSessionInSidebar(summary("a", active = true, hasConversationContent = false)))
        assertTrue(SessionListFilters.shouldShowSessionInSidebar(summary("p", pinned = true, hasConversationContent = false)))
        assertTrue(SessionListFilters.shouldShowSessionInSidebar(summary("g", globalPinned = true, hasConversationContent = false)))
        // Same stub with no protecting state stays hidden.
        assertFalse(SessionListFilters.shouldShowSessionInSidebar(stub))
    }

    @Test
    fun `prepareSidebarSessions dedups first then hides stubs`() {
        val result = SessionListFilters.prepareSidebarSessions(
            listOf(
                summary("stub", hasConversationContent = false),
                summary("stale", updatedAt = 500, agentSessionId = "a-1", name = "Old"),
                summary("fresh", updatedAt = 900, agentSessionId = "a-1", name = "New"),
                summary("plain", updatedAt = 100, name = "Plain"),
            ),
        )
        // Keyless rows keep their input order ahead of the dedup winners; the
        // caller re-applies the canonical sort afterwards.
        assertEquals(listOf("plain", "fresh"), result.map { it.id })
    }

    @Test
    fun `a newer empty stub does not hide the visible Pi row it shares an identity with`() {
        fun piRow(id: String, updatedAt: Long, flavor: String?, hasConversationContent: Boolean): SessionSummary {
            val full = SessionMetadata(path = "/repo/app", host = "h", flavor = flavor, machineId = "m1", piSessionId = "pi-1")
            return SessionSummary(
                id = id,
                active = false,
                updatedAt = updatedAt,
                hasConversationContent = hasConversationContent,
                metadata = SessionSummaryMetadata(
                    path = "/repo/app",
                    flavor = flavor,
                    machineId = "m1",
                    // The summary shows no id for a flavorless row holding only a Pi id.
                    agentSessionId = if (flavor == "pi") "pi-1" else null,
                    nativeIdDedup = NativeIdDedup.resolve(full),
                ),
            )
        }
        val history = piRow("pi-history", updatedAt = 100, flavor = "pi", hasConversationContent = true)
        val stub = piRow("flavorless-stub", updatedAt = 200, flavor = null, hasConversationContent = false)
        assertEquals(SessionListFilters.getSessionDedupKey(history), SessionListFilters.getSessionDedupKey(stub))
        assertTrue(SessionListFilters.isSidebarEmptySessionStub(stub))

        val result = SessionListFilters.prepareSidebarSessions(listOf(history, stub))
        assertEquals(listOf("pi-history"), result.map { it.id })
    }
}
