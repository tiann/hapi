package app.hapi.companion.feature.chat

import java.text.BreakIterator
import java.text.StringCharacterIterator
import java.util.Locale
import java.util.regex.Pattern
import kotlin.random.Random
import org.junit.Assert.assertEquals
import org.junit.Test

class AsciiTextPagingAndroidTest {
    @Test fun optimizedPagesMatchUnicodeReferenceAtArbitraryOffsets() {
        val random = Random(832)
        val parts = listOf("a", "12", " ", "\u0000", "\u007f", "\t", "\r", "\n", "\r\n", "e\u0301", "😃", "\u2028", "中文",
            "👩🏽‍💻", "🇨🇳", "क्‍ष", "한글", "\u0600a", "\u200d", "\u0301", "مَرْحَبًا")
        repeat(4_000) {
            val options = if (it % 3 == 0) parts else parts.take(9)
            val source = buildString { repeat(random.nextInt(1, 130)) { append(options.random(random)) } }
            val start = random.nextInt(source.length + 1)
            val budget = TextBudget(random.nextInt(1, 40), random.nextInt(1, 15))
            // Compare offsets from grapheme starts; a code unit inside a surrogate is not a paging boundary.
            if (start < source.length && source[start].isLowSurrogate()) return@repeat
            val expected = legacyEnd(source, start, budget)
            assertEquals("length=${source.length} from=$start budget=$budget", TextPage(source.substring(start, expected), expected),
                readTextPage(source, start, budget))
        }
        val combining = "x".repeat(3_999) + "e\u0301 further"
        assertEquals(4_001, readTextPage(combining).end)
        val ascii = "Line with CRLF\r\n".repeat(20_000)
        val preview = messagePreview(ascii)
        assertEquals(legacyEnd(ascii, 0, MessagePreviewBudget), preview.end)
        assertEquals(ascii.take(preview.end), preview.text)
    }

    @Test fun profilePagingOnAndroid() {
        val instrumentation = androidx.test.platform.app.InstrumentationRegistry.getInstrumentation()
        org.junit.Assume.assumeTrue("Opt in with -e hapiProfileTextPaging true",
            androidx.test.platform.app.InstrumentationRegistry.getArguments().getString("hapiProfileTextPaging") == "true")
        val out = java.io.File(checkNotNull(instrumentation.targetContext.getExternalFilesDir(null)), "text-paging-pairs.csv")
        val ascii = "log line lower ascii 123456789\r\n".repeat(20_000)
        val mixed = "debug 中文 👩🏽‍💻 é 🇨🇳 مرحبا क्‍ष 123\r\n".repeat(20_000)
        val trials = listOf(Triple("ascii_start", ascii, 0), Triple("mixed_start", mixed, 0),
            Triple("mixed_middle", mixed, mixed.length / 2))
        val repeatCount = 40
        out.bufferedWriter().use { writer ->
            writer.write("fixture,pair,order,arm,iterations,elapsed_ns,page_units\n")
            for ((name, source, start) in trials) {
                fun before(): TextPage {
                    val end = legacyEnd(source, start, ToolPageBudget)
                    return TextPage(source.substring(start, end), end)
                }
                fun after(): TextPage = readTextPage(source, start, ToolPageBudget)
                val page = after()
                assertEquals(before(), page)
                fun time(legacy: Boolean): Long {
                    val clock = android.os.SystemClock.elapsedRealtimeNanos()
                    if (legacy) repeat(repeatCount) { pageSink = before() }
                    else repeat(repeatCount) { pageSink = after() }
                    return android.os.SystemClock.elapsedRealtimeNanos() - clock
                }
                repeat(5) { time(true); time(false) }
                for (pair in 1..9) {
                    val sequence = if (pair % 2 == 1) listOf(true, false) else listOf(false, true)
                    for ((index, legacy) in sequence.withIndex()) {
                        val elapsed = time(legacy)
                        val arm = if (legacy) "legacy" else "current"
                        writer.write("$name,$pair,${index + 1},$arm,$repeatCount,$elapsed,${page.text.length}\n")
                    }
                }
            }
        }
    }

    @Volatile private var pageSink: TextPage? = null
    private val grapheme = Pattern.compile("\\X")

    private fun legacyEnd(source: String, from: Int, budget: TextBudget): Int {
        val matcher = grapheme.matcher(source).region(from, source.length)
        val boundaries = BreakIterator.getCharacterInstance(Locale.ROOT).apply {
            setText(StringCharacterIterator(source, from, source.length, from))
        }
        var end = from
        var chars = 0
        var lines = 1
        while (chars < budget.characters && matcher.find()) {
            val newline = source[matcher.start()] in "\r\n\u0085\u2028\u2029"
            if (newline && lines == budget.lines && end > from) break
            if (newline) lines++
            while (!boundaries.isBoundary(matcher.end()) && matcher.find()) { /* keep grapheme */ }
            end = matcher.end()
            chars++
        }
        return end
    }
}
