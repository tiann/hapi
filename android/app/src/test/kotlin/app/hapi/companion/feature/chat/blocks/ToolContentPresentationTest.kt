package app.hapi.companion.feature.chat.blocks

import app.hapi.companion.feature.chat.terminalCommand
import app.hapi.protocol.chat.ChatToolCall
import app.hapi.protocol.git.DiffLineKind
import app.hapi.protocol.wire.HapiJson
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.JsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue

class ToolContentPresentationTest {
    private fun json(text: String) = HapiJson.parseToJsonElement(text)
    private fun tool(
        name: String = "Bash",
        input: JsonElement? = null,
        result: JsonElement? = null,
        state: String = "completed",
        nativeKind: String? = null,
    ) = ChatToolCall(
        id = "tool", name = name, state = state, input = input, createdAt = 0, description = null,
        nativeKind = nativeKind, result = result,
    )

    @Test fun aliasesAndFreeformInputsDoNotRewriteRecordedCalls() {
        val call = tool("functions.exec_command", input = json("""{"cmd":"printf 'hello\\n'","workdir":"/workspace"}"""))
        assertEquals("Bash", toolPresentationName(call.name))
        assertEquals("functions.exec_command", call.name)
        assertEquals("printf 'hello\\n'", terminalCommand(call.input))
        assertEquals("CodexPatch", toolPresentationName("functions.apply_patch"))
        assertEquals("mcp__server__exec_command", toolPresentationName("mcp__server__exec_command"))
        val source = "text(await tools.exec_command({cmd: 'pwd'}));\n"
        assertEquals(source, toolSourceInput(JsonPrimitive(source), listOf("code")))
        assertEquals("*** Begin Patch\n", toolSourceInput(json("""{"patch":"*** Begin Patch\n"}"""), listOf("patch")))
        assertNull(toolSourceInput(json("""{"unknown":true}"""), listOf("patch")))
    }

    @Test fun dshLowercaseSnakeNamesResolveOntoTheirCapitalizedTwins() {
        // Web `knownTools.tsx` + the `_all`/`_results` registries alias DSH's
        // raw lowercase names onto the same views as their twins; the
        // presentation-name alias is the mobile equivalent.
        for ((raw, twin) in listOf(
            "bash" to "Bash", "read" to "Read", "edit" to "Edit", "write" to "Write",
            "grep" to "Grep", "glob" to "Glob", "web_fetch" to "WebFetch",
            "web_search" to "WebSearch", "todo_write" to "TodoWrite",
            "functions.apply_patch" to "CodexPatch", "functions.exec_command" to "Bash",
        )) {
            assertEquals(twin, toolPresentationName(raw), raw)
        }
        // Foreign names stay untouched (no forced casing or prefix strip).
        assertEquals("read_image", toolPresentationName("read_image"))
        assertEquals("Bash", toolPresentationName("Bash"))
        assertEquals("update_plan", toolPresentationName("update_plan"))
    }

    @Test fun hermesBuiltinNamesResolveOntoTheirCapitalizedTwins() {
        // Hermes titles its tool calls "<name>: <preview>"; the preview is
        // stripped at derivation and the bare name must resolve through the
        // same alias table (web `knownTools.tsx` hermes entries).
        for ((raw, twin) in listOf(
            "terminal" to "Bash", "read_file" to "Read", "write_file" to "Write",
            "search_files" to "Glob", "web_extract" to "WebFetch",
            "web_search" to "WebSearch", "todo_list" to "TodoWrite",
            "patch" to "CodexPatch",
        )) {
            assertEquals(twin, toolPresentationName(raw), raw)
        }
    }

    @Test fun aliasedResultStylesMatchTheirTwinsAndDegradeOnForeignShapes() {
        // Result-view selection follows the alias: dsh web results render
        // markdown, reads render source, bash renders terminal — while empty
        // or foreign inputs fall back through the generic paths instead of
        // crashing on the twin's expected keys.
        assertEquals(ToolResultStyle.Markdown, toolResultStyle(tool("web_fetch")))
        assertEquals(ToolResultStyle.Markdown, toolResultStyle(tool("web_search")))
        assertEquals(ToolResultStyle.Code(null), toolResultStyle(tool("read")))
        assertEquals(ToolResultStyle.Terminal, toolResultStyle(tool("bash")))
        assertEquals(ToolResultStyle.Terminal, toolResultStyle(tool("read", state = "error")))
        // A foreign `read`-shaped input still yields the twin's code style;
        // the bodies degrade to the generic JSON view for missing keys.
        // The style carries the file whose extension names the language.
        assertEquals(ToolResultStyle.Code("kotlin", "a.kt"), toolResultStyle(tool("read", input = json("""{"file_path":"a.kt"}"""))))
        assertEquals(ToolResultStyle.Terminal, toolResultStyle(tool("grep", input = json("""{"pattern":"x"}"""))))
    }

    @Test fun codexPatchKeepsHunksWithTheirFileAndPreservesPathFallback() {
        val diff = "@@ -1 +1 @@\n-2\n+3\n"
        for (input in listOf(
            """{"changes":{"left/example.txt":{"type":"update","unified_diff":"@@ -1 +1 @@\n-2\n+3\n"},"right/example.txt":{"type":"update"}}}""",
            """{"changes":[{"path":"left/example.txt","kind":{"type":"update"},"diff":"@@ -1 +1 @@\n-2\n+3\n"},{"path":"right/example.txt","kind":{"type":"add"},"diff":"@@ -1 +1 @@\n-2\n+3\n"}]}""",
        )) {
            val files = codexPatchFiles(json(input))
            assertEquals(listOf("left/example.txt", "right/example.txt"), files.map { it.path })
            assertEquals(listOf(diff, null), files.map { it.diff })
            val file = requireNotNull(codexPatchDiff(diff, files.first().path))
            assertEquals("left/example.txt", file.displayPath)
            assertEquals(listOf("2", "3"), file.hunks.single().lines.map { it.text })
            assertEquals(listOf(DiffLineKind.REMOVE, DiffLineKind.ADD), file.hunks.single().lines.map { it.kind })
        }
    }

    @Test fun planProposalsReadInputAndPreserveTheCompleteDocument() {
        val plan = "\n# 计划 👩🏽‍💻\n\n" + "- Inspect **input.plan**  \n".repeat(1_000) + "last  \n"
        for (name in listOf("ExitPlanMode", "exit_plan_mode")) {
            val input = JsonObject(mapOf("plan" to JsonPrimitive(plan), "extra" to JsonPrimitive(true)))
            val call = tool(name, input, JsonNull)
            assertTrue(isPlanProposalTool(name))
            assertEquals(plan, planProposalMarkdown(call))
            assertEquals(input, call.input)
            assertFalse(planProposalShowsResult(call))
            for (result in listOf(JsonPrimitive("Approved"), json("""{"error":"Failed"}"""))) {
                assertTrue(planProposalShowsResult(tool(name, input, result)))
            }
            for (result in listOf(null, JsonNull, JsonPrimitive(" \n"))) {
                assertFalse(planProposalShowsResult(tool(name, input, result)))
            }
            assertTrue(planProposalShowsResult(tool(name, input, state = "error")))
            for (value in listOf("null", "[]", "{}", """{"plan":null}""", """{"plan":42}""",
                """{"plan":[]}""", """{"plan":"  \n"}""", """"a raw string"""")) {
                assertNull(planProposalMarkdown(tool(name, json(value))), value)
            }
        }
        val input = JsonObject(mapOf("plan" to JsonPrimitive(plan)))
        assertNull(planProposalMarkdown(tool("update_plan", input)))
        assertNull(planProposalMarkdown(tool("mcp__server__ExitPlanMode", input)))
        assertNull(planProposalMarkdown(tool("update_plan", json("""{"plan":[{"step":"Inspect","status":"completed"}]}"""))))
    }

    @Test fun resultEnvelopesAndWhitespace() {
        for (payload in listOf("""{"output":"hello\n"}""", """{"result":{"data":{"text":"hello\n"}}}""",
            """{"content":["hello\n"]}""", """{"file":{"content":"hello\n"}}""",
            """{"output":{"stdout":"hello\n","stderr":""}}""")) {
            assertEquals("hello\n", extractResultText(json(payload)), payload)
        }
        assertEquals("  out  \n\n\nstderr:\n err \n", extractResultText(json("""{"stdout":"  out  \n","stderr":" err \n"}""")))
        assertEquals("failed", extractResultText(json("""{"stdout":"","error":{"message":"failed"}}""")))
        assertEquals("", extractResultText(json("""{"content":""}""")))
    }

    @Test fun mixedContentAndUnknownResultsStayAccessibleAsJson() {
        val mixed = json("""{"content":[{"type":"text","text":"caption"},{"type":"image","data":"abc"}],"text":"do not drop image"}""")
        assertNull(extractResultText(mixed))
        assertEquals(mixed, json(assertIs<ResultRendering.Json>(resultRendering(tool(result = mixed))).pretty))
        assertNull(extractResultText(json("""{"data":{"result":{"data":{"result":{"data":{"text":"too deep"}}}}}}""")))
        assertNull(extractResultText(JsonPrimitive(42)))
    }

    @Test fun fileAndMarkdownResultsUseSemanticRenderersButErrorsStayLiteral() {
        val input = json("""{"file_path":"/workspace/main.ts"}""")
        val result = json("""{"file":{"filePath":"main.swift","content":"let x = 1\n"}}""")
        val rendered = assertIs<ResultRendering.Read>(resultRendering(tool("functions.Read", input, result)))
        assertEquals("let x = 1\n", rendered.text)
        assertEquals("swift", rendered.language)
        assertEquals("main.swift", rendered.path)
        assertNull(rendered.startLine)
        val parsed = json("""{"parsed_cmd":[{"type":"read","name":"main.kt"}]}""")
        assertEquals(ToolResultStyle.Code("kotlin", "main.kt"), toolResultStyle(tool("CodexBash", input = parsed)))
        assertEquals(ToolResultStyle.Markdown, toolResultStyle(tool("WebFetch")))
        assertEquals(ToolResultStyle.Terminal, toolResultStyle(tool("WebFetch", state = "error")))
        assertEquals(ToolResultStyle.Terminal, toolResultStyle(tool("Read", input = input, state = "error")))
    }

    @Test fun largeResultsAreNotTruncatedOrEagerlyParsed() {
        val diff = "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+new\n"
        assertIs<ResultRendering.Diffs>(resultRendering(tool(result = JsonPrimitive(diff))))
        val text = diff + " context 中👩🏽‍💻\n".repeat(10_000) + "last  \n"
        assertEquals(text, assertIs<ResultRendering.Terminal>(resultRendering(tool(result = JsonPrimitive(text)))).text)
        val markdown = assertIs<ResultRendering.Code>(resultRendering(tool("WebFetch", result = JsonPrimitive(text))))
        assertEquals(text, markdown.text)
        assertEquals("markdown", markdown.language)
        assertNull(resultRendering(tool(result = JsonNull)))
    }

    @Test fun pagesPreserveUnicodeAndTheEntirePayload() {
        val text = "x".repeat(TOOL_TEXT_PAGE_SIZE - 1) + "👩🏽‍💻中\n".repeat(20_000) + "last  \n"
        val pages = toolTextPages(text)
        assertTrue(pages.size > 1)
        assertEquals(text, pages.joinToString(""))
        assertTrue(pages.all { it.length <= TOOL_TEXT_PAGE_SIZE && !Character.isHighSurrogate(it.last()) && !Character.isLowSurrogate(it.first()) })
        assertEquals(emptyList(), toolTextPages(""))
        assertEquals(listOf("hello\n"), toolTextPages("hello\n"))
    }

    @Test fun commandMetadataSurvivesEmptyOutputAndNestedWrappers() {
        val result = json("""{"output":{"stdout":"","exitCode":1,"status":"failed","session_id":42}}""")
        assertEquals("", extractResultText(result))
        assertEquals(listOf("exit_code: 1", "status: failed", "session_id: 42"), toolResultMetadata(result))
        assertEquals(emptyList(), toolResultMetadata(json("""{"exit_code":null,"status":{"text":"not metadata"}}""")))
    }

    @Test fun bashStreamsRenderApartWithTheirExitOrStatusBadge() {
        // Web `BashResultView` / `CodexBashResultView`: two labelled blocks, and
        // the pill the codex view puts above them (`_results.tsx`:529-539,574-581).
        val both = assertIs<ResultRendering.Streams>(
            resultRendering(tool("Bash", result = json("""{"stdout":"out\n","stderr":"warn\n","exit_code":1}"""))),
        )
        assertEquals("out\n", both.stdout)
        assertEquals("warn\n", both.stderr)
        assertEquals("exit 1", both.badge)
        // Nested output envelope, camelCase code.
        val nested = assertIs<ResultRendering.Streams>(
            resultRendering(tool("bash", result = json("""{"output":{"stdout":"o","stderr":"e","exitCode":0}}"""))),
        )
        assertEquals("exit 0", nested.badge)
        // A status word stands in when the payload has no code.
        assertEquals(
            "failed",
            assertIs<ResultRendering.Streams>(resultRendering(tool("CodexBash", result = json("""{"stdout":"o","status":"failed"}""")))).badge,
        )
        // An empty pair keeps the pill (web: "Done" / "(no output)") …
        val empty = assertIs<ResultRendering.Streams>(
            resultRendering(tool("Bash", result = json("""{"stdout":"","stderr":"","exit_code":0}"""))),
        )
        assertNull(empty.stdout)
        assertNull(empty.stderr)
        assertEquals("exit 0", empty.badge)
        // … while an empty pair with nothing to say falls back through the generic paths.
        assertEquals(
            "failed",
            assertIs<ResultRendering.Terminal>(resultRendering(tool("Bash", result = json("""{"stdout":"","error":{"message":"failed"}}""")))).text,
        )
        // The merged paragraph is still what every other reader gets.
        assertEquals("  out  \n\n\nstderr:\n err \n", extractResultText(json("""{"stdout":"  out  \n","stderr":" err \n"}""")))
        assertEquals(StdoutStderr(null, "err"), extractStdoutStderr(json("""{"result":{"data":{"stderr":"err"}}}""")))
        assertNull(extractStdoutStderr(json("""{"content":"not a stream"}""")))
    }

    @Test fun readResultsCarryThePathLineAndTheStartingLine() {
        // agy prefixes every line with the file's own line number; the prefix
        // is stripped and the first number becomes the gutter's start.
        val numbered = assertIs<ResultRendering.Read>(
            resultRendering(
                tool(
                    "read",
                    input = json("""{"file_path":"/w/src/main.kt"}"""),
                    result = JsonPrimitive("50: val a = 1\n51: val b = 2"),
                    nativeKind = "agy-numbered-read",
                ),
            ),
        )
        assertEquals("val a = 1\nval b = 2", numbered.text)
        assertEquals(50, numbered.startLine)
        assertEquals("/w/src/main.kt", numbered.path)
        assertEquals("kotlin", numbered.language)

        // Prefixes that skip a line are not a numbered block: nothing is stripped.
        val verbatim = assertIs<ResultRendering.Read>(
            resultRendering(tool("Read", input = json("""{"file_path":"a.txt"}"""), result = JsonPrimitive("1: a\n3: b\n"))),
        )
        assertEquals("1: a\n3: b\n", verbatim.text)
        assertNull(verbatim.startLine)

        // opencode's envelope: the path comes from the wrapper, the closing
        // note goes, and the language is sniffed from the content.
        val wrapped = assertIs<ResultRendering.Read>(
            resultRendering(
                tool(
                    "Read",
                    result = JsonPrimitive(
                        "<path>/w/run.py</path>\n<type>file</type>\n<content>\ndef go():\n  pass\n(End of file - total 2 lines)\n</content>\n",
                    ),
                ),
            ),
        )
        assertEquals("/w/run.py", wrapped.path)
        assertEquals("def go():\n  pass", wrapped.text)
        assertEquals("python", wrapped.language)

        // `result.file` keeps its own path, and its content is not re-parsed as numbered.
        val file = assertIs<ResultRendering.Read>(
            resultRendering(
                tool(
                    "Read",
                    input = json("""{"file_path":"/w/main.ts"}"""),
                    result = json("""{"file":{"filePath":"/w/main.ts","content":"1: kept\n2: kept too\n"}}"""),
                ),
            ),
        )
        assertEquals("/w/main.ts", file.path)
        assertEquals("1: kept\n2: kept too\n", file.text)
        assertEquals("typescript", file.language)
        assertNull(file.startLine)
    }

    @Test fun readLanguageComesFromThePathThenFromTheContent() {
        assertEquals("kotlin", inferCodeLanguage("/w/a.kt", "whatever"))
        assertEquals("json", inferCodeLanguage("/w/a.log", """{"a": 1}"""))
        assertEquals("html", inferCodeLanguage(null, "<div>x</div>"))
        assertEquals("diff", inferCodeLanguage(null, "@@ -1 +1 @@\n-a\n+b"))
        assertEquals("shellscript", inferCodeLanguage(null, "#!/bin/sh\necho x"))
        assertEquals("typescript", inferCodeLanguage(null, "const a = 1"))
        assertEquals("python", inferCodeLanguage(null, "def go():\n  pass"))
        assertNull(inferCodeLanguage("/w/a.txt", "plain words"))
        // `languageForPath`'s own answers stay where they were.
        assertEquals("typescript", languageForPath("C:\\work\\main.MTS"))
        assertNull(languageForPath("/work.ts/README"))
        assertEquals("main.kt", basenamePath("/w/src/main.kt"))
        assertEquals("main.kt", basenamePath("C:\\w\\main.kt"))
    }

    @Test fun optionDescriptionsAndLanguageInference() {
        assertEquals("Fast — Less detail", toolQuestionOptionText(json("""{"label":"Fast","description":"Less detail"}""")))
        assertEquals("Yes", toolQuestionOptionText(JsonPrimitive("Yes")))
        assertEquals("1", toolQuestionOptionText(JsonPrimitive(1)))
        assertEquals("typescript", languageForPath("C:\\work\\main.MTS"))
        assertEquals("dockerfile", languageForPath("/work/Dockerfile"))
        assertNull(languageForPath("/work.ts/README"))
    }
}
