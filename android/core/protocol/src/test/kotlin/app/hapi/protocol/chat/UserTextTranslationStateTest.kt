package app.hapi.protocol.chat

import app.hapi.protocol.wire.DecryptedMessage
import app.hapi.protocol.wire.HapiJson
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.serialization.json.JsonElement

/**
 * The input-translation state a user row carries (web `assistant-runtime.ts`
 * `meta.translationFailed` projection + `UserMessage.tsx:206-231`): translated
 * (with the original), failed (the original text it fell back to — not a send
 * failure, so no retry that would resend it), or pending while a send is out
 * with translation on and the text is not a `/` command.
 */
class UserTextTranslationStateTest {

    private fun userBlock(meta: String?, text: String = "Fix the login bug", status: String? = null): UserTextBlock {
        val metaJson = meta?.let { ""","meta":$it""" } ?: ""
        val content: JsonElement = HapiJson.parseToJsonElement(
            """{"role":"user","content":{"type":"text","text":"$text"}$metaJson}""",
        )
        val normalized = normalizeDecryptedMessage(DecryptedMessage(id = "m1", content = content, createdAt = 1))
        val blocks = reduceChatBlocks(listOfNotNull(normalized), agentState = null, now = { 0 }).blocks
        return blocks.filterIsInstance<UserTextBlock>().single().also { it.status = status }
    }

    @Test
    fun `a translated row reads as translated with its original`() {
        val block = userBlock("""{"translatedFrom":"修复登录问题"}""")
        assertEquals(UserTextTranslationState.TRANSLATED, userTextTranslationState(block, translationEnabled = true))
        // Translated wins even when a translation is disabled now: the row
        // still shows what was sent and what the user typed.
        assertEquals(UserTextTranslationState.TRANSLATED, userTextTranslationState(block, translationEnabled = false))
    }

    @Test
    fun `a failed translation reads as failed, never as a send failure`() {
        val block = userBlock("""{"translationFailed":true}""")
        assertEquals(UserTextTranslationState.FAILED, userTextTranslationState(block, translationEnabled = true))
        assertTrue(block.translationFailed)
        // `translationFailed` is a literal flag: a non-true value is not one.
        assertFalse(userBlock("""{"translationFailed":false}""").translationFailed)
        assertFalse(userBlock("""{"translationFailed":"yes"}""").translationFailed)
    }

    @Test
    fun `a row still on its way is pending only while translation is on and the text is not a command`() {
        val sending = userBlock(meta = null, status = "sending")
        assertEquals(UserTextTranslationState.PENDING, userTextTranslationState(sending, translationEnabled = true))
        // Off for the session: nothing is being done to it.
        assertEquals(UserTextTranslationState.NONE, userTextTranslationState(sending, translationEnabled = false))
        // A slash command is not translated (the composer routes it as-is).
        val command = userBlock(meta = null, text = "/compact now", status = "sending")
        assertEquals(UserTextTranslationState.NONE, userTextTranslationState(command, translationEnabled = true))
        // Leading whitespace does not smuggle a command past the rule.
        val spaced = userBlock(meta = null, text = "  /compact", status = "sending")
        assertEquals(UserTextTranslationState.NONE, userTextTranslationState(spaced, translationEnabled = true))
        // A stored row is never pending — the pending bubble is the waiting row.
        val stored = userBlock(meta = null, status = null)
        assertEquals(UserTextTranslationState.NONE, userTextTranslationState(stored, translationEnabled = true))
    }

    @Test
    fun `an ordinary row with a status reads as none`() {
        assertEquals(UserTextTranslationState.NONE, userTextTranslationState(userBlock(null), translationEnabled = true))
        // A failed translation takes precedence over pending in the web's order.
        val failedWhileSending = userBlock("""{"translationFailed":true}""", status = "sending")
        assertEquals(UserTextTranslationState.FAILED, userTextTranslationState(failedWhileSending, translationEnabled = true))
    }
}
