package app.hapi.companion.feature.chat.blocks

import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import app.hapi.companion.feature.chat.PagedTextContent
import app.hapi.companion.feature.chat.ToolPageBudget
import app.hapi.companion.feature.chat.textPageEnd
import app.hapi.companion.ui.markdown.CodeBlock

/**
 * A fixed layout budget applies even to inputs consisting almost entirely of newlines.
 *
 * [title] labels the block the way the web's `CodeBlock title=` does (a
 * command's "stdout"/"stderr", a read's "File content"); [startLine] offsets
 * the gutter so a partial read keeps the file's own line numbers. Each call
 * pages on its own, so two streams of one result page independently.
 */
@Composable
internal fun ToolTextContent(
    code: String,
    language: String? = null,
    terminal: Boolean = false,
    isError: Boolean = false,
    title: String? = null,
    startLine: Int? = null,
) {
    val render: @Composable (String) -> Unit = {
        // Tool details show the web dialog's size of a `CodeBlock` (`size="comfortable"`).
        if (terminal) {
            TerminalText(it, isError = isError)
        } else {
            CodeBlock(code = it, language = language, compact = false, title = title, startLine = startLine ?: 1)
        }
    }
    val firstPageEnd = remember(code) { textPageEnd(code, budget = ToolPageBudget) }
    if (firstPageEnd == code.length) render(code)
    else PagedTextContent(code, ToolPageBudget, firstPageEnd = firstPageEnd, content = render)
}

internal fun fitsToolPage(text: String): Boolean = textPageEnd(text, budget = ToolPageBudget) == text.length
