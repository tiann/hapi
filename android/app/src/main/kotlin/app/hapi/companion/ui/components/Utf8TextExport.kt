package app.hapi.companion.ui.components

import java.io.File

internal const val TEXT_EXPORT_BUFFER_CHARS = 8 * 1024

/** Writes an owned temporary file without allocating UTF-8 bytes for the entire document. */
internal fun writeUtf8TextExport(file: File, source: String, checkpoint: () -> Unit = {}): File =
    writeUtf8TextExport(file, sequenceOf(source), checkpoint)

internal fun writeUtf8TextExport(file: File, chunks: Sequence<String>, checkpoint: () -> Unit = {}): File {
    var complete = false
    try {
        file.bufferedWriter(Charsets.UTF_8, bufferSize = TEXT_EXPORT_BUFFER_CHARS).use { writer ->
            for (source in chunks) {
                var offset = 0
                while (offset < source.length) {
                    checkpoint()
                    val size = minOf(TEXT_EXPORT_BUFFER_CHARS, source.length - offset)
                    // Keep one encoder across writes so a pair straddling buffers still encodes once.
                    writer.write(source, offset, size)
                    offset += size
                }
            }
            checkpoint()
        }
        complete = true
        return file
    } finally {
        if (!complete) file.delete()
    }
}
