package app.hapi.companion.feature.chat.trace

import androidx.compose.ui.unit.IntSize
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class PromptDrawDiagnosticsTest {
    @Test fun `a UI receipt has reproducible phases without exposing the wire key`() {
        val output = mutableListOf<PromptDrawReceipt>()
        val recorder = PromptDrawRecorder(sink = output::add)
        val key = "distinctive-local-key-not-for-logs"
        val pending = recorder.observe(key, PromptDrawPhase.Pending, expectsBody = true)
        pending.onBubbleDraw(IntSize(120, 150))
        repeat(5) { pending.onBubbleDraw(IntSize(120, 150)) }
        recorder.observe(key, PromptDrawPhase.Settled, expectsBody = true).onBubbleDraw(IntSize(100, 105))
        assertEquals(listOf(PromptDrawPhase.Pending, PromptDrawPhase.Settled), output.map { it.phase })
        assertEquals(1, output.map { it.row }.distinct().size)
        assertTrue(output.all { it.expectsBody && !it.bodyDrawSeen && it.lines == null })
        assertFalse(output.any { key in it.toLogLine() })
    }

    @Test fun `aliases and reports have independent bounded lifetimes`() {
        val rows = mutableListOf<Int>()
        val recorder = PromptDrawRecorder(maxRows = 1, maxReports = 2) { rows += it.row }
        val old = recorder.observe("older", PromptDrawPhase.Pending, expectsBody = false)
        val current = recorder.observe("newer", PromptDrawPhase.Pending, expectsBody = true)
        val size = IntSize(30, 30)
        old.onBubbleDraw(size) // dropped because it was evicted, not counted toward budget
        current.onBubbleDraw(size)
        old.onBubbleDraw(size)
        val again = recorder.observe("older", PromptDrawPhase.Settled, expectsBody = true)
        again.onBubbleDraw(size)
        again.onBubbleDraw(IntSize(80, 90)) // capped
        assertEquals(listOf(2, 3), rows)
    }
}
