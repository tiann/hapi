package app.hapi.data.store

import app.hapi.protocol.wire.BotSummary
import app.hapi.protocol.wire.botOwningSession
import kotlin.coroutines.cancellation.CancellationException

/**
 * What became of the best-effort archive of a bot whose conversation was
 * archived or deleted (web `useBots.ts` `useBotHomeChatGuard`).
 */
sealed interface BotArchiveAfterRemoval {
    /**
     * Nothing was asked: no bot lives in that conversation — or the hub's
     * bot list never answered, so nobody is known to link.
     */
    data object NotLinked : BotArchiveAfterRemoval

    /** The bot is archived: gone from the shared list at once, as from the sidebar. */
    data object Archived : BotArchiveAfterRemoval

    /**
     * The hub refused. The conversation is gone either way; the hub then
     * lists the bot as failed and its row offers the archive — so the only
     * thing left to do is say it, which [bot] names. This is an outcome, not
     * an exception: a refusal here never fails the removal that already
     * succeeded.
     */
    data class Refused(val bot: BotSummary) : BotArchiveAfterRemoval
}

/**
 * The call layer of "a bot lives in its home chat" (web `useBotHomeChatGuard`,
 * `useBots.ts`): which bot a conversation belongs to, and what happens to it
 * once that conversation is archived or deleted.
 *
 * - [owningBot] is the live bot whose `homeChatSessionId` the session is,
 *   while the bot is neither `failed` nor `archived` (web `botOwningSession`).
 *   A failed bot no longer lives anywhere — what was its conversation is an
 *   ordinary session again, and nothing is linked to it. While the list is
 *   not `Loaded` (never answered, unsupported) nobody is linked either.
 * - [archiveAfterRemoval] runs only after the conversation's archive or
 *   delete succeeded, best-effort: the bot that lived there is archived with
 *   it instead of staying behind as a row that can only be archived. Its
 *   input is the bot [owningBot] returned BEFORE the removal — the hub may
 *   flip the bot to `failed` before the local list hears of the removal, and
 *   a failed bot is no longer linked.
 */
class BotHomeChatGuard(private val store: BotStore?) {

    /** The bot that lives in [sessionId], or null when nobody does (web `botOwningSession`). */
    fun owningBot(sessionId: String): BotSummary? {
        val bots = (store?.bots?.value as? BotListState.Loaded)?.bots ?: return null
        return botOwningSession(bots, sessionId)
    }

    /**
     * Archives [bot], the one [owningBot] captured before the conversation
     * was removed. Null (or an unwired store) skips straight to
     * [BotArchiveAfterRemoval.NotLinked] — nothing is asked of the hub.
     */
    suspend fun archiveAfterRemoval(bot: BotSummary?): BotArchiveAfterRemoval {
        val wired = store ?: return BotArchiveAfterRemoval.NotLinked
        if (bot == null) return BotArchiveAfterRemoval.NotLinked
        return try {
            wired.archiveBot(bot.id)
            BotArchiveAfterRemoval.Archived
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (_: Exception) {
            // The conversation is gone either way; the hub then lists the bot
            // as failed, and its row offers the archive.
            BotArchiveAfterRemoval.Refused(bot)
        }
    }
}
