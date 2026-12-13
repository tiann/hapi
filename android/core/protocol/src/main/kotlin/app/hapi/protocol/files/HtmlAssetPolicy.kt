package app.hapi.protocol.files

import app.hapi.protocol.markdown.HrefPolicy
import app.hapi.protocol.markdown.MarkdownFileAssets

/**
 * Pure policy half of the workspace HTML preview (port of
 * `web/src/lib/file-html-preview.ts`): relative-asset path resolution with
 * the previewed file's directory as the hard boundary, the inlinable asset
 * types (images, fonts, stylesheets, scripts), and the CSS `url()` matcher.
 *
 * The reading/budgeting half lives in the app's files feature
 * (`HtmlAssetInliner`), which drives these rules against the session's
 * `readFile`/`listDirectory` endpoints; nothing here touches I/O.
 */
object HtmlAssetPolicy {

    /** Web `MAX_INLINED_ASSETS`: assets beyond the count budget (document order) stay untouched. */
    const val MAX_INLINED_ASSETS = 64

    /** Web `MAX_INLINED_ASSET_BYTES`: total inlined bytes budget. */
    const val MAX_INLINED_ASSET_BYTES = 12L * 1024 * 1024

    /** Web `FONT_MIME_BY_EXTENSION`. */
    val FONT_MIME_BY_EXTENSION: Map<String, String> = mapOf(
        "woff" to "font/woff",
        "woff2" to "font/woff2",
        "ttf" to "font/ttf",
        "otf" to "font/otf",
        "eot" to "application/vnd.ms-fontobject",
    )

    val STYLESHEET_EXTENSIONS = setOf("css")
    val SCRIPT_EXTENSIONS = setOf("js", "mjs")
    val FONT_EXTENSIONS = FONT_MIME_BY_EXTENSION.keys

    /** Web `CSS_URL_PATTERN` (quote-aware, backreference keeps the pair). */
    val CSS_URL_PATTERN = Regex("""url\(\s*(['"]?)([^'")]+)\1\s*\)""")

    /** Web `isHtmlFile`. */
    fun isHtmlFile(path: String): Boolean {
        val extension = path.substringAfterLast('/').split('.').drop(1).lastOrNull()?.lowercase()
        return extension == "html" || extension == "htm"
    }

    /** Web `extensionOf`: lowercase extension of the last path segment, empty when none. */
    fun extensionOf(path: String): String {
        val name = path.substringAfterLast('/')
        val dot = name.lastIndexOf('.')
        return if (dot > 0) name.substring(dot + 1).lowercase() else ""
    }

    /** Images and fonts only: other file types (JSON, keys, configs) are never read into the preview. */
    fun isInlinableMediaAsset(path: String): Boolean =
        MarkdownFileAssets.imageMimeType(path) != null || extensionOf(path) in FONT_EXTENSIONS

    fun resolveMimeType(path: String): String =
        MarkdownFileAssets.imageMimeType(path) ?: FONT_MIME_BY_EXTENSION[extensionOf(path)] ?: "application/octet-stream"

    /**
     * Resolves a relative URL found in [fromFilePath] to a workspace path.
     * Only the directory subtree of [rootFilePath] (the previewed HTML file,
     * which contains [fromFilePath]) is reachable: null for
     * absolute/protocol URLs, root-relative paths, fragments, paths that
     * climb above that directory, and hidden (dot) files or directories such
     * as `.env` or `.git/`.
     */
    fun resolveRelativeAssetPath(fromFilePath: String, ref: String, rootFilePath: String = fromFilePath): String? {
        val trimmed = ref.trim()
        if (trimmed.isEmpty() || trimmed.startsWith("#") || trimmed.startsWith("/") ||
            Regex("""^[a-z][a-z0-9+.-]*:""", RegexOption.IGNORE_CASE).containsMatchIn(trimmed)
        ) {
            return null
        }
        var pathPart = trimmed.split('?', limit = 2).first().split('#', limit = 2).first()
        // Web `decodeURI` — lenient percent-decoding that keeps the raw value
        // on malformed escapes.
        pathPart = HrefPolicy.percentDecodeOrNull(pathPart) ?: pathPart
        if (pathPart.isEmpty()) return null

        val absoluteBase = fromFilePath.startsWith("/")
        val segments = fromFilePath.split('/').dropLast(1).filter { it.isNotEmpty() }.toMutableList()
        val baseDepth = rootFilePath.split('/').dropLast(1).count { it.isNotEmpty() }
        for (segment in pathPart.split('/')) {
            if (segment.isEmpty() || segment == ".") continue
            if (segment == "..") {
                if (segments.size <= baseDepth) return null
                segments.removeAt(segments.size - 1)
                continue
            }
            if (segment.startsWith(".")) return null
            segments.add(segment)
        }
        if (segments.size == baseDepth) return null
        return "${if (absoluteBase) "/" else ""}${segments.joinToString("/")}"
    }

    /** The `#fragment` of a URL reference (e.g. an SVG named view), or empty. */
    fun fragmentOf(ref: String): String {
        val index = ref.indexOf('#')
        return if (index == -1) "" else ref.substring(index)
    }

    /** CSS `url()` references inside [css] that resolve to inlinable media assets. */
    fun collectCssUrlPaths(css: String, cssPath: String, htmlPath: String): List<String> {
        val paths = mutableListOf<String>()
        for (match in CSS_URL_PATTERN.findAll(css)) {
            val resolved = resolveRelativeAssetPath(cssPath, match.groupValues[2], htmlPath)
            if (resolved != null && isInlinableMediaAsset(resolved)) paths.add(resolved)
        }
        return paths
    }
}
