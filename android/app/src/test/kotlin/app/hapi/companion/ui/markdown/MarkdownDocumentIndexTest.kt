package app.hapi.companion.ui.markdown

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertSame
import org.commonmark.node.BlockQuote
import org.commonmark.node.Document
import org.commonmark.node.Image
import org.commonmark.node.ListItem
import org.commonmark.node.Paragraph
import org.commonmark.node.Text

class MarkdownDocumentIndexTest {
    @Test fun `one index preserves nested order task text and skipped image identifiers`() {
        val source = """
            - [x] Done ![first](https://example.test/first.png)
              - [ ] Nested ![denied](data:image/png;base64,AA)

            > ![last](https://example.test/last.png)

            ```mermaid
            graph TD
            ```
        """.trimIndent()
        val parsed = prepareDocument(source)
        val outer = parsed.document.firstChild.firstChild as ListItem
        val nested = outer.lastChild.firstChild as ListItem
        assertEquals(true, parsed.taskMarkers[outer])
        assertEquals(false, parsed.taskMarkers[nested])
        assertEquals("Done ", (outer.firstChild.firstChild as Text).literal)
        assertEquals("Nested ", (nested.firstChild.firstChild as Text).literal)
        assertEquals(listOf("first", "denied", "last"), parsed.imageOrdinals.keys.map(::imageAltText))
        assertEquals(listOf(0, 1, 2), parsed.imageOrdinals.values.toList())
        val gallery = markdownImageEntries(parsed.imageOrdinals)
        assertEquals(listOf("hapi-md-img:0", "hapi-md-img:2"), gallery.map { it.id })
        assertEquals(listOf("first", "last"), gallery.map { it.alt })
        assertSame(parsed.document.lastChild, parsed.trailingMermaidFence)
    }

    @Test fun `very deep linked tree uses no recursive image walk`() {
        val document = Document()
        var parent: org.commonmark.node.Node = document
        repeat(15_000) { parent = BlockQuote().also(parent::appendChild) }
        val image = Image().apply { destination = "https://example.test/deep.png" }
        parent.appendChild(Paragraph().apply { appendChild(image) })
        val indexed = indexMarkdownDocument(document)
        assertEquals(mapOf(image to 0), indexed.imageOrdinals)
        assertEquals("deep.png", markdownImageEntries(indexed.imageOrdinals).single().fileName)
    }
}
