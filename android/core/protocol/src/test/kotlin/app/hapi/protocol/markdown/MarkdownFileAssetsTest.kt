package app.hapi.protocol.markdown

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

class MarkdownFileAssetsTest {

    // ── resolveFileLink: local resolution against the file's directory ────────

    @Test
    fun `sibling and nested links resolve locally`() {
        assertEquals(
            MarkdownFileAssets.Target.Local("docs/api.md"),
            MarkdownFileAssets.resolveFileLink("docs/readme.md", "api.md"),
        )
        assertEquals(
            MarkdownFileAssets.Target.Local("docs/guide/intro.md"),
            MarkdownFileAssets.resolveFileLink("docs/readme.md", "guide/intro.md"),
        )
    }

    @Test
    fun `parent traversal resolves above the file`() {
        assertEquals(
            MarkdownFileAssets.Target.Local("README.md"),
            MarkdownFileAssets.resolveFileLink("docs/readme.md", "../README.md"),
        )
    }

    @Test
    fun `parent traversal past the root is inert`() {
        assertEquals(
            MarkdownFileAssets.Target.Inert("../../etc/passwd"),
            MarkdownFileAssets.resolveFileLink("docs/readme.md", "../../etc/passwd"),
        )
    }

    @Test
    fun `fragment and query meta are stripped`() {
        assertEquals(
            MarkdownFileAssets.Target.Local("docs/api.md"),
            MarkdownFileAssets.resolveFileLink("docs/readme.md", "api.md#section"),
        )
        assertEquals(
            MarkdownFileAssets.Target.Local("docs/api.md"),
            MarkdownFileAssets.resolveFileLink("docs/readme.md", "api.md?x=1"),
        )
    }

    @Test
    fun `unknown extensions stay inert`() {
        assertEquals(
            MarkdownFileAssets.Target.Inert("not-a-file"),
            MarkdownFileAssets.resolveFileLink("docs/readme.md", "not-a-file"),
        )
    }

    @Test
    fun `remote and anchor targets keep their class`() {
        assertEquals(
            MarkdownFileAssets.Target.Remote("https://example.com/a.md"),
            MarkdownFileAssets.resolveFileLink("docs/readme.md", "https://example.com/a.md"),
        )
        assertEquals(
            MarkdownFileAssets.Target.Remote("//cdn.example.com/x.png"),
            MarkdownFileAssets.resolveFileLink("docs/readme.md", "//cdn.example.com/x.png"),
        )
        assertEquals(
            MarkdownFileAssets.Target.Anchor("#intro"),
            MarkdownFileAssets.resolveFileLink("docs/readme.md", "#intro"),
        )
    }

    @Test
    fun `deny-listed schemes are inert while mailto stays a uri`() {
        assertEquals(
            MarkdownFileAssets.Target.Inert("javascript:alert(1)"),
            MarkdownFileAssets.resolveFileLink("docs/readme.md", "javascript:alert(1)"),
        )
        assertEquals(
            MarkdownFileAssets.Target.Uri("mailto:a@b.c"),
            MarkdownFileAssets.resolveFileLink("docs/readme.md", "mailto:a@b.c"),
        )
    }

    @Test
    fun `tilde paths stay inert`() {
        assertEquals(
            MarkdownFileAssets.Target.Inert("~/notes.md"),
            MarkdownFileAssets.resolveFileLink("docs/readme.md", "~/notes.md"),
        )
    }

    @Test
    fun `absolute targets require workspace containment`() {
        assertEquals(
            MarkdownFileAssets.Target.Inert("/etc/passwd"),
            MarkdownFileAssets.resolveFileLink("docs/readme.md", "/etc/passwd", workspacePath = "/home/u/proj"),
        )
        assertEquals(
            MarkdownFileAssets.Target.Local("/home/u/proj/docs/a.md"),
            MarkdownFileAssets.resolveFileLink("docs/readme.md", "/home/u/proj/docs/a.md", workspacePath = "/home/u/proj"),
        )
        // No workspace metadata: fail closed.
        assertEquals(
            MarkdownFileAssets.Target.Inert("/home/u/proj/docs/a.md"),
            MarkdownFileAssets.resolveFileLink("docs/readme.md", "/home/u/proj/docs/a.md"),
        )
    }

    @Test
    fun `absolute current file with no workspace is inert for relative targets`() {
        assertEquals(
            MarkdownFileAssets.Target.Inert("a.md"),
            MarkdownFileAssets.resolveFileLink("/home/u/proj/docs/readme.md", "a.md", workspacePath = null),
        )
        assertEquals(
            MarkdownFileAssets.Target.Local("/home/u/proj/docs/a.md"),
            MarkdownFileAssets.resolveFileLink("/home/u/proj/docs/readme.md", "a.md", workspacePath = "/home/u/proj"),
        )
    }

    @Test
    fun `percent-encoded hrefs decode`() {
        assertEquals(
            MarkdownFileAssets.Target.Local("docs/my file.md"),
            MarkdownFileAssets.resolveFileLink("docs/readme.md", "my%20file.md"),
        )
    }

    @Test
    fun `windows style paths resolve`() {
        assertEquals(
            MarkdownFileAssets.Target.Local("docs\\api.md".replace('\\', '/')),
            MarkdownFileAssets.resolveFileLink("docs\\readme.md".replace('\\', '/'), "api.md"),
        )
        // Windows absolute target, within workspace, case-insensitive compare.
        assertEquals(
            MarkdownFileAssets.Target.Local("C:/Users/u/proj/docs/a.md"),
            MarkdownFileAssets.resolveFileLink(
                "C:\\Users\\u\\proj\\docs\\readme.md",
                "C:/Users/u/proj/docs/a.md",
                workspacePath = "c:\\users\\u\\proj",
            ),
        )
    }

    // ── resolveFileImage ─────────────────────────────────────────────────────

    @Test
    fun `local image src resolves and non-image locals go inert`() {
        assertEquals(
            MarkdownFileAssets.Target.Local("docs/shot.png"),
            MarkdownFileAssets.resolveFileImage("docs/readme.md", "shot.png"),
        )
        assertEquals(
            MarkdownFileAssets.Target.Inert("data.md"),
            MarkdownFileAssets.resolveFileImage("docs/readme.md", "data.md"),
        )
    }

    @Test
    fun `uri scheme images are inert`() {
        assertEquals(
            MarkdownFileAssets.Target.Inert("data:image/png;base64,AAAA"),
            MarkdownFileAssets.resolveFileImage("docs/readme.md", "data:image/png;base64,AAAA"),
        )
    }

    @Test
    fun `remote images stay remote`() {
        assertEquals(
            MarkdownFileAssets.Target.Remote("https://cdn.example.com/x.png"),
            MarkdownFileAssets.resolveFileImage("docs/readme.md", "https://cdn.example.com/x.png"),
        )
    }

    // ── image mime lookup ────────────────────────────────────────────────────

    @Test
    fun `image mime map covers the web extensions`() {
        assertEquals("image/png", MarkdownFileAssets.imageMimeType("a/b/x.png"))
        assertEquals("image/svg+xml", MarkdownFileAssets.imageMimeType("icon.svg"))
        assertEquals("image/jpeg", MarkdownFileAssets.imageMimeType("pic.JPG"))
        assertNull(MarkdownFileAssets.imageMimeType("file.md"))
        assertNull(MarkdownFileAssets.imageMimeType("noext"))
    }

    // ── lexical helpers ──────────────────────────────────────────────────────

    @Test
    fun `lexical path resolution pops and fails on escape`() {
        assertEquals("/a/b", MarkdownFileAssets.resolveLexicalPath("/a/c/../b"))
        assertNull(MarkdownFileAssets.resolveLexicalPath("/../a"))
        assertEquals("a/b", MarkdownFileAssets.resolveLexicalPath("a/./b"))
        // Windows drive root cannot be popped.
        assertNull(MarkdownFileAssets.resolveLexicalPath("C:\\..\\x"))
    }

    @Test
    fun `workspace containment compares windows case-insensitively`() {
        assertTrue(MarkdownFileAssets.isWithinWorkspace("C:\\Users\\u\\proj\\a.md", "c:\\users\\u\\proj"))
        assertTrue(MarkdownFileAssets.isWithinWorkspace("/home/u/proj", "/home/u/proj"))
        assertTrue(!MarkdownFileAssets.isWithinWorkspace("/home/u/proj-other/a", "/home/u/proj"))
    }
}
