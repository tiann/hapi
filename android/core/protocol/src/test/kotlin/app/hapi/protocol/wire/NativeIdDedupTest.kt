package app.hapi.protocol.wire

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Pins the port of `resolveNativeIdDedupIdentity` (`shared/src/flavors.ts`)
 * and the web list's `getSessionDedupKey` (`web/src/components/SessionList.tsx`).
 */
class NativeIdDedupTest {
    private fun metadata(flavor: String? = null, machineId: String? = "m1") =
        SessionMetadata(path = "/p", host = "h", flavor = flavor, machineId = machineId)

    @Test
    fun `a known flavor resolves only its declared field`() {
        assertEquals(
            NativeIdDedupIdentity("claudeSessionId", "cl-1", "m1", null),
            NativeIdDedup.resolve(metadata("claude").copy(claudeSessionId = "cl-1", codexSessionId = "stale")),
        )
        assertNull(NativeIdDedup.resolve(metadata("claude").copy(codexSessionId = "stale")))
    }

    @Test
    fun `Kimi and DSH ids are never merged by their raw value`() {
        assertNull(NativeIdDedup.resolve(metadata("kimi").copy(kimiSessionId = "k")))
        assertNull(NativeIdDedup.resolve(metadata("dsh").copy(dshSessionId = "d")))
        assertNull(NativeIdDedup.resolve(metadata().copy(kimiSessionId = "k")))
        assertNull(NativeIdDedup.resolve(metadata().copy(dshSessionId = "d")))
    }

    @Test
    fun `a Muse-ai row with a stale cross-flavor id does not inherit that flavor's identity`() {
        // Regression: museai was absent from KNOWN_FLAVORS, so a museai row
        // fell through to the legacy dedup order — which does search
        // claudeSessionId — and a stale claudeSessionId left over from
        // before a flavor reassignment would wrongly collapse the museai
        // row with an unrelated Claude conversation.
        assertNull(NativeIdDedup.resolve(metadata("museai").copy(claudeSessionId = "stale-claude-id")))
        assertNull(NativeIdDedup.resolve(metadata("museai").copy(museaiSessionId = "sess-1")))
    }

    @Test
    fun `a row without a known flavor uses the hub legacy dedup order`() {
        // Cursor before a stale Antigravity id, and Pi is included.
        assertEquals(
            "cursorSessionId",
            NativeIdDedup.resolve(metadata().copy(cursorSessionId = "cu", agySessionId = "agy"))?.field,
        )
        assertEquals("piSessionId", NativeIdDedup.resolve(metadata("newagent").copy(piSessionId = "pi"))?.field)
        assertEquals(
            "codexSessionId",
            NativeIdDedup.resolve(metadata().copy(claudeSessionId = "cl", codexSessionId = "cx"))?.field,
        )
    }

    @Test
    fun `machine scope and runtime binding follow the resolved field`() {
        assertNull(NativeIdDedup.resolve(metadata("gemini").copy(geminiSessionId = "g"))?.machineId)
        assertNull(NativeIdDedup.resolve(metadata("cursor", machineId = "").copy(cursorSessionId = "cu"))?.machineId)
        val binding = CodexRuntimeBinding(bindingId = "binding-1")
        assertEquals(
            "binding-1",
            NativeIdDedup.resolve(metadata("codex").copy(codexSessionId = "cx", codexRuntime = binding))?.bindingId,
        )
        assertNull(
            NativeIdDedup.resolve(metadata("claude").copy(claudeSessionId = "cl", codexRuntime = binding))?.bindingId,
        )
    }

    @Test
    fun `keys compare field, raw value, machine and binding without delimiter collisions`() {
        val key = { identity: NativeIdDedupIdentity -> NativeIdDedup.key(identity) }
        val base = NativeIdDedupIdentity("cursorSessionId", "thread", "runner:west", null)
        assertEquals(key(base), key(base.copy()))
        assertNotEquals(key(base), key(base.copy(value = "west:thread", machineId = "runner")))
        assertNotEquals(key(base), key(base.copy(field = "claudeSessionId")))
        assertNotEquals(key(base), key(base.copy(value = " thread ")))
        assertNotEquals(key(base), key(base.copy(bindingId = "binding-1")))
        // A machine-scoped id without a machine never collapses; an unscoped one does.
        assertNull(key(base.copy(machineId = null)))
        assertTrue(key(NativeIdDedupIdentity("geminiSessionId", "g")) != null)
        assertNull(NativeIdDedup.key(null))
    }

    @Test
    fun `summary wire decodes the identity and tolerates its absence`() {
        val withIdentity = HapiJson.decodeFromString<SessionSummaryMetadata>(
            """{"path":"/p","agentSessionId":"k","nativeIdDedup":""" +
                """{"field":"codexSessionId","value":"cx","machineId":"m1","bindingId":null}}"""
        )
        assertEquals(NativeIdDedupIdentity("codexSessionId", "cx", "m1", null), withIdentity.nativeIdDedup)
        assertNull(HapiJson.decodeFromString<SessionSummaryMetadata>("""{"path":"/p"}""").nativeIdDedup)
    }
}
