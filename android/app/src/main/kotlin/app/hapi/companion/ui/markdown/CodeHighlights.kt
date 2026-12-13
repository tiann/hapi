package app.hapi.companion.ui.markdown

import dev.snipme.highlights.Highlights
import dev.snipme.highlights.model.BoldHighlight
import dev.snipme.highlights.model.ColorHighlight
import dev.snipme.highlights.model.CodeHighlight
import dev.snipme.highlights.model.PhraseLocation
import dev.snipme.highlights.model.SyntaxLanguage
import dev.snipme.highlights.model.SyntaxTheme

/**
 * The colours the web draws code in — shiki's `github-light` / `github-dark`
 * — by what a token is.
 *
 * @property text the code's own colour (`--app-fg`): what has no class of its own.
 */
internal class CodeColors(val dark: Boolean, val text: Int) {
    val keyword: Int = pick(dark, 0xD73A49, 0xF97583)
    val string: Int = pick(dark, 0x032F62, 0x9ECBFF)
    /** Numbers, booleans, built-ins and options. */
    val constant: Int = pick(dark, 0x005CC5, 0x79B8FF)
    val comment: Int = pick(dark, 0x6A737D, 0x6A737D)
    /** Function, class and command names. */
    val entity: Int = pick(dark, 0x6F42C1, 0xB392F0)

    private companion object {
        fun pick(dark: Boolean, light: Int, darkValue: Int) = 0xFF000000.toInt() or (if (dark) darkValue else light)
    }
}

/**
 * What colour each token of a code block gets, to read as the web's
 * (shiki, `github-light` / `github-dark`).
 *
 * Shiki knows whole grammars; this has the `highlights` library for the
 * C-like languages and a handful of small scanners of its own — shell (the
 * command on a line, its built-ins, arguments, heredocs), JSON, and, since
 * P6w, the config and markup families the library has no grammar for: YAML,
 * SQL, HTML, CSS, TOML, INI, unified diffs, Dockerfile and Makefile. Since P6x
 * five more: PowerShell, XML (the markup scanner, which is the same shape),
 * Markdown, SCSS (the CSS scanner with its variables and interpolation) and
 * GraphQL — the names a fence most often carries and that used to read as one
 * grey mass, aliases included (`ps1`, `md`, `gql` resolved to something with no
 * scanner behind it). The library leaves the operators and the names of
 * functions and classes in the text's own colour; both are coloured here as the
 * web colours them.
 *
 * Those fourteen are **limited rules, not grammars**: a key or a property or a
 * tag name, a quoted string, a number or a literal, a comment, and the keywords
 * each one actually uses. Token-for-token equality with shiki is not the goal
 * and is not claimed — the goal is that a config file, a query, a diff or an
 * HTML snippet stops reading as one grey mass, which is what told a reader
 * "this block has no colours" (P6w D). Anything a scanner does not recognise
 * keeps the text's own colour, so a wrong guess costs a shade, never a word.
 * Still plain here and coloured there: types the C-like languages write in
 * lower case, object properties, template strings and generics' angle
 * brackets. Highlighting is cosmetic: nothing in here may throw at the caller.
 *
 * None of the scanners added in P6x compiles a regular expression: Android's
 * engine is ICU's, whose syntax is not the JVM's the unit tests run on (a bare
 * `}` in a `${…}` pattern took the app down for eighteen releases, 2026-12-03).
 * A scanner that only walks characters cannot carry that class of bug to a
 * device the gates never see.
 */
internal object CodeHighlighter {
    /** The web's `langAlias`, plus the ones the app had before. */
    private val ALIASES = mapOf(
        "sh" to "shellscript", "bash" to "shellscript", "zsh" to "shellscript", "shell" to "shellscript",
        "shellsession" to "shellscript",
        "ps1" to "powershell", "ps" to "powershell", "properties" to "ini", "kts" to "kotlin", "kt" to "kotlin",
        "c#" to "csharp", "dockerfile" to "docker", "js" to "javascript", "jsx" to "javascript", "mjs" to "javascript",
        "cjs" to "javascript", "ts" to "typescript", "tsx" to "typescript", "mts" to "typescript", "cts" to "typescript",
        "yml" to "yaml", "md" to "markdown", "htm" to "html", "pgsql" to "sql", "mysql" to "sql", "postgres" to "sql",
        "gql" to "graphql", "py" to "python", "rb" to "ruby", "rs" to "rust", "cs" to "csharp", "c++" to "cpp",
        "golang" to "go", "makefile" to "make",
    )

    private val LIBRARY_LANGUAGES = mapOf(
        "c" to SyntaxLanguage.C, "cpp" to SyntaxLanguage.CPP, "dart" to SyntaxLanguage.DART,
        "java" to SyntaxLanguage.JAVA, "kotlin" to SyntaxLanguage.KOTLIN, "rust" to SyntaxLanguage.RUST,
        "csharp" to SyntaxLanguage.CSHARP, "coffeescript" to SyntaxLanguage.COFFEESCRIPT,
        "javascript" to SyntaxLanguage.JAVASCRIPT, "perl" to SyntaxLanguage.PERL, "python" to SyntaxLanguage.PYTHON,
        "ruby" to SyntaxLanguage.RUBY, "swift" to SyntaxLanguage.SWIFT, "typescript" to SyntaxLanguage.TYPESCRIPT,
        "go" to SyntaxLanguage.GO, "php" to SyntaxLanguage.PHP,
    )

    private val LITERAL_WORDS = setOf(
        "true", "false", "null", "undefined", "None", "True", "False", "nil", "Nil", "YES", "NO",
    )

    private val SCRIPT_TYPES = setOf(
        "number", "string", "boolean", "any", "unknown", "never", "void", "object", "symbol", "bigint",
    )

    /** The word before a function or a type's name. */
    private val DEFINITION_KEYWORDS = setOf(
        "def", "class", "fun", "function", "struct", "enum", "interface", "trait", "typealias", "type",
        "new", "extends", "implements", "fn", "protocol", "namespace", "record", "object",
    )

    /** Called like a function, drawn as a constant: the language's own. */
    private val SCRIPT_BUILTINS = setOf(
        "require", "parseInt", "parseFloat", "isNaN", "isFinite", "setTimeout", "setInterval", "clearTimeout",
        "clearInterval", "fetch", "encodeURIComponent", "decodeURIComponent", "encodeURI", "decodeURI",
        "structuredClone", "queueMicrotask", "String", "Number", "Boolean", "Array", "Object", "Promise", "JSON",
        "Math", "Date", "Map", "Set", "WeakMap", "WeakSet", "Symbol", "Error", "TypeError", "RegExp", "Intl",
        "Buffer", "URL", "URLSearchParams", "Headers", "Request", "Response", "AbortController", "Event",
        "EventTarget", "Function", "BigInt", "Reflect", "Proxy",
    )

    private val PYTHON_BUILTINS = setOf(
        "print", "len", "range", "str", "int", "float", "list", "dict", "set", "tuple", "bool", "isinstance",
        "issubclass", "open", "enumerate", "zip", "map", "filter", "sorted", "sum", "min", "max", "abs", "any",
        "all", "repr", "type", "super", "getattr", "setattr", "hasattr", "delattr", "input", "format", "iter",
        "next", "vars", "dir", "id", "hash", "callable", "bytes", "bytearray", "frozenset", "object", "property",
        "staticmethod", "classmethod", "exit", "round", "divmod", "pow", "chr", "ord", "bin", "hex", "oct",
        "complex", "slice", "reversed",
    )

    private val IDENTIFIER = Regex("[A-Za-z_][A-Za-z0-9_]*")

    /**
     * Operators, which every grammar the web uses draws in the keyword
     * colour: assignment, comparison, arrows, arithmetic. A colon is one in
     * the scripts (a type follows it there) and punctuation elsewhere.
     * Pre-compiled once instead of recompiling on every highlight call.
     */
    private val OPERATORS_SCRIPT = Regex("===|!==|==|!=|<=|>=|&&|\\|\\||=>|->|:=|\\+=|-=|\\*=|/=|%=|[=+*/%&!?:-]")
    private val OPERATORS_OTHER = Regex("===|!==|==|!=|<=|>=|&&|\\|\\||=>|->|:=|\\+=|-=|\\*=|/=|%=|[=+*/%&!?-]")

    internal fun operators(script: Boolean): Regex = if (script) OPERATORS_SCRIPT else OPERATORS_OTHER

    /** The web's `resolveLanguage`: the name a fence's language goes by; `null` for plain text. */
    fun resolve(raw: String?): String? {
        if (raw == null) return null
        var lower = raw.lowercase().trim()
        if (lower.startsWith("language-")) lower = lower.removePrefix("language-")
        if (lower == "text" || lower == "plaintext" || lower == "txt") return null
        return ALIASES[lower] ?: lower
    }

    /**
     * The languages with a scanner of their own here: the ones the
     * `highlights` library has no grammar for and the app colours anyway —
     * the nine of P6w and the five of P6x.
     */
    private val SCANNED_LANGUAGES = setOf(
        "yaml", "sql", "html", "css", "toml", "ini", "diff", "docker", "make",
        "powershell", "xml", "markdown", "scss", "graphql",
    )

    /**
     * Whether [language] is one this can colour at all — what the chat block
     * asks before it highlights, and what the shared card asks before it draws
     * spans, so the two can never disagree (`CodeHighlights.spans`).
     */
    fun knows(language: String?): Boolean = when (val name = resolve(language)) {
        null -> false
        "shellscript", "json" -> true
        else -> name in LIBRARY_LANGUAGES || name in SCANNED_LANGUAGES
    }

    fun highlight(code: String, language: String?, colors: CodeColors): List<CodeHighlight> {
        if (code.isBlank() || !knows(language)) return emptyList()
        // Nothing in here is waited on, so an error is as safe to keep to itself as an exception
        // is: a scanner that fails to initialise, or one that runs out of stack on a pathological
        // line, leaves the code plain. (2026-12-03: a pattern the JVM took and Android did not
        // brought the app down, here, on every shell block that was opened.)
        return try {
            when (val name = resolve(language)) {
                "shellscript" -> Shell.highlight(code, colors)
                "json" -> Json.highlight(code, colors)
                "yaml" -> Config.highlight(code, colors, Config.Kind.YAML)
                "toml" -> Config.highlight(code, colors, Config.Kind.TOML)
                "ini" -> Config.highlight(code, colors, Config.Kind.INI)
                "sql" -> Sql.highlight(code, colors)
                "html" -> Markup.highlight(code, colors)
                // XML is the markup scanner's own shape (shiki's xml grammar is
                // html's with stricter names): tags, attributes, quoted values,
                // the declaration, CDATA read as a tag it does not know.
                "xml" -> Markup.highlight(code, colors)
                "css" -> Css.highlight(code, colors)
                "scss" -> Css.highlight(code, colors, scss = true)
                "diff" -> Diff.highlight(code, colors)
                "docker" -> Dockerfile.highlight(code, colors)
                "make" -> Makefile.highlight(code, colors)
                "powershell" -> PowerShell.highlight(code, colors)
                "markdown" -> Markdown.highlight(code, colors)
                "graphql" -> Graphql.highlight(code, colors)
                else -> cLike(code, name!!, colors)
            }
        } catch (_: Throwable) {
            emptyList()
        }
    }

    private fun cLike(code: String, name: String, colors: CodeColors): List<CodeHighlight> {
        val language = LIBRARY_LANGUAGES.getValue(name)
        val script = name == "javascript" || name == "typescript"
        val builtins = when {
            script -> SCRIPT_BUILTINS
            name == "python" -> PYTHON_BUILTINS
            else -> emptySet()
        }
        val library = Highlights.Builder()
            .code(code)
            .language(language)
            .theme(
                SyntaxTheme(
                    key = "github" + if (colors.dark) "-dark" else "-light",
                    code = colors.text,
                    keyword = colors.keyword,
                    string = colors.string,
                    literal = colors.constant,
                    comment = colors.comment,
                    metadata = colors.entity,
                    multilineComment = colors.comment,
                    punctuation = colors.text,
                    mark = colors.text,
                ),
            )
            .build()
            .getHighlights()
            .toList()

        val out = ArrayList<CodeHighlight>(library.size)
        val covered = BooleanArray(code.length)
        /** Where the library's keyword tokens start. */
        val keywordStarts = HashSet<Int>()
        for (highlight in library) {
            when (highlight) {
                is ColorHighlight -> {
                    val start = highlight.location.start.coerceIn(0, code.length)
                    val end = highlight.location.end.coerceIn(0, code.length)
                    if (end <= start) continue
                    var rgb = 0xFF000000.toInt() or highlight.rgb
                    when (rgb) {
                        colors.keyword -> {
                            // `true` is a constant, not a keyword; so are the script's own types.
                            val token = code.substring(start, end).trim()
                            keywordStarts += start
                            if (token in LITERAL_WORDS || (script && token in SCRIPT_TYPES)) rgb = colors.constant
                        }
                        colors.constant, colors.string, colors.comment -> Unit
                        // A decorator: a name in Python, the text's own colour in the scripts.
                        colors.entity -> if (script) continue
                        // Brackets and separators carry the text's own colour: nothing to paint.
                        else -> continue
                    }
                    covered.fill(true, start, end)
                    out += ColorHighlight(PhraseLocation(start, end), rgb)
                }
                is BoldHighlight -> out += highlight
            }
        }

        // Names the library has no class for: functions, classes, built-ins.
        for (match in IDENTIFIER.findAll(code)) {
            val start = match.range.first
            val end = match.range.last + 1
            if (covered[start] || covered[end - 1]) continue
            val word = match.value
            val rgb = when {
                // The library's classes miss some constants; the web's do not.
                word in LITERAL_WORDS || (script && word in SCRIPT_TYPES) -> colors.constant
                // `name(` — a call or a definition.
                code.getOrNull(end) == '(' && !covered[end] ->
                    if (word in builtins) colors.constant else colors.entity
                // `fun name`, `class Name`, `new Name`.
                definesName(code, start, keywordStarts) -> colors.entity
                // `x: Int`, `const a: Foo` — a name that starts a capital after a colon is a type.
                word[0].isUpperCase() && followsColon(code, start, covered) -> colors.entity
                else -> 0
            }
            if (rgb != 0) {
                covered.fill(true, start, end)
                out += ColorHighlight(PhraseLocation(start, end), rgb)
            }
        }
        for (match in operators(script).findAll(code)) {
            val start = match.range.first
            val end = match.range.last + 1
            if ((start until end).any { covered[it] }) continue
            out += ColorHighlight(PhraseLocation(start, end), colors.keyword)
        }
        return out
    }

    /** Whether the keyword right before [start] announces a name: `fun name`, `class Name`, `new Name`. */
    private fun definesName(code: String, start: Int, keywordStarts: Set<Int>): Boolean {
        val before = wordBefore(code, start)
        return before >= 0 && keywordStarts.contains(before) &&
            code.substring(before, start).trim() in DEFINITION_KEYWORDS
    }

    /** Where the word right before [start] begins: -1 when there is none. */
    private fun wordBefore(code: String, start: Int): Int {
        var index = start - 1
        while (index >= 0 && code[index].isWhitespace()) index--
        val end = index + 1
        while (index >= 0 && (code[index].isLetterOrDigit() || code[index] == '_')) index--
        return if (index + 1 < end) index + 1 else -1
    }

    private fun followsColon(code: String, start: Int, covered: BooleanArray): Boolean {
        var index = start - 1
        while (index >= 0 && code[index].isWhitespace()) index--
        return index >= 0 && code[index] == ':' && !covered[index]
    }

    /**
     * Shell scripts — and the CLI output card, which the web passes off as
     * one. Follows the web's grammar where it is regular: the word that
     * starts a command is a command name (its built-ins are constants, its
     * control words keywords), what follows is an argument (options and
     * integers are constants), `NAME=` is an assignment, `|`, redirects and
     * heredoc marks are keywords, a `#` that starts a word comments the line
     * out, heredoc text is a string.
     */
    private object Shell {
        private val KEYWORDS = setOf(
            "continue", "return", "break", "if", "then", "else", "elif", "fi", "for", "while", "until", "do", "done",
            "case", "esac", "in", "select", "time", "coproc", "function", "export", "local", "readonly", "nocorrect",
            "foreach", "logout", "repeat", "pushd", "popd", "end",
        )

        /** Keywords that announce a command rather than end one: `then rm …`. */
        private val COMMAND_KEYWORDS = setOf("then", "do", "else", "elif", "if", "while", "until", "time", "coproc")

        /** The grammar's `support.function.builtin.shell`. */
        private val BUILTINS = setOf(
            "unfunction", "autoload", "unsetopt", "bindkey", "builtin", "getopts", "command", "declare", "unalias",
            "history", "unlimit", "typeset", "suspend", "source", "printf", "unhash", "disown", "ulimit", "which",
            "alias", "print", "shift", "times", "umask", "unset", "read", "type", "exec", "eval", "wait", "echo",
            "dirs", "jobs", "kill", "hash", "stat", "exit", "test", "trap", "true", "false", "let", "set", "pwd",
            "cd", "fg", "bg", "fc",
        )

        // A `}` that closes nothing is a syntax error on Android, whose regex engine is ICU's
        // and not the JVM's the unit tests run on: `${…}` needs it written `\}` (2026-12-03).
        private val ASSIGNMENT = Regex("([A-Za-z_][A-Za-z0-9_]*)(=)(.*)", RegexOption.DOT_MATCHES_ALL)
        private val INTEGER = Regex("[0-9]+")
        private val VARIABLE = Regex("""\$\{[^}\n]*\}|\$[A-Za-z_][A-Za-z0-9_]*|\$[0-9@#?*!-]""")

        fun highlight(code: String, c: CodeColors): List<ColorHighlight> {
            val out = mutableListOf<ColorHighlight>()
            fun add(rgb: Int, start: Int, end: Int) {
                if (rgb != 0 && end > start) out += ColorHighlight(PhraseLocation(start, end), rgb)
            }

            fun lineEnd(from: Int): Int = code.indexOf('\n', from).let { if (it < 0) code.length else it }

            val heredocs = ArrayDeque<String>()
            var i = 0
            var command = true
            while (i < code.length) {
                if (heredocs.isNotEmpty() && (i == 0 || code[i - 1] == '\n')) {
                    // The heredoc's text, a line at a time, up to its closing word.
                    val end = lineEnd(i)
                    if (code.substring(i, end).trim() == heredocs.last()) heredocs.removeLast()
                    add(c.string, i, end)
                    i = end
                    continue
                }
                val ch = code[i]
                when {
                    ch == '\n' -> {
                        i++
                        command = true
                    }
                    ch.isWhitespace() -> i++
                    ch == '#' -> {
                        val end = lineEnd(i)
                        add(c.comment, i, end)
                        i = end
                    }
                    ch == '"' || ch == '\'' || ch == '`' -> {
                        // A quote closes on its own line; one that does not is an apostrophe in prose.
                        val end = lineEnd(i)
                        val close = code.indexOf(ch, i + 1).let { if (it < 0 || it > end) -1 else it }
                        if (close < 0) {
                            i++
                        } else {
                            add(c.string, i, close + 1)
                            // `$HOME` inside keeps the variable's own colour.
                            for (match in VARIABLE.findAll(code, i + 1)) {
                                if (match.range.last >= close) break
                                add(c.text, match.range.first, match.range.last + 1)
                            }
                            i = close + 1
                        }
                    }
                    code.startsWith("<<", i) -> {
                        add(c.keyword, i, i + 2)
                        i += 2
                        if (code.getOrNull(i) == '-') i++
                        val start = i
                        while (i < code.length && !code[i].isWhitespace() && code[i] != ';' && code[i] != ')') i++
                        heredocs += code.substring(start, i).trim('"', '\'')
                        add(c.string, start, i)
                        command = false
                    }
                    ch == ';' || ch == '|' || ch == '&' -> {
                        // `|`, `||` are operators; `;`, `;;`, `&&`, `&` just end the command.
                        val two = code.startsWith(";;", i) || (ch != ';' && code.getOrNull(i + 1) == ch)
                        if (ch == '|') add(c.keyword, i, i + if (two) 2 else 1)
                        i += if (two) 2 else 1
                        command = true
                    }
                    ch == '<' || ch == '>' -> {
                        // A redirect: `>`, `>>`, `<>`.
                        var end = i
                        while (end < code.length && code[end] in "<>") end++
                        add(c.keyword, i, end)
                        i = end
                        command = false
                    }
                    ch == '[' || ch == ']' -> i++
                    ch == '(' -> {
                        // `(42%)` in output is just brackets; a sub-shell starts a command.
                        val end = lineEnd(i)
                        val close = code.indexOf(')', i + 1).let { if (it < 0 || it > end) -1 else it }
                        val inner = if (close < 0) null else code.substring(i + 1, close)
                        if (inner != null && inner.none { it.isWhitespace() || it in ";|&" }) {
                            add(c.text, i, close + 1)
                            i = close + 1
                            command = false
                        } else {
                            i++
                            command = true
                        }
                    }
                    ch == '{' -> {
                        i++
                        command = true
                    }
                    ch == ')' || ch == '}' -> {
                        i++
                        command = false
                    }
                    else -> {
                        val start = i
                        while (i < code.length && !code[i].isWhitespace() && code[i] !in ";|&<>()\n") i++
                        val word = code.substring(start, i)
                        val assignment = if (word.startsWith("-")) null else ASSIGNMENT.matchEntire(word)
                        if (assignment != null) {
                            // `NAME=value`: the name keeps the text colour, the sign is a keyword.
                            val value = start + assignment.groupValues[1].length + 1
                            add(c.keyword, value - 1, value)
                            val rest = code.substring(value, i)
                            if (rest.startsWith("\"") || rest.startsWith("'")) {
                                i = value // the quoted value is read by the quote rule next
                            } else {
                                add(c.string, value, i)
                            }
                        } else if (command) {
                            val rgb = when {
                                word in KEYWORDS -> c.keyword
                                word in BUILTINS -> c.constant
                                else -> c.entity
                            }
                            add(rgb, start, i)
                            command = word in COMMAND_KEYWORDS
                        } else {
                            val rgb = when {
                                // `2>` is a redirect, not a number.
                                INTEGER.matches(word) && (code.getOrNull(i) == '>' || code.getOrNull(i) == '<') -> c.keyword
                                // A variable keeps the text colour.
                                word.startsWith("$") -> 0
                                word.startsWith("-") || INTEGER.matches(word) || word == "true" || word == "false" -> c.constant
                                else -> c.string
                            }
                            add(rgb, start, i)
                        }
                    }
                }
            }
            return out
        }
    }

    /** JSON, as the web's theme draws it: keys, numbers and the three constants in the constant colour, strings as strings. */
    private object Json {
        private val TOKEN = Regex("\"(?:[^\"\\\\]|\\\\.)*\"|-?[0-9]+(?:\\.[0-9]+)?(?:[eE][+-]?[0-9]+)?|\\b(?:true|false|null)\\b")

        fun highlight(code: String, c: CodeColors): List<ColorHighlight> {
            val out = mutableListOf<ColorHighlight>()
            for (match in TOKEN.findAll(code)) {
                val start = match.range.first
                val end = match.range.last + 1
                val rgb = when {
                    code[start] == '"' && !precedesKey(code, end) -> c.string
                    else -> c.constant
                }
                out += ColorHighlight(PhraseLocation(start, end), rgb)
            }
            return out
        }

        private fun precedesKey(code: String, from: Int): Boolean {
            var index = from
            while (index < code.length && code[index].isWhitespace()) index++
            return index < code.length && code[index] == ':'
        }
    }

    // ---------------------------------------------------------------------
    // The config and markup families (P6w D): limited rules, a line at a time.
    //
    // Nothing below tries to be shiki. Each scanner reads one line, colours the
    // few things its family has a shape for — a comment, a key or a tag or a
    // property, a quoted string, a number or a literal, the handful of words
    // that are keywords there — and leaves everything else in the text's own
    // colour. Every entry point is total: an odd line yields fewer spans, never
    // an exception (the caller has a `try` around it either way).
    // ---------------------------------------------------------------------

    /** Where the line that starts at [from] ends: at its newline, or at the end of the code. */
    private fun stopOfLine(code: String, from: Int): Int =
        code.indexOf('\n', from).let { if (it < 0) code.length else it }

    /**
     * Whether a `//` at [from] opens a line comment rather than sitting inside
     * a value (`url(http://…)`): it has to start the line, or follow the
     * punctuation that ends a declaration.
     */
    private fun startsLineComment(code: String, from: Int): Boolean {
        var index = from - 1
        while (index >= 0 && (code[index] == ' ' || code[index] == '\t')) index--
        return index < 0 || code[index] == '\n' || code[index] in "{};"
    }

    /** Where the text of a line begins, past its indentation. */
    private fun skipBlanks(code: String, from: Int, to: Int): Int {
        var index = from
        while (index < to && (code[index] == ' ' || code[index] == '\t')) index++
        return index
    }

    /** The end of the run of name characters (`letters, digits, `_`, `.`, `-`, `$`) that starts at [from]. */
    private fun nameEnd(code: String, from: Int, to: Int): Int {
        var index = from
        while (index < to && (code[index].isLetterOrDigit() || code[index] in "_.$-")) index++
        return index
    }

    /**
     * The end (exclusive) of the quoted run that starts at [from] with [quote],
     * or -1 when it never closes before [to] (a quote in prose is then just a
     * character, as the shell scanner says too).
     */
    private fun closeOfQuote(code: String, from: Int, to: Int, quote: Char): Int {
        var index = from + 1
        while (index < to) {
            when {
                code[index] == '\\' -> index += 2
                code[index] == quote -> return index + 1
                else -> index++
            }
        }
        return -1
    }

    /**
     * Where a trailing comment starts on the line `[from, to)`, or [to] when
     * there is none: one of [marks] that begins a word (a `#` inside `a#b` or
     * inside a quoted string is not a comment).
     */
    private fun commentFrom(code: String, from: Int, to: Int, marks: String): Int {
        var index = from
        var quote: Char? = null
        while (index < to) {
            val ch = code[index]
            val open = quote
            when {
                open != null && ch == '\\' -> index += 2
                open != null -> {
                    if (ch == open) quote = null
                    index++
                }
                ch == '"' || ch == '\'' -> {
                    quote = ch
                    index++
                }
                ch in marks && (index == 0 || code[index - 1].isWhitespace() || code[index - 1] in "[{;,") -> return index
                else -> index++
            }
        }
        return to
    }

    /**
     * YAML, TOML and INI, which are one shape in three spellings: an optional
     * section header, `key: value` or `key = value`, quoted strings, numbers and
     * literals, and a comment to the end of the line. [Kind] carries the
     * differences — YAML's `---` document marks and its `key:`, INI's `;`
     * comments and `[section]`, TOML's `[[array]]` and bare `true`/`false`.
     */
    private object Config {
        enum class Kind { YAML, TOML, INI }

        private val COMMENT_MARKS = mapOf(
            Kind.YAML to "#",
            Kind.TOML to "#",
            Kind.INI to "#;",
        )

        private val LITERALS = mapOf(
            Kind.YAML to setOf("true", "false", "null", "yes", "no", "on", "off", "True", "False", "Null"),
            Kind.TOML to setOf("true", "false"),
            Kind.INI to setOf("true", "false", "yes", "no", "on", "off"),
        )

        /** `42`, `-1`, `1_000`, `3.5`, `1e9` — a scalar the page draws as a constant. */
        private val NUMBER = Regex("-?[0-9][0-9_]*(\\.[0-9_]+)?([eE][+-]?[0-9]+)?")

        fun highlight(code: String, c: CodeColors, kind: Kind): List<ColorHighlight> {
            val out = mutableListOf<ColorHighlight>()
            fun add(rgb: Int, start: Int, end: Int) {
                if (rgb != 0 && end > start) out += ColorHighlight(PhraseLocation(start, end), rgb)
            }
            val commentMarks = COMMENT_MARKS.getValue(kind)
            val literals = LITERALS.getValue(kind)

            var lineStart = 0
            while (lineStart <= code.length) {
                val lineStop = stopOfLine(code, lineStart)
                var cursor = skipBlanks(code, lineStart, lineStop)
                // A line that is nothing but a comment.
                if (cursor < lineStop && code[cursor] in commentMarks) {
                    add(c.comment, cursor, lineStop)
                    lineStart = lineStop + 1
                    continue
                }
                // YAML's `---` / `...` document marks.
                if (kind == Kind.YAML && (code.startsWith("---", cursor) || code.startsWith("...", cursor))) {
                    add(c.keyword, cursor, minOf(cursor + 3, lineStop))
                    cursor += 3
                }
                // A section header: `[server]`, `[[entry]]`.
                if (kind != Kind.YAML && cursor < lineStop && code[cursor] == '[') {
                    val close = code.indexOf(']', cursor)
                    val stop = if (close in cursor until lineStop) close + 1 else lineStop
                    add(c.entity, cursor, stop)
                    cursor = stop
                }
                // The key of the line: everything before the `:` (YAML) or `=` (TOML/INI).
                var index = cursor
                while (index < lineStop && code[index] != ':' && code[index] != '=' && code[index] !in commentMarks) index++
                if (index > cursor) {
                    var nameStop = index
                    while (nameStop > cursor && code[nameStop - 1].isWhitespace()) nameStop--
                    add(c.entity, cursor, nameStop)
                    cursor = index
                    if (cursor < lineStop) cursor++ // the `:` or `=`, in the text's own colour
                }
                // The value: quotes, numbers, literals — then a trailing comment.
                val comment = commentFrom(code, cursor, lineStop, commentMarks)
                var value = cursor
                while (value < comment) {
                    val ch = code[value]
                    when {
                        ch == '"' || ch == '\'' -> {
                            val close = closeOfQuote(code, value, comment, ch)
                            if (close < 0) {
                                value++
                            } else {
                                add(c.string, value, close)
                                value = close
                            }
                        }
                        ch.isDigit() || (ch == '-' && code.getOrNull(value + 1)?.isDigit() == true) -> {
                            val match = NUMBER.matchAt(code, value)
                            val stop = match?.range?.last?.plus(1) ?: value
                            if (stop > value) {
                                add(c.constant, value, stop)
                                value = stop
                            } else {
                                value++
                            }
                        }
                        ch.isLetter() -> {
                            val stop = nameEnd(code, value, comment)
                            if (code.substring(value, stop) in literals) add(c.constant, value, stop)
                            value = if (stop > value) stop else value + 1
                        }
                        else -> value++
                    }
                }
                if (comment < lineStop) add(c.comment, comment, lineStop)
                lineStart = lineStop + 1
            }
            return out
        }
    }

    /** SQL: the query words, quoted strings, numbers, `--` and `/* */` comments, and `name(` as a call. */
    private object Sql {
        private val KEYWORDS = setOf(
            "select", "from", "where", "and", "or", "not", "null", "is", "in", "as", "on", "join", "inner",
            "left", "right", "full", "outer", "cross", "group", "by", "order", "having", "limit", "offset",
            "insert", "into", "values", "update", "set", "delete", "create", "table", "index", "view", "alter",
            "drop", "add", "column", "primary", "key", "foreign", "references", "unique", "default", "distinct",
            "union", "all", "case", "when", "then", "else", "end", "asc", "desc", "exists", "between", "like",
            "with", "returning", "begin", "commit", "rollback", "transaction", "if", "int", "integer", "text",
            "varchar", "boolean", "timestamp", "bigint", "real", "numeric", "json", "jsonb", "true", "false",
        )

        fun highlight(code: String, c: CodeColors): List<ColorHighlight> {
            val out = mutableListOf<ColorHighlight>()
            fun add(rgb: Int, start: Int, end: Int) {
                if (rgb != 0 && end > start) out += ColorHighlight(PhraseLocation(start, end), rgb)
            }
            var index = 0
            while (index < code.length) {
                val ch = code[index]
                when {
                    code.startsWith("--", index) -> {
                        val stop = stopOfLine(code, index)
                        add(c.comment, index, stop)
                        index = stop
                    }
                    code.startsWith("/*", index) -> {
                        val close = code.indexOf("*/", index + 2)
                        val stop = if (close < 0) code.length else close + 2
                        add(c.comment, index, stop)
                        index = stop
                    }
                    ch == '\'' -> {
                        // `'text'`, where `''` is the escape.
                        var stop = index + 1
                        while (stop < code.length) {
                            if (code[stop] == '\'') {
                                if (code.getOrNull(stop + 1) == '\'') stop += 2 else break
                            } else {
                                stop++
                            }
                        }
                        val end = minOf(stop + 1, code.length)
                        add(c.string, index, end)
                        index = end
                    }
                    ch == '"' -> {
                        val close = closeOfQuote(code, index, code.length, '"')
                        val end = if (close < 0) index + 1 else close
                        add(c.string, index, end)
                        index = end
                    }
                    ch.isDigit() -> {
                        var stop = index
                        while (stop < code.length && (code[stop].isDigit() || code[stop] == '.')) stop++
                        add(c.constant, index, stop)
                        index = stop
                    }
                    ch.isLetter() || ch == '_' -> {
                        var stop = index
                        while (stop < code.length && (code[stop].isLetterOrDigit() || code[stop] == '_')) stop++
                        val word = code.substring(index, stop).lowercase()
                        when {
                            word in KEYWORDS -> add(c.keyword, index, stop)
                            code.getOrNull(stop) == '(' -> add(c.entity, index, stop)
                        }
                        index = stop
                    }
                    else -> index++
                }
            }
            return out
        }
    }

    /** HTML: comments, the doctype, tag names, attribute names and their quoted values. */
    private object Markup {
        fun highlight(code: String, c: CodeColors): List<ColorHighlight> {
            val out = mutableListOf<ColorHighlight>()
            fun add(rgb: Int, start: Int, end: Int) {
                if (rgb != 0 && end > start) out += ColorHighlight(PhraseLocation(start, end), rgb)
            }
            var index = 0
            while (index < code.length) {
                when {
                    code.startsWith("<!--", index) -> {
                        val close = code.indexOf("-->", index + 4)
                        val stop = if (close < 0) code.length else close + 3
                        add(c.comment, index, stop)
                        index = stop
                    }
                    code.startsWith("<!", index) || code.startsWith("<?", index) -> {
                        // `<!DOCTYPE html>` and the XML declaration: the name reads as a keyword.
                        val close = code.indexOf('>', index)
                        val stop = if (close < 0) code.length else close + 1
                        val nameStart = skipBlanks(code, index + 2, stop)
                        val nameStop = nameEnd(code, nameStart, stop)
                        if (nameStop > nameStart) add(c.keyword, nameStart, nameStop)
                        index = stop
                    }
                    code[index] == '<' -> index = tag(code, index, c, out)
                    else -> index++
                }
            }
            return out
        }

        /** One tag from its `<`: the name, then each attribute and its value. Returns where the tag ends. */
        private fun tag(code: String, from: Int, c: CodeColors, out: MutableList<ColorHighlight>): Int {
            fun add(rgb: Int, start: Int, end: Int) {
                if (rgb != 0 && end > start) out += ColorHighlight(PhraseLocation(start, end), rgb)
            }
            var cursor = from + 1
            if (code.getOrNull(cursor) == '/') cursor++
            val nameStart = skipBlanks(code, cursor, code.length)
            val nameStop = nameEnd(code, nameStart, code.length)
            if (nameStop == nameStart) return from + 1
            add(c.entity, nameStart, nameStop)
            var tagStop = nameStop
            while (tagStop < code.length && code[tagStop] != '>') tagStop++
            var attribute = nameStop
            while (attribute < tagStop) {
                val ch = code[attribute]
                when {
                    ch.isWhitespace() || ch == '/' -> attribute++
                    ch == '"' || ch == '\'' -> {
                        // A value with no `=`, which HTML allows.
                        val close = closeOfQuote(code, attribute, tagStop, ch)
                        val stop = if (close < 0) tagStop else close
                        add(c.string, attribute, stop)
                        attribute = stop
                    }
                    ch == '=' -> {
                        val valueStart = skipBlanks(code, attribute + 1, tagStop)
                        val quote = code.getOrNull(valueStart)
                        if (quote == '"' || quote == '\'') {
                            val close = closeOfQuote(code, valueStart, tagStop, quote)
                            val stop = if (close < 0) tagStop else close
                            add(c.string, valueStart, stop)
                            attribute = stop
                        } else {
                            val stop = nameEnd(code, valueStart, tagStop)
                            if (stop > valueStart) add(c.constant, valueStart, stop)
                            attribute = if (stop > valueStart) stop else valueStart + 1
                        }
                    }
                    else -> {
                        val stop = nameEnd(code, attribute, tagStop)
                        if (stop > attribute) {
                            add(c.constant, attribute, stop)
                            attribute = stop
                        } else {
                            attribute++
                        }
                    }
                }
            }
            return if (tagStop < code.length) tagStop + 1 else code.length
        }
    }

    /**
     * CSS: comments, selectors, at-rules, property names, colours and lengths, `!important`.
     *
     * SCSS is the same shape with four more rules (P6x) — `$variable`, the
     * `#{…}` interpolation, `&` for the parent selector and `//` line comments
     * — plus the preprocessor's own at-rules (`@mixin`, `@include`, `@if`…),
     * which are keywords there and nothing at all in plain CSS. Nothing else
     * differs, so it is one scanner with a flag rather than two that could
     * drift apart.
     */
    private object Css {
        private val AT_RULES = setOf(
            "media", "import", "supports", "layer", "font-face", "keyframes", "charset", "namespace", "page",
        )

        /** SCSS's preprocessor directives: keywords only in the scss dialect. */
        private val SCSS_AT_RULES = setOf(
            "mixin", "include", "extend", "function", "return", "if", "else", "each", "for", "while", "use",
            "forward", "at-root", "debug", "warn", "error", "content", "apply",
        )

        fun highlight(code: String, c: CodeColors, scss: Boolean = false): List<ColorHighlight> {
            val out = mutableListOf<ColorHighlight>()
            fun add(rgb: Int, start: Int, end: Int) {
                if (rgb != 0 && end > start) out += ColorHighlight(PhraseLocation(start, end), rgb)
            }
            var index = 0
            // Inside a declaration block (`{` … `}`), a name before `:` is a property; outside, a selector.
            var inBlock = false
            while (index < code.length) {
                val ch = code[index]
                when {
                    code.startsWith("/*", index) -> {
                        val close = code.indexOf("*/", index + 2)
                        val stop = if (close < 0) code.length else close + 2
                        add(c.comment, index, stop)
                        index = stop
                    }
                    // `//` is a line comment in SCSS — but `url(http://…)` is not one: it only
                    // counts at the head of a line or right after the punctuation that closes a
                    // declaration.
                    scss && code.startsWith("//", index) && startsLineComment(code, index) -> {
                        val stop = stopOfLine(code, index)
                        add(c.comment, index, stop)
                        index = stop
                    }
                    // `#{…}`: an interpolation, a name the dialect substitutes into the rule.
                    scss && code.startsWith("#{", index) -> {
                        val close = code.indexOf('}', index + 2)
                        val stop = if (close < 0) stopOfLine(code, index) else close + 1
                        add(c.entity, index, stop)
                        index = stop
                    }
                    ch == '{' -> {
                        inBlock = true
                        index++
                    }
                    ch == '}' -> {
                        inBlock = false
                        index++
                    }
                    // `$gutter`, `$theme-colors`: a variable, drawn as a constant.
                    scss && ch == '$' -> {
                        val stop = nameEnd(code, index + 1, code.length)
                        if (stop > index + 1) {
                            add(c.constant, index, stop)
                            index = stop
                        } else {
                            index++
                        }
                    }
                    // `&:hover`: the parent selector, which reads as a keyword here.
                    scss && ch == '&' -> {
                        add(c.keyword, index, index + 1)
                        index++
                    }
                    ch == '@' -> {
                        val stop = nameEnd(code, index + 1, code.length)
                        val word = code.substring(index + 1, stop).lowercase()
                        val known = word in AT_RULES || (scss && word in SCSS_AT_RULES)
                        add(if (known) c.keyword else c.entity, index, stop)
                        index = if (stop > index + 1) stop else index + 1
                    }
                    ch == '"' || ch == '\'' -> {
                        val close = closeOfQuote(code, index, code.length, ch)
                        val stop = if (close < 0) index + 1 else close
                        add(c.string, index, stop)
                        index = stop
                    }
                    ch == '#' -> {
                        // A hex colour — and an id selector, which reads the same way.
                        var stop = index + 1
                        while (stop < code.length && (code[stop].isLetterOrDigit() || code[stop] == '_' || code[stop] == '-')) stop++
                        if (stop > index + 1) {
                            add(c.constant, index, stop)
                            index = stop
                        } else {
                            index++
                        }
                    }
                    ch.isDigit() -> {
                        // A length: the figure, then its unit (`12px`, `1.5rem`).
                        var stop = index
                        while (stop < code.length && (code[stop].isDigit() || code[stop] == '.')) stop++
                        while (stop < code.length && code[stop].isLetter()) stop++
                        add(c.constant, index, stop)
                        index = stop
                    }
                    ch.isLetter() || ch == '-' || ch == '_' -> {
                        var stop = index
                        while (stop < code.length && (code[stop].isLetterOrDigit() || code[stop] == '-' || code[stop] == '_')) stop++
                        val after = skipBlanks(code, stop, code.length)
                        val isProperty = inBlock && code.getOrNull(after) == ':'
                        when {
                            isProperty -> add(c.constant, index, stop)
                            !inBlock -> add(c.entity, index, stop)
                        }
                        index = if (stop > index) stop else index + 1
                    }
                    ch == '!' -> {
                        val stop = nameEnd(code, index + 1, code.length)
                        if (code.substring(index + 1, stop).lowercase() == "important") {
                            add(c.keyword, index, stop)
                            index = stop
                        } else {
                            index++
                        }
                    }
                    else -> index++
                }
            }
            return out
        }
    }

    /** A unified diff, a line at a time: the hunks, the added and removed lines, and the file heads. */
    private object Diff {
        private val META = setOf(
            "diff", "index", "new", "deleted", "similarity", "dissimilarity", "rename", "copy", "old", "mode",
        )

        fun highlight(code: String, c: CodeColors): List<ColorHighlight> {
            val out = mutableListOf<ColorHighlight>()
            fun add(rgb: Int, start: Int, end: Int) {
                if (rgb != 0 && end > start) out += ColorHighlight(PhraseLocation(start, end), rgb)
            }
            var lineStart = 0
            while (lineStart <= code.length) {
                val lineStop = stopOfLine(code, lineStart)
                val first = code.getOrNull(lineStart)
                when {
                    first == null -> Unit
                    // `+++ b/file` and `--- a/file`: the heads of the change, not an addition and a removal.
                    code.startsWith("+++", lineStart) || code.startsWith("---", lineStart) ->
                        add(c.entity, lineStart, lineStop)
                    code.startsWith("@@", lineStart) -> add(c.keyword, lineStart, lineStop)
                    first == '+' -> add(c.string, lineStart, lineStop)
                    first == '-' -> add(c.keyword, lineStart, lineStop)
                    // `\ No newline at end of file`, `Binary files … differ`, `*` from `diff -u`'s context.
                    first == '\\' || first == '*' || code.startsWith("Binary ", lineStart) ->
                        add(c.comment, lineStart, lineStop)
                    else -> {
                        val head = nameEnd(code, lineStart, lineStop)
                        if (code.substring(lineStart, head).lowercase() in META) add(c.comment, lineStart, lineStop)
                    }
                }
                lineStart = lineStop + 1
            }
            return out
        }
    }

    /** Dockerfile: the instruction of a line, `--flags`, quoted arguments and numbers, `#` comments. */
    private object Dockerfile {
        private val INSTRUCTIONS = setOf(
            "from", "run", "cmd", "label", "maintainer", "expose", "env", "add", "copy", "entrypoint",
            "volume", "user", "workdir", "arg", "onbuild", "stopsignal", "healthcheck", "shell",
        )

        fun highlight(code: String, c: CodeColors): List<ColorHighlight> {
            val out = mutableListOf<ColorHighlight>()
            fun add(rgb: Int, start: Int, end: Int) {
                if (rgb != 0 && end > start) out += ColorHighlight(PhraseLocation(start, end), rgb)
            }
            var lineStart = 0
            while (lineStart <= code.length) {
                val lineStop = stopOfLine(code, lineStart)
                var cursor = skipBlanks(code, lineStart, lineStop)
                if (cursor < lineStop && code[cursor] == '#') {
                    add(c.comment, cursor, lineStop)
                    lineStart = lineStop + 1
                    continue
                }
                // The instruction, which is the line's first word and is not case-sensitive.
                val instructionEnd = nameEnd(code, cursor, lineStop)
                if (instructionEnd > cursor) {
                    if (code.substring(cursor, instructionEnd).lowercase() in INSTRUCTIONS) {
                        add(c.keyword, cursor, instructionEnd)
                    }
                    cursor = instructionEnd
                }
                val comment = commentFrom(code, cursor, lineStop, "#")
                while (cursor < comment) {
                    val ch = code[cursor]
                    when {
                        ch == '"' || ch == '\'' -> {
                            val close = closeOfQuote(code, cursor, comment, ch)
                            val stop = if (close < 0) cursor + 1 else close
                            add(c.string, cursor, stop)
                            cursor = stop
                        }
                        // `--platform=linux/amd64`, `-y`: an option, drawn as a constant.
                        ch == '-' && (code.getOrNull(cursor + 1)?.isLetter() == true || code.getOrNull(cursor + 1) == '-') -> {
                            val stop = nameEnd(code, cursor + 1, comment)
                            add(c.constant, cursor, stop)
                            cursor = if (stop > cursor) stop else cursor + 1
                        }
                        ch.isDigit() -> {
                            var stop = cursor
                            while (stop < comment && (code[stop].isDigit() || code[stop] == '.')) stop++
                            add(c.constant, cursor, stop)
                            cursor = stop
                        }
                        else -> cursor++
                    }
                }
                if (comment < lineStop) add(c.comment, comment, lineStop)
                lineStart = lineStop + 1
            }
            return out
        }
    }

    /** Makefile: comments, the target of a rule, its variables, and the assignment signs. */
    private object Makefile {
        fun highlight(code: String, c: CodeColors): List<ColorHighlight> {
            val out = mutableListOf<ColorHighlight>()
            fun add(rgb: Int, start: Int, end: Int) {
                if (rgb != 0 && end > start) out += ColorHighlight(PhraseLocation(start, end), rgb)
            }
            var lineStart = 0
            while (lineStart <= code.length) {
                val lineStop = stopOfLine(code, lineStart)
                // A recipe line (a tab first) is shell: it keeps the text's own colour here.
                if (code.getOrNull(lineStart) == '\t') {
                    lineStart = lineStop + 1
                    continue
                }
                val cursorFrom = skipBlanks(code, lineStart, lineStop)
                if (cursorFrom < lineStop && code[cursorFrom] == '#') {
                    add(c.comment, cursorFrom, lineStop)
                    lineStart = lineStop + 1
                    continue
                }
                // `target: prerequisites` — everything before the colon names what the rule makes.
                val colon = code.indexOf(':', cursorFrom).let { if (it < 0 || it >= lineStop) -1 else it }
                val assignment = colon > 0 && code.getOrNull(colon + 1) == '='
                if (colon > cursorFrom && !assignment) add(c.entity, cursorFrom, colon)
                val comment = commentFrom(code, cursorFrom, lineStop, "#")
                var cursor = cursorFrom
                while (cursor < comment) {
                    val ch = code[cursor]
                    val next = code.getOrNull(cursor + 1)
                    when {
                        // `$(VAR)`, `${VAR}`, and the automatic `$@`, `$<`, `$^`.
                        ch == '$' && (next == '(' || next == '{') -> {
                            val closeCh = if (next == '(') ')' else '}'
                            val close = code.indexOf(closeCh, cursor + 2)
                            val stop = if (close < 0 || close >= comment) comment else close + 1
                            add(c.constant, cursor, stop)
                            cursor = stop
                        }
                        ch == '$' && next != null && next in "@<^+*?%" -> {
                            add(c.constant, cursor, cursor + 2)
                            cursor += 2
                        }
                        // `:=`, `?=`, `+=`, `::=`, and a plain `=`.
                        (ch == ':' || ch == '?' || ch == '+') && next == '=' -> {
                            add(c.keyword, cursor, cursor + 2)
                            cursor += 2
                        }
                        ch == '=' -> {
                            add(c.keyword, cursor, cursor + 1)
                            cursor++
                        }
                        ch == '"' || ch == '\'' -> {
                            val close = closeOfQuote(code, cursor, comment, ch)
                            val stop = if (close < 0) cursor + 1 else close
                            add(c.string, cursor, stop)
                            cursor = stop
                        }
                        else -> cursor++
                    }
                }
                if (comment < lineStop) add(c.comment, comment, lineStop)
                lineStart = lineStop + 1
            }
            return out
        }
    }

    // ---------------------------------------------------------------------
    // P6x E: the five languages a fence names most often and the app had no
    // scanner for — the alias table already resolved `ps1`, `md` and `gql`
    // onto names nothing coloured, so those blocks read as one grey mass even
    // though the reader had said what they were.
    //
    // Same contract as the block above: limited rules, a line at a time, no
    // grammar claimed, and — deliberately — no regular expression anywhere
    // (Android's engine is ICU's and rejects patterns the JVM accepts; see the
    // object's note). Every entry point is total.
    // ---------------------------------------------------------------------

    /**
     * PowerShell: the command a statement starts with, its parameters
     * (`-Recurse`, and the operator words that spell comparison with a dash),
     * `$variables`, quoted strings, numbers and literals, `#` and `<# … #>`
     * comments.
     *
     * A cmdlet is `Verb-Noun` in one word, so the word run keeps a hyphen that
     * is followed by a letter — that is what tells `Get-ChildItem` from
     * `Get-Item -Path`.
     */
    private object PowerShell {
        private val KEYWORDS = setOf(
            "begin", "break", "catch", "class", "continue", "data", "do", "dynamicparam", "else", "elseif",
            "end", "enum", "exit", "filter", "finally", "for", "foreach", "from", "function", "hidden", "if",
            "in", "param", "process", "return", "static", "switch", "throw", "trap", "try", "until", "using",
            "var", "while", "workflow",
        )

        /** The words PowerShell spells with a leading dash: operators, not arguments. */
        private val OPERATOR_WORDS = setOf(
            "and", "or", "not", "xor", "band", "bor", "bxor", "bnot", "shl", "shr", "eq", "ne", "gt", "ge",
            "lt", "le", "ceq", "cne", "like", "notlike", "match", "notmatch", "contains", "notcontains", "in",
            "notin", "replace", "split", "join", "is", "isnot", "as", "f",
        )

        private val LITERALS = setOf("true", "false", "null")

        /** The end of a word: name characters, and a hyphen that is followed by one (`Get-ChildItem`). */
        private fun wordEnd(code: String, from: Int, to: Int): Int {
            var index = from
            while (index < to) {
                val ch = code[index]
                when {
                    ch.isLetterOrDigit() || ch == '_' -> index++
                    ch == '-' && code.getOrNull(index + 1)?.isLetterOrDigit() == true -> index++
                    else -> return index
                }
            }
            return index
        }

        fun highlight(code: String, c: CodeColors): List<ColorHighlight> {
            val out = mutableListOf<ColorHighlight>()
            fun add(rgb: Int, start: Int, end: Int) {
                if (rgb != 0 && end > start) out += ColorHighlight(PhraseLocation(start, end), rgb)
            }
            var index = 0
            // Statements delimit the command: the first word after one is the cmdlet.
            var command = true
            while (index < code.length) {
                val ch = code[index]
                when {
                    code.startsWith("<#", index) -> {
                        val close = code.indexOf("#>", index + 2)
                        val stop = if (close < 0) code.length else close + 2
                        add(c.comment, index, stop)
                        index = stop
                    }
                    ch == '#' -> {
                        val stop = stopOfLine(code, index)
                        add(c.comment, index, stop)
                        index = stop
                    }
                    ch == '\n' -> {
                        index++
                        command = true
                    }
                    ch.isWhitespace() -> index++
                    // `|`, `;` and the redirects end a statement; the next word starts a command.
                    ch == '|' || ch == ';' || ch == '&' -> {
                        add(c.keyword, index, index + 1)
                        index++
                        command = true
                    }
                    ch == '>' || ch == '<' -> {
                        var stop = index
                        while (stop < code.length && code[stop] in "<>") stop++
                        add(c.keyword, index, stop)
                        index = stop
                        command = false
                    }
                    ch == '"' || ch == '\'' -> {
                        // A quote closes on its own line; one that does not is prose.
                        val stop = stopOfLine(code, index)
                        val close = closeOfQuote(code, index, stop, ch)
                        val end = if (close < 0) index + 1 else close
                        add(c.string, index, end)
                        index = end
                    }
                    // `$env:PATH`, `${name}`, `$1`, `$_`, `$?`: a variable, drawn as a constant.
                    ch == '$' -> {
                        val next = code.getOrNull(index + 1)
                        when {
                            next == '{' -> {
                                val close = code.indexOf('}', index + 2)
                                val stop = if (close < 0) index + 2 else close + 1
                                add(c.constant, index, stop)
                                index = stop
                            }
                            next != null && (next.isLetterOrDigit() || next in "_?:@") -> {
                                var stop = index + 1
                                while (stop < code.length && (code[stop].isLetterOrDigit() || code[stop] in "_:@")) stop++
                                add(c.constant, index, stop)
                                index = stop
                            }
                            else -> index++
                        }
                        command = false
                    }
                    ch.isDigit() -> {
                        var stop = index
                        while (stop < code.length && (code[stop].isDigit() || code[stop] == '.')) stop++
                        add(c.constant, index, stop)
                        index = stop
                        command = false
                    }
                    // `-Path`, `-eq`, `--%`: an argument name unless it is an operator.
                    ch == '-' && (code.getOrNull(index + 1)?.isLetter() == true) -> {
                        val stop = wordEnd(code, index + 1, code.length)
                        val word = code.substring(index + 1, stop).lowercase()
                        add(if (word in OPERATOR_WORDS) c.keyword else c.constant, index, stop)
                        index = if (stop > index + 1) stop else index + 1
                        command = false
                    }
                    // `[string]`, `[int]`, `[System.IO.Path]`: a type, drawn as a constant.
                    ch == '[' -> {
                        val close = code.indexOf(']', index)
                        val stop = if (close < 0 || close > stopOfLine(code, index)) index + 1 else close + 1
                        if (stop > index + 1) add(c.constant, index, stop)
                        index = stop
                        command = false
                    }
                    ch.isLetter() || ch == '_' -> {
                        val stop = wordEnd(code, index, code.length)
                        val word = code.substring(index, stop)
                        when {
                            word.lowercase() in KEYWORDS -> add(c.keyword, index, stop)
                            word.lowercase() in LITERALS -> add(c.constant, index, stop)
                            // A cmdlet or a function call at the head of a statement.
                            command -> add(c.entity, index, stop)
                            // `Write-Host` after a pipe or an argument is still a command name.
                            word.contains('-') && word[0].isUpperCase() -> add(c.entity, index, stop)
                        }
                        index = stop
                        command = false
                    }
                    else -> index++
                }
            }
            return out
        }
    }

    /**
     * Markdown: the blocks a reader scans for — headings, quotes, list markers,
     * rules, fenced blocks, and inline code, bold and links.
     *
     * A fence's body is not markdown: everything between ``` and ``` is left
     * exactly as it is (the web highlights it as the fence's own language, which
     * a nested scanner here would have to guess at), and only the fence marks
     * themselves are drawn.
     */
    private object Markdown {
        fun highlight(code: String, c: CodeColors): List<CodeHighlight> {
            val out = mutableListOf<CodeHighlight>()
            fun add(rgb: Int, start: Int, end: Int) {
                if (rgb != 0 && end > start) out += ColorHighlight(PhraseLocation(start, end), rgb)
            }
            var fence: String? = null
            var lineStart = 0
            while (lineStart <= code.length) {
                val lineStop = stopOfLine(code, lineStart)
                val cursor = skipBlanks(code, lineStart, lineStop)
                // A fence: ``` or ~~~ opens, and the same marks close. Inside one,
                // nothing else on the line is markdown.
                val marks = fenceOf(code, cursor, lineStop)
                when {
                    marks != null && fence == null -> {
                        add(c.comment, cursor, lineStop)
                        fence = marks
                    }
                    marks != null && marks == fence -> {
                        add(c.comment, cursor, lineStop)
                        fence = null
                    }
                    fence != null -> Unit
                    else -> inline(code, lineStart, lineStop, c, out)
                }
                lineStart = lineStop + 1
            }
            return out
        }

        /** The fence marks that start at [from] (` ``` `, `~~~`), or null when there are none. */
        private fun fenceOf(code: String, from: Int, to: Int): String? {
            val ch = code.getOrNull(from) ?: return null
            if (ch != '`' && ch != '~') return null
            var stop = from
            while (stop < to && code[stop] == ch) stop++
            return if (stop - from >= 3) code.substring(from, stop) else null
        }

        /** One line of markdown: its block marker, then its inline spans. */
        private fun inline(
            code: String,
            lineStart: Int,
            lineStop: Int,
            c: CodeColors,
            out: MutableList<CodeHighlight>,
        ) {
            fun add(rgb: Int, start: Int, end: Int) {
                if (rgb != 0 && end > start) out += ColorHighlight(PhraseLocation(start, end), rgb)
            }
            var index = skipBlanks(code, lineStart, lineStop)
            // A heading: `#` … `######` and the space after it.
            if (code.getOrNull(index) == '#') {
                var stop = index
                while (stop < lineStop && code[stop] == '#') stop++
                if (stop - index <= 6 && (stop == lineStop || code[stop] == ' ')) {
                    add(c.keyword, index, stop)
                    index = stop
                }
            }
            // A quote, or a list marker (`- `, `* `, `+ `, `1. `).
            val marker = code.getOrNull(index)
            if (marker == '>') {
                add(c.keyword, index, index + 1)
                index++
            } else if (marker != null && marker in "-*+" && code.getOrNull(index + 1) == ' ') {
                add(c.keyword, index, index + 1)
                index++
            } else if (marker != null && marker.isDigit()) {
                var stop = index
                while (stop < lineStop && code[stop].isDigit()) stop++
                if (code.getOrNull(stop) == '.' || code.getOrNull(stop) == ')') {
                    add(c.constant, index, stop + 1)
                    index = stop + 1
                }
            }
            // A rule: three of `-`, `*` or `_` and nothing else on the line.
            val rule = code.substring(skipBlanks(code, index, lineStop), lineStop).trimEnd()
            if (rule.length >= 3 && rule.all { it == rule[0] } && rule[0] in "-*_") {
                add(c.comment, skipBlanks(code, index, lineStop), lineStop)
                return
            }
            while (index < lineStop) {
                val ch = code[index]
                when {
                    ch == '\\' -> index += 2
                    // `` `code` `` and `` ``a`b`` ``: the backtick run delimits.
                    ch == '`' -> {
                        var marks = index
                        while (marks < lineStop && code[marks] == '`') marks++
                        val delimiter = code.substring(index, marks)
                        val close = code.indexOf(delimiter, marks)
                        val stop = if (close < 0 || close >= lineStop) marks else close + delimiter.length
                        add(c.string, index, stop)
                        index = stop
                    }
                    // `**bold**` / `__bold__`: the one emphasis the theme draws as a weight.
                    (code.startsWith("**", index) || code.startsWith("__", index)) -> {
                        val delimiter = code.substring(index, index + 2)
                        val close = code.indexOf(delimiter, index + 2)
                        if (close < 0 || close >= lineStop) {
                            index += 2
                        } else {
                            val stop = close + 2
                            out += BoldHighlight(PhraseLocation(index, stop))
                            index = stop
                        }
                    }
                    // `[label](target)` — the label reads as an entity, the target as a string.
                    ch == '[' -> {
                        val close = code.indexOf(']', index + 1)
                        if (close in index until lineStop && code.getOrNull(close + 1) == '(') {
                            val paren = code.indexOf(')', close + 2)
                            val stop = if (paren < 0 || paren >= lineStop) close + 2 else paren + 1
                            add(c.entity, index, close + 1)
                            add(c.string, close + 1, stop)
                            index = stop
                        } else {
                            index++
                        }
                    }
                    // `<https://…>`: an autolink.
                    ch == '<' -> {
                        val close = code.indexOf('>', index + 1)
                        val stop = if (close < 0 || close >= lineStop) index + 1 else close + 1
                        if (stop > index + 1 && code.substring(index, stop).contains("://")) {
                            add(c.string, index, stop)
                        }
                        index = stop
                    }
                    else -> index++
                }
            }
        }
    }

    /**
     * GraphQL: `#` comments, quoted and block-quoted strings, `$variables`,
     * numbers and literals, the schema and operation words, a field called with
     * arguments, and the type a name declares (`name: Type`).
     */
    private object Graphql {
        private val KEYWORDS = setOf(
            "query", "mutation", "subscription", "fragment", "on", "type", "input", "enum", "interface",
            "union", "schema", "extend", "directive", "scalar", "implements", "repeatable",
        )

        private val LITERALS = setOf("true", "false", "null")

        fun highlight(code: String, c: CodeColors): List<ColorHighlight> {
            val out = mutableListOf<ColorHighlight>()
            fun add(rgb: Int, start: Int, end: Int) {
                if (rgb != 0 && end > start) out += ColorHighlight(PhraseLocation(start, end), rgb)
            }
            var index = 0
            while (index < code.length) {
                val ch = code[index]
                when {
                    ch == '#' -> {
                        val stop = stopOfLine(code, index)
                        add(c.comment, index, stop)
                        index = stop
                    }
                    // `"""block"""` first: a plain quote rule would stop at its first mark.
                    code.startsWith("\"\"\"", index) -> {
                        val close = code.indexOf("\"\"\"", index + 3)
                        val stop = if (close < 0) code.length else close + 3
                        add(c.string, index, stop)
                        index = stop
                    }
                    ch == '"' -> {
                        val close = closeOfQuote(code, index, code.length, '"')
                        val stop = if (close < 0) index + 1 else close
                        add(c.string, index, stop)
                        index = stop
                    }
                    // `$id`, `$first`: a variable, drawn as a constant.
                    ch == '$' -> {
                        val stop = nameEnd(code, index + 1, code.length)
                        if (stop > index + 1) {
                            add(c.constant, index, stop)
                            index = stop
                        } else {
                            index++
                        }
                    }
                    ch.isDigit() || (ch == '-' && code.getOrNull(index + 1)?.isDigit() == true) -> {
                        var stop = index + 1
                        while (stop < code.length && (code[stop].isDigit() || code[stop] == '.' ||
                                code[stop] == 'e' || code[stop] == 'E' || code[stop] == '+' || code[stop] == '-')
                        ) {
                            stop++
                        }
                        add(c.constant, index, stop)
                        index = stop
                    }
                    ch.isLetter() || ch == '_' -> {
                        val stop = nameEnd(code, index, code.length)
                        val word = code.substring(index, stop)
                        val after = skipBlanks(code, stop, code.length)
                        when {
                            word in KEYWORDS -> add(c.keyword, index, stop)
                            word in LITERALS -> add(c.constant, index, stop)
                            // A field selected with arguments, or a type declared after `:`.
                            code.getOrNull(after) == '(' -> add(c.entity, index, stop)
                            word[0].isUpperCase() && followsColonOrOn(code, index) -> add(c.entity, index, stop)
                        }
                        index = if (stop > index) stop else index + 1
                    }
                    else -> index++
                }
            }
            return out
        }

        /** Whether the word at [start] names a type: it follows a `:` or the `on` of a fragment. */
        private fun followsColonOrOn(code: String, start: Int): Boolean {
            var index = start - 1
            while (index >= 0 && code[index].isWhitespace()) index--
            if (index < 0) return false
            if (code[index] == ':') return true
            val before = wordEndingAt(code, index + 1)
            return before == "on"
        }

        /** The word that ends just before [from] (exclusive), or "". */
        private fun wordEndingAt(code: String, from: Int): String {
            var index = from
            while (index > 0 && (code[index - 1].isLetterOrDigit() || code[index - 1] == '_')) index--
            return code.substring(index, from)
        }
    }
}
