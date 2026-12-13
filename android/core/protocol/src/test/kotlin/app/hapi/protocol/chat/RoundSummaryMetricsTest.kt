package app.hapi.protocol.chat

import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import org.junit.Test

/**
 * The details popup's second half: tokens per second of the generation phase
 * (web `MessageMetadata.tsx`'s `formatTokensPerSecond`) and the per-agent
 * round breakdown `agy` reports (web `buildAgyRoundLabels`). Both are said
 * only when the summary actually carries the numbers, and the labels come
 * from the table the screen passes in — so a translated table renders the
 * same lines in another language.
 */
class RoundSummaryMetricsTest {

    private fun round(
        durationMs: Double? = null,
        numTurns: Double? = null,
        generationMs: Double? = null,
        generationOutputTokens: Double? = null,
        provider: String? = null,
        agyUsage: AgyUsage? = null,
        modelUsage: Map<String, RoundModelUsage> = emptyMap(),
    ) = RoundSummary(
        provider = provider,
        modelUsage = modelUsage,
        numTurns = numTurns,
        durationMs = durationMs,
        generationMs = generationMs,
        generationOutputTokens = generationOutputTokens,
        agyUsage = agyUsage,
    )

    private fun labels(summary: RoundSummary) = buildMessageMetadataLabels(
        MessageMetadataInput(roundSummary = summary),
    )

    // ------------------------------------------------------------------
    // tokens per second
    // ------------------------------------------------------------------

    @Test
    fun `the round line ends with the generation rate`() {
        assertEquals(
            listOf("Round: 9.0s · 2 turns · 20.0 tok/s"),
            labels(
                round(
                    durationMs = 9_000.0,
                    numTurns = 2.0,
                    generationMs = 1_000.0,
                    generationOutputTokens = 20.0,
                )
            ),
        )
    }

    @Test
    fun `the rate keeps one decimal, rounded like the web`() {
        // 25 tokens over 1.5 s = 16.666… tok/s.
        assertEquals(
            listOf("Round: 16.7 tok/s"),
            labels(round(generationMs = 1_500.0, generationOutputTokens = 25.0)),
        )
        // 1 token over 3 s = 0.333… tok/s.
        assertEquals(
            listOf("Round: 0.3 tok/s"),
            labels(round(generationMs = 3_000.0, generationOutputTokens = 1.0)),
        )
    }

    @Test
    fun `a half-finished or empty generation pair says no rate`() {
        // Only one half of the pair.
        assertEquals(listOf("Round: 9.0s"), labels(round(durationMs = 9_000.0, generationMs = 1_000.0)))
        assertEquals(
            listOf("Round: 9.0s"),
            labels(round(durationMs = 9_000.0, generationOutputTokens = 20.0)),
        )
        // A window or a count of zero is no rate (web: both must be > 0).
        assertEquals(
            listOf("Round: 9.0s"),
            labels(round(durationMs = 9_000.0, generationMs = 0.0, generationOutputTokens = 20.0)),
        )
        assertEquals(
            listOf("Round: 9.0s"),
            labels(round(durationMs = 9_000.0, generationMs = 1_000.0, generationOutputTokens = 0.0)),
        )
        // Fractional counters are not safe integers, so they are not a rate either.
        assertEquals(
            listOf("Round: 9.0s"),
            labels(round(durationMs = 9_000.0, generationMs = 1_000.5, generationOutputTokens = 20.0)),
        )
    }

    @Test
    fun `a summary without the pair has no round line at all`() {
        assertEquals(emptyList(), labels(round()))
        assertEquals(listOf("Round: 1 turn"), labels(round(numTurns = 1.0)))
    }

    // ------------------------------------------------------------------
    // agy's own counters
    // ------------------------------------------------------------------

    private fun agy(
        durationMs: Double? = 9_000.0,
        agyUsage: AgyUsage? = AgyUsage(
            inputTokens = 1_000.0,
            outputTokens = 500.0,
            thinkingTokens = 200.0,
            totalTokens = 1_700.0,
            cacheReadTokens = 500.0,
        ),
    ) = round(provider = "agy", durationMs = durationMs, agyUsage = agyUsage)

    @Test
    fun `agy says its total with the input, output and thinking breakdown`() {
        assertEquals(
            listOf(
                "Tokens: 1.7k (1k in · 500 out · 200 thinking)",
                // agy's input excludes cache reads: 500 / (1000 + 500).
                "Cached input: 33.3%",
                "Round: 9.0s",
            ),
            labels(agy()),
        )
    }

    @Test
    fun `agy falls back to the breakdown alone, and to nothing without counters`() {
        assertEquals(
            listOf("Tokens: 1k in · 500 out", "Round: 9.0s"),
            labels(agy(agyUsage = AgyUsage(inputTokens = 1_000.0, outputTokens = 500.0))),
        )
        // No cache reads reported means no cached-input line.
        assertEquals(
            listOf("Tokens: 300", "Round: 9.0s"),
            labels(agy(agyUsage = AgyUsage(totalTokens = 300.0))),
        )
        // A duration alone still says the round.
        assertEquals(listOf("Round: 9.0s"), labels(agy(agyUsage = null)))
    }

    @Test
    fun `agy shows the generation rate beside its round timing`() {
        assertEquals(
            listOf(
                "Tokens: 300",
                "Round: 9.0s · 20.0 tok/s",
            ),
            labels(
                agy(agyUsage = AgyUsage(totalTokens = 300.0)).copy(
                    generationMs = 1_000.0,
                    generationOutputTokens = 20.0,
                )
            ),
        )
    }

    @Test
    fun `the labels are the table the caller passes in`() {
        val chinese = MessageMetadataLabels(
            round = "轮次：%1\$s",
            roundTokens = "令牌：%1\$s（输入 %2\$s · 输出 %3\$s）",
            cachedInput = "缓存输入：%1\$s%%",
            tokensPerSecond = "%1\$s tok/s",
            turn = "%1\$s 轮",
            turns = "%1\$s 轮",
            agyTokensBreakdown = "令牌：%1\$s（%2\$s）",
            agyInput = "输入 %1\$s",
            agyOutput = "输出 %1\$s",
            agyThinking = "思考 %1\$s",
        )
        assertEquals(
            listOf(
                "令牌：1.7k（输入 1k · 输出 500 · 思考 200）",
                "缓存输入：33.3%",
                "轮次：9.0s · 20.0 tok/s",
            ),
            buildMessageMetadataLabels(
                MessageMetadataInput(
                    roundSummary = agy().copy(generationMs = 1_000.0, generationOutputTokens = 20.0),
                ),
                chinese,
            ),
        )
        // The per-message path speaks the same table.
        assertEquals(
            listOf("3 轮"),
            buildMessageMetadataLabels(MessageMetadataInput(turnCount = 3), chinese),
        )
    }

    // ------------------------------------------------------------------
    // wire decoding of the new fields
    // ------------------------------------------------------------------

    @Test
    fun `the generation pair and agy counters decode from the wire`() {
        val summary = assertNotNull(
            normalizeRoundSummary(
                kotlinx.serialization.json.Json.parseToJsonElement(
                    """
                    {
                      "provider": "agy",
                      "duration_ms": 9000,
                      "generation_ms": 1000,
                      "generation_output_tokens": 20,
                      "agy_usage": {
                        "input_tokens": 1000,
                        "output_tokens": 500,
                        "thinking_tokens": 200,
                        "cache_read_tokens": 500,
                        "total_tokens": 1700
                      }
                    }
                    """.trimIndent()
                )
            )
        )
        assertEquals(1_000.0, summary.generationMs)
        assertEquals(20.0, summary.generationOutputTokens)
        assertEquals(1_000.0, summary.agyUsage?.inputTokens)
        assertEquals(500.0, summary.agyUsage?.outputTokens)
        assertEquals(200.0, summary.agyUsage?.thinkingTokens)
        assertEquals(500.0, summary.agyUsage?.cacheReadTokens)
        assertEquals(1_700.0, summary.agyUsage?.totalTokens)
        assertEquals(
            listOf(
                "Tokens: 1.7k (1k in · 500 out · 200 thinking)",
                "Cached input: 33.3%",
                "Round: 9.0s · 20.0 tok/s",
            ),
            buildMessageMetadataLabels(MessageMetadataInput(roundSummary = summary)),
        )
    }

    @Test
    fun `a generation pair alone is still a summary worth showing`() {
        val summary = assertNotNull(
            normalizeRoundSummary(
                kotlinx.serialization.json.Json.parseToJsonElement(
                    """{"generation_ms": 1000, "generation_output_tokens": 20}"""
                )
            )
        )
        assertEquals(listOf("Round: 20.0 tok/s"), buildMessageMetadataLabels(MessageMetadataInput(roundSummary = summary)))
    }

    @Test
    fun `invalid generation counters and agy counters are dropped`() {
        val summary = assertNotNull(
            normalizeRoundSummary(
                kotlinx.serialization.json.Json.parseToJsonElement(
                    """{"duration_ms": 9000, "generation_ms": -1, "generation_output_tokens": 2.5,
                        "agy_usage": {"input_tokens": -5}}"""
                )
            )
        )
        assertNull(summary.generationMs)
        assertNull(summary.generationOutputTokens)
        assertNull(summary.agyUsage)
        assertTrue(buildMessageMetadataLabels(MessageMetadataInput(roundSummary = summary)).none { "tok/s" in it })
    }
}
