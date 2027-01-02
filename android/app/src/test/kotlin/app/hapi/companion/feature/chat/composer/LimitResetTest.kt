package app.hapi.companion.feature.chat.composer

import app.hapi.protocol.wire.AgentQuotaAccount
import app.hapi.protocol.wire.AgentQuotaBucket
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/** The rules of the web `ScheduleTimePicker.tsx`. */
class LimitResetTest {
    private fun bucket(window: String, remaining: Double, resetsAt: Long?, group: String? = null) =
        AgentQuotaBucket(window, remaining, 100 - remaining, resetsAt, window, group)

    private fun resetAt(agent: String, model: String?, vararg buckets: AgentQuotaBucket): Long? =
        LimitReset.nextResetAt(
            listOf(AgentQuotaAccount(agent, available = true, status = "ok", buckets = buckets.toList())),
            flavor = agent, model = model, now = 1_000,
        )

    @Test
    fun `the last used-up limit decides, else the next reset`() {
        assertEquals(5_000L, resetAt("codex", null, bucket("5h", 40.0, 5_000), bucket("weekly", 60.0, 9_000)))
        assertEquals(9_000L, resetAt("codex", null, bucket("5h", 0.0, 5_000), bucket("weekly", 0.0, 9_000)))
        assertNull(resetAt("codex", null, bucket("5h", 0.0, null), bucket("weekly", 60.0, 9_000)))
        // A limit whose reset has passed no longer blocks.
        assertEquals(9_000L, resetAt("codex", null, bucket("5h", 0.0, 500), bucket("weekly", 60.0, 9_000)))
    }

    @Test
    fun `a model limit counts only for its own model`() {
        val buckets = arrayOf(bucket("5h", 0.0, 5_000), bucket("weekly", 0.0, 9_000, group = "opus 5.6"))
        assertEquals(9_000L, resetAt("claude", "opus", *buckets))
        assertEquals(5_000L, resetAt("claude", "claude-sonnet-5", *buckets))

        val agy = arrayOf(bucket("5h", 0.0, 5_000, "Gemini Models"), bucket("5h", 0.0, 7_000, "Claude and GPT models"))
        assertEquals(7_000L, resetAt("agy", "gpt-oss-120b", *agy))
        assertEquals(5_000L, resetAt("agy", null, *agy))
    }
}
