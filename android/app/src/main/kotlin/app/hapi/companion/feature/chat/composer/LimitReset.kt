package app.hapi.companion.feature.chat.composer

import app.hapi.protocol.wire.AgentQuotaAccount
import app.hapi.protocol.wire.AgentQuotaBucket

/** When the limit that can stop a session resets (web `ScheduleTimePicker.tsx` twin). */
object LimitReset {
    /** The agents whose quota the runner reads. */
    val AGENTS = setOf("claude", "codex", "agy", "cursor")

    private val WINDOWS = setOf("5h", "weekly", "billing")
    private val FAMILIES = listOf("claude", "gpt", "gemini")

    /**
     * The last reset among used-up limits, or the next reset when none is
     * used up. Null when that time is not known.
     */
    fun nextResetAt(accounts: List<AgentQuotaAccount>, flavor: String?, model: String?, now: Long): Long? {
        val account = accounts.firstOrNull { it.agent == flavor && it.status == "ok" } ?: return null
        val current = limitsFor(account, model.orEmpty().lowercase())
            .filter { bucket -> bucket.resetsAt?.let { it > now } ?: true }
        val usedUp = current.filter { it.remainingPercent <= 0 }
        if (usedUp.isEmpty()) return current.mapNotNull { it.resetsAt }.minOrNull()
        return if (usedUp.any { it.resetsAt == null }) null else usedUp.mapNotNull { it.resetsAt }.max()
    }

    private fun limitsFor(account: AgentQuotaAccount, model: String): List<AgentQuotaBucket> {
        val windows = account.buckets.filter { it.window in WINDOWS }
        val accountWide = windows.filter { it.group == null }
        return when {
            // A single-model weekly limit counts only for that model. Names only:
            // a session on the alias `opus` has no version to compare with `opus 4.7`.
            account.agent == "claude" -> windows.filter { bucket ->
                bucket.group?.lowercase()?.split(Regex("[^a-z]+"))?.all { it in model } ?: true
            }
            account.agent == "agy" && accountWide.isEmpty() -> {
                val family = FAMILIES.firstOrNull { it in model }
                val groups = windows.groupBy { it.group.orEmpty().lowercase() }
                (groups.entries.firstOrNull { family != null && family in it.key } ?: groups.entries.firstOrNull())
                    ?.value.orEmpty()
            }
            else -> accountWide
        }
    }
}
