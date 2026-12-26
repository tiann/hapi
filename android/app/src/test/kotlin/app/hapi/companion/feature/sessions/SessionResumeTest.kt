package app.hapi.companion.feature.sessions

import app.hapi.protocol.wire.SessionMetadata
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Port of `web/src/lib/sessionResume.test.ts` — the full state matrix for
 * flavor × agent-id × cursor `onDisk`, and the reopen-gate precedence
 * (only a definitive `onDisk:false` disables; probe errors soft-allow,
 * tiann/hapi#1084).
 */
class SessionResumeTest {

    /** Web `makeSession` mirror: default fixture is an inactive cursor session. */
    private fun metadata(
        flavor: String? = "cursor",
        path: String = "/tmp/project",
        host: String = "localhost",
        claudeSessionId: String? = null,
        codexSessionId: String? = null,
        geminiSessionId: String? = null,
        opencodeSessionId: String? = null,
        grokSessionId: String? = null,
        agySessionId: String? = null,
        cursorSessionId: String? = null,
        kimiSessionId: String? = null,
        copilotSessionId: String? = null,
        piSessionId: String? = null,
        dshSessionId: String? = null,
    ): SessionMetadata = SessionMetadata(
        path = path,
        host = host,
        flavor = flavor,
        claudeSessionId = claudeSessionId,
        codexSessionId = codexSessionId,
        geminiSessionId = geminiSessionId,
        opencodeSessionId = opencodeSessionId,
        grokSessionId = grokSessionId,
        agySessionId = agySessionId,
        cursorSessionId = cursorSessionId,
        kimiSessionId = kimiSessionId,
        copilotSessionId = copilotSessionId,
        piSessionId = piSessionId,
        dshSessionId = dshSessionId,
    )

    private fun canResume(
        active: Boolean = false,
        metadata: SessionMetadata? = metadata(),
        userMessageCount: Int = 0,
        cursorChatOnDisk: Boolean? = null,
    ): Boolean = inactiveSessionCanResume(
        active = active,
        metadata = metadata,
        userMessageCount = userMessageCount,
        cursorChatOnDisk = cursorChatOnDisk,
    )

    // ----------------------------- resolveAgentSessionIdFromMetadata ------

    @Test
    fun `resolveAgentSessionIdFromMetadata picks the id matching the session flavor`() {
        assertEquals(
            "cu-1",
            resolveAgentSessionIdFromMetadata(metadata(flavor = "cursor", cursorSessionId = "cu-1")),
        )
    }

    @Test
    fun `resolveAgentSessionIdFromMetadata ignores stale cross-flavor ids`() {
        // CursorSessionId present but the session is claude: the hub only
        // honors the current flavor's id.
        assertNull(
            resolveAgentSessionIdFromMetadata(
                metadata(flavor = "claude", cursorSessionId = "cu-1"),
            ),
        )
    }

    @Test
    fun `resolveAgentSessionIdFromMetadata defaults to claude when flavor is missing`() {
        assertEquals(
            "cl-1",
            resolveAgentSessionIdFromMetadata(metadata(flavor = null, claudeSessionId = "cl-1")),
        )
    }

    @Test
    fun `resolveAgentSessionIdFromMetadata returns null for null metadata`() {
        assertNull(resolveAgentSessionIdFromMetadata(null))
    }

    @Test
    fun `resolveAgentSessionIdFromMetadata still returns cursorSessionId regardless of protocol`() {
        // Protocol switching (stream-json → acp) is metadata the web reads
        // elsewhere; the resume handle is the same id either way.
        assertEquals(
            "cu-9",
            resolveAgentSessionIdFromMetadata(metadata(flavor = "cursor", cursorSessionId = "cu-9")),
        )
    }

    @Test
    fun `resolveAgentSessionIdFromMetadata returns dshSessionId for dsh and ignores stale cross-flavor ids`() {
        // Review 2026-11-04: returning null here refused every inactive DSH
        // session with history before POST /resume, although the hub resolves
        // metadata.dshSessionId for the flavor.
        assertEquals(
            "dsh-1",
            resolveAgentSessionIdFromMetadata(
                metadata(flavor = "dsh", dshSessionId = "dsh-1", claudeSessionId = "cl-1"),
            ),
        )
        assertNull(
            resolveAgentSessionIdFromMetadata(
                metadata(flavor = "dsh", claudeSessionId = "cl-1", cursorSessionId = "cu-1"),
            ),
        )
    }

    @Test
    fun `resolveAgentSessionIdFromMetadata returns piSessionId when flavor is pi and prefers it over other ids`() {
        assertEquals(
            "pi-1",
            resolveAgentSessionIdFromMetadata(
                metadata(flavor = "pi", piSessionId = "pi-1", claudeSessionId = "cl-1"),
            ),
        )
        assertNull(resolveAgentSessionIdFromMetadata(metadata(flavor = "pi")))
    }

    // -------------------------------- regression for all other flavor ids --

    @Test
    fun `resolveAgentSessionIdFromMetadata resolves every flavor-specific id`() {
        val cases = listOf(
            Triple("codex", "cx-1", metadata(flavor = "codex", codexSessionId = "cx-1")),
            Triple("gemini", "gm-1", metadata(flavor = "gemini", geminiSessionId = "gm-1")),
            Triple("opencode", "oc-1", metadata(flavor = "opencode", opencodeSessionId = "oc-1")),
            Triple("grok", "gr-1", metadata(flavor = "grok", grokSessionId = "gr-1")),
            Triple("agy", "ag-1", metadata(flavor = "agy", agySessionId = "ag-1")),
            Triple("cursor", "cu-1", metadata(flavor = "cursor", cursorSessionId = "cu-1")),
            Triple("kimi", "ki-1", metadata(flavor = "kimi", kimiSessionId = "ki-1")),
            Triple("copilot", "cp-1", metadata(flavor = "copilot", copilotSessionId = "cp-1")),
            Triple("claude", "cl-1", metadata(flavor = "claude", claudeSessionId = "cl-1")),
            Triple("dsh", "dsh-1", metadata(flavor = "dsh", dshSessionId = "dsh-1")),
        )
        for ((label, expected, meta) in cases) {
            assertEquals(expected, resolveAgentSessionIdFromMetadata(meta), label)
        }
    }

    @Test
    fun `resolveAgentSessionIdFromMetadata falls back to the claude branch for unknown flavors`() {
        assertEquals(
            "cl-1",
            resolveAgentSessionIdFromMetadata(metadata(flavor = "mystery", claudeSessionId = "cl-1")),
        )
    }

    // ------------------------------------ inactiveSessionCanResume matrix --

    @Test
    fun `canResume is true for active sessions`() {
        assertTrue(canResume(active = true))
    }

    @Test
    fun `canResume allows fresh spawn when no agent id and no messages`() {
        assertTrue(canResume())
    }

    @Test
    fun `canResume allows resume when agent id exists`() {
        assertTrue(canResume(metadata = metadata(flavor = "claude", claudeSessionId = "cl-1")))
        assertTrue(canResume(metadata = metadata(flavor = "agy", agySessionId = "ag-1")))
        assertTrue(
            canResume(
                metadata = metadata(flavor = "pi", piSessionId = "pi-1"),
                userMessageCount = 5,
            ),
        )
    }

    @Test
    fun `canResume allows cursor resume when chat-store probe is unverified`() {
        // Probe failed / unknown must NOT be treated as missing data (#1084).
        assertTrue(
            canResume(
                metadata = metadata(flavor = "cursor", cursorSessionId = "cu-1"),
                cursorChatOnDisk = null,
            ),
        )
    }

    @Test
    fun `canResume rejects cursor resume when the recorded chat store is missing`() {
        assertFalse(
            canResume(
                metadata = metadata(flavor = "cursor", cursorSessionId = "cu-1"),
                cursorChatOnDisk = false,
            ),
        )
        assertTrue(
            canResume(
                metadata = metadata(flavor = "cursor", cursorSessionId = "cu-1"),
                cursorChatOnDisk = true,
            ),
        )
    }

    @Test
    fun `canResume does not apply cursor chat store status to other agent flavors`() {
        assertTrue(
            canResume(
                metadata = metadata(flavor = "codex", codexSessionId = "cx-1"),
                userMessageCount = 5,
                cursorChatOnDisk = false,
            ),
        )
    }

    @Test
    fun `canResume rejects inactive sessions with messages but no agent id`() {
        assertFalse(canResume(userMessageCount = 3))
    }

    @Test
    fun `canResume treats a stale cross-flavor agent id as no resume handle`() {
        // Fresh spawn path: 0 messages → allowed; any messages → rejected
        // (web 'stale cross-flavor id' case: cursor session, stale codex id).
        val stale = metadata(flavor = "cursor", codexSessionId = "stale-codex-1")
        assertTrue(canResume(metadata = stale, userMessageCount = 0))
        assertFalse(canResume(metadata = stale, userMessageCount = 3))
    }

    @Test
    fun `canResume rejects when metadata path is missing`() {
        assertFalse(canResume(metadata = metadata(path = "")))
        assertFalse(canResume(metadata = null))
    }

    @Test
    fun `canResume allows claude and codex resume by message recovery when no flavor id stored`() {
        assertTrue(
            canResume(
                metadata = metadata(flavor = "claude"),
                userMessageCount = 4,
            ),
        )
        assertTrue(
            canResume(
                metadata = metadata(flavor = "codex"),
                userMessageCount = 4,
            ),
        )
        // Flavor missing defaults to claude → recovery still applies.
        assertTrue(canResume(metadata = metadata(flavor = null), userMessageCount = 4))
    }

    @Test
    fun `canResume rejects non-recovering flavors with messages but no flavor-specific id`() {
        assertFalse(
            canResume(
                metadata = metadata(flavor = "pi"),
                userMessageCount = 2,
            ),
        )
        assertFalse(
            canResume(
                metadata = metadata(flavor = "pi", claudeSessionId = "cl-stale"),
                userMessageCount = 2,
            ),
        )
    }

    @Test
    fun `canResume allows active pi session unconditionally`() {
        assertTrue(
            canResume(
                active = true,
                metadata = metadata(flavor = "pi"),
                userMessageCount = 7,
            ),
        )
    }

    // ------------------- flavor x resume-id x cursor-onDisk matrix -------

    /** [metadata] with only the flavor's own id field populated (or none). */
    private fun flavorMetadata(flavor: String, id: String?): SessionMetadata = when (flavor) {
        "claude" -> metadata(flavor = flavor, claudeSessionId = id)
        "codex" -> metadata(flavor = flavor, codexSessionId = id)
        "dcl" -> metadata(flavor = flavor, codexSessionId = "stale").copy(dclSessionId = id)
        "gemini" -> metadata(flavor = flavor, geminiSessionId = id)
        "opencode" -> metadata(flavor = flavor, opencodeSessionId = id)
        "grok" -> metadata(flavor = flavor, grokSessionId = id)
        "agy" -> metadata(flavor = flavor, agySessionId = id)
        "cursor" -> metadata(flavor = flavor, cursorSessionId = id)
        "kimi" -> metadata(flavor = flavor, kimiSessionId = id)
        "copilot" -> metadata(flavor = flavor, copilotSessionId = id)
        "pi" -> metadata(flavor = flavor, piSessionId = id)
        "dsh" -> metadata(flavor = flavor, dshSessionId = id)
        else -> metadata(flavor = flavor)
    }

    /**
     * The full decision matrix the reopen gate stands on (#1084): with a
     * flavor id and history, every flavor resumes regardless of the cursor
     * verdict except cursor, where ONLY a definitive onDisk=false refuses —
     * probe failure/unknown (null) must never masquerade as missing data.
     * Without an id and with history, only claude/codex recover by stored
     * messages; the rest refuse once there is history to lose.
     */
    @Test
    fun `canResume matrix - flavor by resume-id presence by cursor onDisk verdict`() {
        val flavors = listOf(
            "claude", "codex", "dcl", "cursor", "agy", "gemini", "opencode", "grok",
            "kimi", "copilot", "pi", "dsh",
        )
        for (onDisk in listOf(true, false, null)) {
            for (flavor in flavors) {
                val label = "flavor=$flavor id=present onDisk=$onDisk"
                // With the flavor's own id: resumable — except cursor, where
                // the definitive missing store is the one refusal.
                val withId = canResume(
                    metadata = flavorMetadata(flavor, "$flavor-1"),
                    userMessageCount = 2,
                    cursorChatOnDisk = onDisk,
                )
                if (flavor == "cursor") {
                    assertEquals(onDisk != false, withId, label)
                } else {
                    assertTrue(withId, label)
                }

                // Without an id and with history: only claude/codex recover
                // through hub-stored messages; onDisk never enters the
                // decision for non-cursor flavors.
                val withoutId = canResume(
                    metadata = flavorMetadata(flavor, null),
                    userMessageCount = 2,
                    cursorChatOnDisk = onDisk,
                )
                assertEquals(flavor == "claude" || flavor == "codex", withoutId, label)
            }
        }
    }

    // -------------------------------------- resolveCursorReopenGate ------

    @Test
    fun `gate is open when not applicable`() {
        assertEquals(
            CursorReopenGate(disabledReason = null, probeUnverified = false),
            resolveCursorReopenGate(applicable = false, onDisk = null, probeFailed = false, isLoading = true),
        )
    }

    @Test
    fun `gate only disables for definitive onDisk false`() {
        assertEquals(
            CursorReopenGate(disabledReason = CursorReopenGateReason.Missing, probeUnverified = false),
            resolveCursorReopenGate(applicable = true, onDisk = false, probeFailed = false, isLoading = false),
        )
        // Probe error → soft-allow with unverified hint (#1084).
        assertEquals(
            CursorReopenGate(disabledReason = null, probeUnverified = true),
            resolveCursorReopenGate(applicable = true, onDisk = null, probeFailed = true, isLoading = false),
        )
        assertEquals(
            CursorReopenGate(disabledReason = null, probeUnverified = false),
            resolveCursorReopenGate(applicable = true, onDisk = true, probeFailed = false, isLoading = false),
        )
        assertEquals(
            CursorReopenGate(disabledReason = CursorReopenGateReason.Checking, probeUnverified = false),
            resolveCursorReopenGate(applicable = true, onDisk = null, probeFailed = false, isLoading = true),
        )
    }

    @Test
    fun `gate fall-through without data is checking — row-menu first-frame semantics`() {
        // Applicable, no verdict, no error, not loading (a probe that never
        // started): reopen stays disabled until something settles, matching
        // the web's initial render before the query registers.
        assertEquals(
            CursorReopenGate(disabledReason = CursorReopenGateReason.Checking, probeUnverified = false),
            resolveCursorReopenGate(applicable = true, onDisk = null, probeFailed = false, isLoading = false),
        )
    }

    @Test
    fun `gate precedence — onDisk false wins over loading`() {
        assertEquals(
            CursorReopenGate(disabledReason = CursorReopenGateReason.Missing, probeUnverified = false),
            resolveCursorReopenGate(applicable = true, onDisk = false, probeFailed = true, isLoading = true),
        )
    }

    // ---------------------------------------- probe applicability -------

    @Test
    fun `probe applies only to inactive cursor sessions with an id and a path`() {
        assertTrue(
            isCursorChatStoreProbeApplicable(
                active = false,
                flavor = "cursor",
                cursorSessionId = "cu-1",
                path = "/tmp/project",
            ),
        )
        assertFalse(
            isCursorChatStoreProbeApplicable(
                active = true,
                flavor = "cursor",
                cursorSessionId = "cu-1",
                path = "/tmp/project",
            ),
        )
        assertFalse(
            isCursorChatStoreProbeApplicable(
                active = false,
                flavor = "claude",
                cursorSessionId = "cu-1",
                path = "/tmp/project",
            ),
        )
        assertFalse(
            isCursorChatStoreProbeApplicable(
                active = false,
                flavor = "cursor",
                cursorSessionId = null,
                path = "/tmp/project",
            ),
        )
        assertFalse(
            isCursorChatStoreProbeApplicable(
                active = false,
                flavor = "cursor",
                cursorSessionId = "cu-1",
                path = "",
            ),
        )
    }
}
