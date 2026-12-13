package app.hapi.companion.feature.chat

import android.os.SystemClock
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assume.assumeTrue
import org.junit.Test

/** Local algorithm timing; does not measure layout, painting or physical-device performance. */
class TranscriptSearchRangesProfileTest {
    @Test fun profileSearchRanges() {
        assumeTrue(InstrumentationRegistry.getArguments().getString("hapiProfileTranscriptSearch") == "true")
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val cohorts = listOf(
            Fixture("few_ranges", "ordinary prose with needle.\n".repeat(80), "needle", listOf(0..200, 900..990)),
            Fixture("dense_exclusions", "a".repeat(25_000), "a", List(2_500) { it * 10..(it * 10 + 1) }),
        )
        File(checkNotNull(context.getExternalFilesDir(null)), "transcript-search-pairs.csv").bufferedWriter().use { out ->
            out.appendLine("fixture,pair,order,arm,iterations,elapsed_ns,visible_matches")
            for (fixture in cohorts) {
                val expected = before(fixture)
                assertEquals(expected, after(fixture))
                fun elapsed(legacy: Boolean): Long {
                    val start = SystemClock.elapsedRealtimeNanos()
                    if (legacy) repeat(3) { sink = before(fixture) }
                    else repeat(3) { sink = after(fixture) }
                    return SystemClock.elapsedRealtimeNanos() - start
                }
                repeat(4) { elapsed(true); elapsed(false) }
                for (pair in 1..9) {
                    val legacyFirst = pair % 2 == 1
                    for (order in 1..2) {
                        val legacy = if (order == 1) legacyFirst else !legacyFirst
                        val duration = elapsed(legacy)
                        val arm = if (legacy) "legacy" else "current"
                        out.appendLine("${fixture.name},$pair,$order,$arm,3,$duration,${expected.size}")
                    }
                }
            }
        }
    }

    private fun after(f: Fixture) = searchMatchRanges(f.text, f.query, f.exclusions)

    private fun before(f: Fixture): List<IntRange> {
        val needle = f.query.trim()
        val ranges = mutableListOf<IntRange>()
        var from = 0
        while (from <= f.text.length - needle.length) {
            val at = f.text.indexOf(needle, from, ignoreCase = true)
            if (at < 0) break
            val range = at until at + needle.length
            if (f.exclusions.none { it.first < range.last + 1 && range.first < it.last + 1 }) ranges += range
            from = at + 1
        }
        return ranges
    }

    private data class Fixture(val name: String, val text: String, val query: String, val exclusions: List<IntRange>)

    @Volatile private var sink: List<IntRange> = emptyList()
}
