package app.hapi.protocol.chat

import kotlin.random.Random
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class MessageMetadataPresenceTest {
    @Test fun `button visibility follows exact round precedence and provider rules`() {
        assertTrue(hasMessageMetadataLabels(MessageMetadataInput(usage = UsageData(0.0, 0.0))))
        assertFalse(hasMessageMetadataLabels(MessageMetadataInput(usage = UsageData(9.0, 3.0), roundSummary = RoundSummary())))
        assertFalse(hasMessageMetadataLabels(MessageMetadataInput(roundSummary = RoundSummary(provider = "agy", totalCostUsd = 2.0))))
        assertFalse(hasMessageMetadataLabels(MessageMetadataInput(roundSummary = RoundSummary(provider = "agy", agyUsage = AgyUsage(cacheReadTokens = 3.0)))))
        assertTrue(hasMessageMetadataLabels(MessageMetadataInput(roundSummary = RoundSummary(provider = "agy", agyUsage = AgyUsage(inputTokens = 0.0)))))
        assertTrue(hasMessageMetadataLabels(MessageMetadataInput(roundSummary = RoundSummary(modelUsage = mapOf("example" to RoundModelUsage())))))
    }

    @Test fun `formatting-free decision matches localized label availability for sampled edge cases`() {
        val random = Random(81)
        val numbers = listOf(null, -1.0, 0.0, .5, 1.0, 2.0, Double.NaN, 150_000.0)
        val models = listOf(null, "", "custom", "model-a, model-b")
        val labels = MessageMetadataLabels(duration = "时长 %1\$s", cost = "费用 %1\$s", round = "整轮 %1\$s")
        fun number() = numbers.random(random)
        fun usage() = if (random.nextBoolean()) null else UsageData(inputTokens = 15.0, outputTokens = 4.0)
        repeat(2_400) {
            val round = when (random.nextInt(4)) {
                0 -> null
                else -> RoundSummary(
                    provider = if (random.nextBoolean()) "agy" else "codex",
                    usage = usage(),
                    modelUsage = if (random.nextBoolean()) emptyMap() else mapOf("test" to RoundModelUsage(inputTokens = number())),
                    totalCostUsd = number(), numTurns = number(), durationMs = number(),
                    generationMs = number(), generationOutputTokens = number(),
                    agyUsage = if (random.nextBoolean()) null else AgyUsage(number(), number(), number(), number(), number()),
                )
            }
            val metadata = MessageMetadataInput(number(), usage(), models.random(random), listOf(null, -1, 1, 2).random(random), round)
            assertEquals(buildMessageMetadataLabels(metadata, labels).isNotEmpty(), hasMessageMetadataLabels(metadata), "a details button for $metadata")
        }
    }
}
