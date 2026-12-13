package app.hapi.companion.ui.components

import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlinx.coroutines.CancellationException
import org.junit.Rule
import org.junit.rules.TemporaryFolder

class Utf8TextExportTest {
    @get:Rule val folder = TemporaryFolder()

    @Test fun `chunked export matches one-shot UTF-8 across a surrogate and preserves invalid replacement`() {
        val source = "a".repeat(TEXT_EXPORT_BUFFER_CHARS - 1) + "😃\r\n中文 مرحبا" +
            "👩🏽‍💻 e\u0301\n".repeat(60_000) + "\ud83d"
        val file = folder.newFile()
        assertEquals(file, writeUtf8TextExport(file, source))
        assertContentEquals(source.toByteArray(Charsets.UTF_8), file.readBytes())
    }

    @Test fun `a cancelled export removes the incomplete temporary file`() {
        val file = folder.newFile()
        var checkpoints = 0
        assertFailsWith<CancellationException> {
            writeUtf8TextExport(file, "x".repeat(TEXT_EXPORT_BUFFER_CHARS * 5)) {
                if (++checkpoints == 3) throw CancellationException("closed reader")
            }
        }
        assertEquals(3, checkpoints)
        assertFalse(file.exists())
    }
}
