package app.hapi.companion.ui.markdown

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * The code block's colours against what the web's highlighter gives the same
 * tokens (shiki, `github-light`; the samples and its output are in the
 * style-parity sandbox: `out/chat-b19/shiki-colors.txt`).
 */
class CodeHighlighterTest {
    private val colors = CodeColors(dark = false, text = 0xFF111827.toInt())

    /** Each coloured token with the name of what it is. */
    private fun spans(code: String, language: String): List<Pair<String, String>> {
        val names = mapOf(
            colors.keyword to "keyword", colors.string to "string", colors.constant to "constant",
            colors.comment to "comment", colors.entity to "entity", colors.text to "text",
        )
        return CodeHighlighter.highlight(code, language, colors)
            .filterIsInstance<dev.snipme.highlights.model.ColorHighlight>()
            .map { code.substring(it.location.start, it.location.end) to names.getValue(it.rgb) }
    }

    private fun coloured(code: String, language: String): Map<String, String> = spans(code, language).toMap()

    @Test fun resolvesLanguagesTheWayTheWebDoes() {
        assertEquals("shellscript", CodeHighlighter.resolve(" Bash "))
        assertEquals("shellscript", CodeHighlighter.resolve("language-sh"))
        assertEquals("typescript", CodeHighlighter.resolve("tsx"))
        assertEquals(null, CodeHighlighter.resolve("plaintext"))
        assertEquals(null, CodeHighlighter.resolve(null))
        assertEquals("yaml", CodeHighlighter.resolve("yml"))
    }

    @Test fun theLanguagesThisCannotColourStayPlain() {
        assertTrue(CodeHighlighter.knows("kotlin"))
        assertTrue(CodeHighlighter.knows("json"))
        assertTrue(!CodeHighlighter.knows("brainfuck"))
        assertTrue(!CodeHighlighter.knows(null))
        assertEquals(emptyList(), CodeHighlighter.highlight("   ", "json", colors))
        assertEquals(emptyList(), CodeHighlighter.highlight("a: 1", "brainfuck", colors))
    }

    @Test fun theCliOutputCardReadsAsOnTheWeb() {
        val content = "命令:\n/context\n\n命令消息:\ncontext\n\n命令参数:\n\n标准输出:\nContext usage: 84k/200k tokens (42%)"
        assertEquals(
            listOf(
                "命令:" to "entity", "/context" to "entity", "命令消息:" to "entity", "context" to "entity",
                "命令参数:" to "entity", "标准输出:" to "entity",
                "Context" to "entity", "usage:" to "string", "84k/200k" to "string", "tokens" to "string",
                "(42%)" to "text",
            ),
            spans(content, "shellscript"),
        )
    }

    @Test fun shellScriptCommandsBuiltInsArgumentsAndHeredocs() {
        val code = listOf(
            "#!/bin/bash",
            "set -euo pipefail",
            "export PATH=\"\$HOME/bin:\$PATH\"",
            "cd /tmp && ls -la | grep -v '^d' > out.txt",
            "cat <<EOF",
            "hello world",
            "EOF",
            "bun test 2>&1",
        ).joinToString("\n")
        val got = coloured(code, "shellscript")
        assertEquals("comment", got["#!/bin/bash"])
        assertEquals("constant", got["set"])
        assertEquals("constant", got["-euo"])
        assertEquals("string", got["pipefail"])
        assertEquals("keyword", got["export"])
        assertEquals("keyword", got["="])
        assertEquals("constant", got["cd"])
        assertEquals("string", got["/tmp"])
        assertEquals("entity", got["ls"])
        assertEquals("keyword", got["|"])
        assertEquals("entity", got["grep"])
        assertEquals("string", got["'^d'"])
        assertEquals("keyword", got[">"])
        assertEquals("entity", got["cat"])
        assertEquals("string", got["hello world"])
        assertEquals("keyword", got["2"])
        assertEquals("string", got["test"])
    }

    @Test fun aCommandOnItsOwnLineIsANameWhateverItIsCalled() {
        val got = coloured("bun test\n84k/2 42 1\nnpm run build", "shellscript")
        assertEquals("entity", got["bun"])
        assertEquals("string", got["test"])
        assertEquals("entity", got["84k/2"])
        assertEquals("constant", got["42"])
        assertEquals("entity", got["npm"])
    }

    @Test fun kotlinConstantsNamesAndStrings() {
        val got = coloured("let ready = true\nfun name(x: Int): String = \"s\"\nval list = listOf(1, 2)\n// a comment", "kotlin")
        assertEquals("constant", got["true"])
        assertEquals("keyword", got["fun"])
        assertEquals("entity", got["name"])
        assertEquals("entity", got["Int"])
        assertEquals("entity", got["String"])
        assertEquals("string", got["\"s\""])
        assertEquals("entity", got["listOf"])
        assertEquals("constant", got["1"])
        assertEquals("comment", got["// a comment"])
        assertTrue("ready" !in got)
        assertTrue(":" !in got)
    }

    @Test fun scriptTypesAndDecorators() {
        val got = coloured(
            "@dec\nclass C extends D {\n  n: number = 42\n  f(): void { return 1 }\n}\nconst m = new C(\"s\")\nlet ready = true\nconst s = setTimeout(() => 1)",
            "typescript",
        )
        assertEquals("entity", got["C"])
        assertEquals("entity", got["D"])
        assertEquals("entity", got["f"])
        assertEquals("constant", got["number"])
        assertEquals("constant", got["void"])
        assertEquals("constant", got["42"])
        assertEquals("constant", got["true"])
        assertEquals("constant", got["setTimeout"])
        assertTrue("m" !in got && "ready" !in got && "s" !in got, "a variable after a keyword is not a name: $got")
        assertEquals("string", got["\"s\""])
        assertTrue("@dec" !in got && "dec" !in got, "a script's decorator is the text's own colour: $got")
    }

    @Test fun operatorsAreRedAsOnTheWeb() {
        val ktCode = "val a = 1\nif (a == 1) { f(a) -> b }\nfun g(x: Int): Int = x * 2"
        val kt = coloured(ktCode, "kotlin")
        println("OPS kotlin " + spans(ktCode, "kotlin"))
        assertEquals("keyword", kt["="], "kotlin =")
        assertEquals("keyword", kt["=="], "kotlin ==")
        assertEquals("keyword", kt["->"], "kotlin ->")
        assertEquals("keyword", kt["*"], "kotlin *")
        assertEquals("constant", kt["1"], "kotlin 1")
        // A colon is punctuation in Kotlin, an operator in the scripts.
        assertTrue(":" !in kt, "kotlin :")
        val tsCode = "const g = (x) => x * 2\nlet s: string = \"x\"\nif (a === 1) f(a)"
        val ts = coloured(tsCode, "typescript")
        println("OPS typescript " + spans(tsCode, "typescript"))
        assertEquals("keyword", ts["=>"], "ts =>")
        assertEquals("keyword", ts[":"], "ts :")
        assertEquals("keyword", ts["==="], "ts ===")
        assertEquals("string", ts["\"x\""], "ts string")
        val pyCode = "a = 1\nif a == 1: f(a)\nprint(\"=\")"
        val py = coloured(pyCode, "python")
        println("OPS python " + spans(pyCode, "python"))
        assertEquals("keyword", py["="], "py =")
        assertEquals("keyword", py["=="], "py ==")
        assertTrue(":" !in py, "a block's colon is punctuation")
        assertEquals("string", py["\"=\""], "py string")
    }

    @Test fun pythonBuiltInsAndDefinitions() {
        val code = "@app.get(\"/\")\ndef read_items():\n    print(len([1]))\n    return True\n"
        val got = coloured(code, "python")
        assertEquals("entity", got["read_items"])
        assertEquals("constant", got["print"])
        assertEquals("constant", got["len"])
        assertEquals("constant", got["True"])
        assertEquals("string", got["\"/\""])
        assertTrue(spans(code, "python").any { it.first.contains("app") && it.second == "entity" }, "a decorator is drawn as a name")
    }

    @Test fun jsonKeysValuesAndConstants() {
        val got = coloured("{ \"model\": \"gpt\", \"n\": 1.5e3, \"ok\": true, \"x\": null }", "json")
        assertEquals("constant", got["\"model\""])
        assertEquals("string", got["\"gpt\""])
        assertEquals("constant", got["\"n\""])
        assertEquals("constant", got["1.5e3"])
        assertEquals("constant", got["\"ok\""])
        assertEquals("constant", got["true"])
        assertEquals("constant", got["null"])
        assertEquals("constant", got["\"x\""])
    }

    @Test fun `R3-11 operators regexes are cached and not recompiled per call`() {
        assertTrue(CodeHighlighter.operators(true) === CodeHighlighter.operators(true))
        assertTrue(CodeHighlighter.operators(false) === CodeHighlighter.operators(false))
        assertTrue(CodeHighlighter.operators(true) !== CodeHighlighter.operators(false))
    }

    @Test fun `R3-11 truncateCollapsedPreview bounds lines and characters for collapsed CodeBlock`() {
        val longLines = (1..100).joinToString("\n") { "line $it" }
        val truncatedByLines = truncateCollapsedPreview(longLines, maxLines = 24, maxChars = 10_000)
        assertEquals(24, truncatedByLines.count { it == '\n' } + 1)
        assertTrue(truncatedByLines.endsWith("line 24"))

        val singleHugeLine = "x".repeat(5_000)
        val truncatedByChars = truncateCollapsedPreview(singleHugeLine, maxLines = 24, maxChars = 2_400)
        assertEquals(2_400, truncatedByChars.length)
    }
}
