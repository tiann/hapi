package app.hapi.companion.feature.files

import app.hapi.protocol.files.HtmlAssetPolicy
import app.hapi.protocol.wire.DirectoryEntry
import java.util.Base64
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/**
 * The restricted resource-preparation layer for the file viewer's sandboxed
 * HTML preview — the Android port of `web/src/lib/file-html-preview.ts`'s
 * `inlineHtmlAssets` + `withoutSymlinkedAssets`: make a workspace HTML file
 * self-contained for a WebView-srcdoc-style preview by inlining local
 * stylesheets and rewriting local scripts, images, fonts and CSS `url()`
 * assets into data URLs.
 *
 * Security posture (unchanged from the web):
 * - only the previewed file's **directory subtree** is reachable
 *   ([HtmlAssetPolicy.resolveRelativeAssetPath]: absolute/protocol URLs,
 *   root-relative paths, fragments, `..` climbs and dot files are refused);
 * - reads go through the symlink guard below: every path component below the
 *   HTML file's directory must be a plain `file`/`directory` entry in the
 *   directory listing, so a symlink such as `style.css -> ../.env` cannot
 *   bypass the directory/type limits (the read API only checks workspace
 *   containment; listings report symlinks as `other`);
 * - only images, fonts, stylesheets and scripts are ever read — JSON, keys
 *   and configs never enter the preview;
 * - budgets cap the work: at most [HtmlAssetPolicy.MAX_INLINED_ASSETS]
 *   unique assets and [HtmlAssetPolicy.MAX_INLINED_ASSET_BYTES] inlined
 *   bytes, in document order; anything beyond stays untouched;
 * - the WebView keeps its network/local-file/host-interface blocks — this
 *   layer only prepares the document string.
 *
 * Implementation note: the web parses with `DOMParser`; native rewrites the
 * document with a tag/attribute scanner so untouched regions stay
 * byte-identical (no re-serialization). The covered surface matches the
 * web's selector set: `link[rel~=stylesheet][href]`, `script[src]`,
 * `img[src]`, `source[src]`, `video[poster]`, `input[type=image][src]`,
 * `link[rel~=icon][href]`, `<style>` blocks and `style="…"` attributes.
 * Reads run in two phases like the web: stylesheets/scripts as text first,
 * then the binary assets referenced from markup and CSS.
 */
class HtmlAssetInliner(
    /** Base64 content of a workspace file, or null when it cannot be read. */
    private val readFileBase64: suspend (path: String) -> String?,
    /** Entries of a workspace directory, or null when it cannot be listed. */
    private val listDirectory: suspend (path: String) -> List<DirectoryEntry>?,
    private val computeDispatcher: CoroutineDispatcher = Dispatchers.Default,
) {

    /** The document plus budget bookkeeping (asset failures only skip that asset). */
    data class Outcome(val document: String, val inlinedAssets: Int, val inlinedBytes: Long)

    /**
     * Produces the preview document for [html] at workspace path [htmlPath].
     * Never throws for asset reasons (the web's read wrappers all
     * `catch -> null`); only cancellation propagates.
     */
    suspend fun inline(html: String, htmlPath: String): Outcome = withContext(computeDispatcher) {
        val guard = SymlinkGuard(htmlPath, listDirectory, readFileBase64)
        val budget = Budget { path -> guard.read(path) }
        val document = Rewriter(html, htmlPath, budget).rewrite()
        Outcome(document, budget.assetsUsed, budget.bytesUsed)
    }

    // ---------------------------------------------------------------- parts --

    /**
     * Web `withoutSymlinkedAssets`: read-through guard that refuses any asset
     * whose path below the HTML file's directory goes through a symlink.
     * Directory listings are cached per [inline] call.
     */
    private class SymlinkGuard(
        htmlPath: String,
        private val listDirectory: suspend (String) -> List<DirectoryEntry>?,
        private val readFileBase64: suspend (String) -> String?,
    ) {
        /** Directory of the HTML file; empty for a workspace-root file (web `split('/').slice(0, -1).join('/')`). */
        private val rootDir: String = if ('/' in htmlPath) htmlPath.substringBeforeLast('/') else ""
        private val listings = HashMap<String, List<DirectoryEntry>?>()

        private suspend fun list(dir: String): List<DirectoryEntry>? =
            listings.getOrPut(dir) { catchToNull { listDirectory(dir) } }

        suspend fun read(path: String): String? {
            val prefix = if (rootDir.isNotEmpty()) "$rootDir/" else ""
            if (!path.startsWith(prefix)) return null
            val components = path.removePrefix(prefix).split('/')
            var dir = rootDir
            for ((index, name) in components.withIndex()) {
                val expectedType = if (index == components.size - 1) "file" else "directory"
                val entries = list(dir) ?: return null
                if (entries.isNotEmpty()) {
                    val entry = entries.firstOrNull { it.name == name } ?: return null
                    if (entry.type != expectedType) return null
                }
                dir = if (dir.isNotEmpty()) "$dir/$name" else name
            }
            return catchToNull { readFileBase64(path) }
        }
    }

    /** Read-through cache + count/byte budgets, consumed in reference order. */
    private class Budget(private val reader: suspend (String) -> String?) {
        private val cache = HashMap<String, String?>()
        private var remainingAssets = HtmlAssetPolicy.MAX_INLINED_ASSETS
        private var remainingBytes = HtmlAssetPolicy.MAX_INLINED_ASSET_BYTES
        var assetsUsed = 0
            private set
        var bytesUsed = 0L
            private set

        /** Base64 of [path], or null when unreadable / budget-exhausted. */
        suspend fun read(path: String): String? {
            if (cache.containsKey(path)) return cache[path]
            val base64: String? = if (remainingAssets <= 0) {
                null
            } else {
                remainingAssets -= 1
                val content = reader(path)
                when {
                    content.isNullOrEmpty() -> null
                    content.length > remainingBytes -> null
                    else -> {
                        remainingBytes -= content.length
                        assetsUsed += 1
                        bytesUsed += content.length
                        content
                    }
                }
            }
            cache[path] = base64
            return base64
        }
    }

    // -------------------------------------------------------------- rewriter --

    /**
     * The document rewriter. Phases mirror the web:
     * 1. element scan: stylesheet/script candidates read as **text** (their
     *    CSS registered as a rewrite surface), media attributes registered;
     * 2. `<style>` blocks and `style="…"` attributes registered as CSS
     *    surfaces;
     * 3. binary assets read (media candidates + every CSS surface's `url()`
     *    paths) into the data-URL map;
     * 4. all replacements built and applied back-to-front.
     */
    private class Rewriter(
        private val html: String,
        private val htmlPath: String,
        private val budget: Budget,
    ) {

        private data class Replacement(val start: Int, val end: Int, val text: String)

        /** One CSS surface: (range in [html], css text, path the css lives at). */
        private data class CssSurface(val range: IntRange, val css: String, val cssPath: String)

        private data class MediaCandidate(val attr: Attr, val path: String)

        private val replacements = mutableListOf<Replacement>()
        private val dataUrls = LinkedHashMap<String, String>()
        private val cssSurfaces = mutableListOf<CssSurface>()
        private val mediaCandidates = mutableListOf<MediaCandidate>()
        private var applied: String? = null

        suspend fun rewrite(): String {
            collectElements()
            collectStyleSurfaces()
            primeBinaryAssets()
            applyReplacements()
            return applied ?: html
        }

        // ── phase 1: element scan ────────────────────────────────────────────

        private suspend fun collectElements() {
            for (match in TAG.findAll(html)) {
                val tag = match.value
                val tagName = match.groupValues[1].lowercase()
                val attrs = parseAttributes(tag, match.range.first)
                when (tagName) {
                    "link" -> {
                        val relTokens = attrs.firstOrNull { it.name == "rel" }?.value
                            ?.lowercase()?.split(Regex("\\s+")).orEmpty()
                        when {
                            "stylesheet" in relTokens -> inlineStylesheet(match, attrs)
                            "icon" in relTokens -> attrs.firstOrNull { it.name == "href" }?.let(::addMediaCandidate)
                        }
                    }
                    "script" -> {
                        val src = attrs.firstOrNull { it.name == "src" } ?: continue
                        inlineScriptSrc(src)
                    }
                    "img", "source" -> attrs.firstOrNull { it.name == "src" }?.let { src ->
                        if (addMediaCandidate(src)) {
                            // A relative srcset would win over the inlined src and fail to load.
                            attrs.firstOrNull { it.name == "srcset" }?.let(::removeAttribute)
                        }
                    }
                    "video" -> attrs.firstOrNull { it.name == "poster" }?.let(::addMediaCandidate)
                    "input" -> {
                        val type = attrs.firstOrNull { it.name == "type" }?.value?.lowercase()
                        if (type == "image") attrs.firstOrNull { it.name == "src" }?.let(::addMediaCandidate)
                    }
                }
            }
        }

        /** Registers a media attribute candidate; true when its path qualified. */
        private fun addMediaCandidate(attr: Attr): Boolean {
            val resolved = HtmlAssetPolicy.resolveRelativeAssetPath(htmlPath, attr.value) ?: return false
            if (!HtmlAssetPolicy.isInlinableMediaAsset(resolved)) return false
            mediaCandidates += MediaCandidate(attr, resolved)
            return true
        }

        /** `<link rel=stylesheet href>` becomes a `<style>` block with rewritten css. */
        private suspend fun inlineStylesheet(tagMatch: MatchResult, attrs: List<Attr>) {
            val href = attrs.firstOrNull { it.name == "href" } ?: return
            val resolved = HtmlAssetPolicy.resolveRelativeAssetPath(htmlPath, href.value) ?: return
            if (HtmlAssetPolicy.extensionOf(resolved) !in HtmlAssetPolicy.STYLESHEET_EXTENSIONS) return
            val base64 = budget.read(resolved) ?: return
            val css = decodeText(base64) ?: return
            val media = attrs.firstOrNull { it.name == "media" }?.value
            val styleOpen = if (media != null) """<style media="$media">""" else "<style>"
            // Deferred to phase 4: the tag replacement carries the rewritten css.
            pendingStylesheets += PendingStylesheet(tagMatch.range, styleOpen, css, resolved)
        }

        private data class PendingStylesheet(
            val tagRange: IntRange,
            val styleOpen: String,
            val css: String,
            val cssPath: String,
        )

        private val pendingStylesheets = mutableListOf<PendingStylesheet>()

        /** Script `src` becomes a data URL (external scheduling preserved). */
        private suspend fun inlineScriptSrc(src: Attr) {
            val resolved = HtmlAssetPolicy.resolveRelativeAssetPath(htmlPath, src.value) ?: return
            if (HtmlAssetPolicy.extensionOf(resolved) !in HtmlAssetPolicy.SCRIPT_EXTENSIONS) return
            val base64 = budget.read(resolved) ?: return
            replaceAttributeValue(src, "data:text/javascript;base64,$base64")
        }

        // ── phase 2: style blocks and style attributes ───────────────────────

        private fun collectStyleSurfaces() {
            for (match in STYLE_BLOCK.findAll(html)) {
                val cssRange = match.groups[1]?.range ?: continue
                val css = html.substring(cssRange.first, cssRange.last + 1)
                cssSurfaces += CssSurface(cssRange, css, htmlPath)
            }
            for (match in STYLE_ATTRIBUTE.findAll(html)) {
                // Rewrite the value *content* only (group 2/3), quotes stay.
                val valueRange = match.groups[2]?.range ?: match.groups[3]?.range ?: continue
                val css = html.substring(valueRange.first, valueRange.last + 1)
                cssSurfaces += CssSurface(valueRange, css, htmlPath)
            }
        }

        // ── phase 3: binary assets into the data-URL map ─────────────────────

        private suspend fun primeBinaryAssets() {
            for (candidate in mediaCandidates) ensureDataUrl(candidate.path)
            for (pending in pendingStylesheets) {
                for (path in HtmlAssetPolicy.collectCssUrlPaths(pending.css, pending.cssPath, htmlPath)) {
                    ensureDataUrl(path)
                }
            }
            for (surface in cssSurfaces) {
                for (path in HtmlAssetPolicy.collectCssUrlPaths(surface.css, surface.cssPath, htmlPath)) {
                    ensureDataUrl(path)
                }
            }
        }

        private suspend fun ensureDataUrl(path: String): String? {
            if (dataUrls.containsKey(path)) return dataUrls[path]
            if (!HtmlAssetPolicy.isInlinableMediaAsset(path)) return null
            val base64 = budget.read(path) ?: return null
            val url = "data:${HtmlAssetPolicy.resolveMimeType(path)};base64,$base64"
            dataUrls[path] = url
            return url
        }

        // ── phase 4: build and apply replacements ────────────────────────────

        private fun applyReplacements() {
            // Stylesheets: whole tag → <style> with rewritten css.
            for (pending in pendingStylesheets) {
                val rewritten = rewriteAllUrls(pending.css, pending.cssPath)
                replacements += Replacement(
                    pending.tagRange.first,
                    pending.tagRange.last + 1,
                    "${pending.styleOpen}$rewritten</style>",
                )
            }
            // Media attributes become data URLs (fragment kept).
            for (candidate in mediaCandidates) {
                val dataUrl = dataUrls[candidate.path] ?: continue
                val fragment = HtmlAssetPolicy.fragmentOf(candidate.attr.value)
                replaceAttributeValue(candidate.attr, "$dataUrl$fragment")
            }
            // Style blocks / inline style attributes: rewrite in place.
            for (surface in cssSurfaces) {
                val rewritten = rewriteAllUrls(surface.css, surface.cssPath)
                if (rewritten != surface.css) {
                    replacements += Replacement(surface.range.first, surface.range.last + 1, rewritten)
                }
            }

            applied = if (replacements.isEmpty()) {
                html
            } else {
                applyNonOverlapping()
            }
        }

        /** Applies the replacements front-to-back, dropping overlapping ones. */
        private fun applyNonOverlapping(): String {
            val ordered = replacements
                .sortedBy { it.start }
                .fold(mutableListOf<Replacement>()) { accepted, candidate ->
                    val overlaps = accepted.any { kept ->
                        candidate.start < kept.end && kept.start < candidate.end
                    }
                    if (!overlaps) accepted += candidate
                    accepted
                }
                .sortedBy { it.start }
            val builder = StringBuilder(html.length + 512)
            var cursor = 0
            for (replacement in ordered) {
                builder.append(html, cursor, replacement.start)
                builder.append(replacement.text)
                cursor = replacement.end
            }
            builder.append(html, cursor, html.length)
            return builder.toString()
        }

        /** Rewrites every resolvable `url()` in [css] (single pass over the original). */
        private fun rewriteAllUrls(css: String, cssPath: String): String {
            var changed = false
            val builder = StringBuilder(css.length)
            var cursor = 0
            for (match in HtmlAssetPolicy.CSS_URL_PATTERN.findAll(css)) {
                val ref = match.groupValues[2]
                val resolved = HtmlAssetPolicy.resolveRelativeAssetPath(cssPath, ref, htmlPath) ?: continue
                val dataUrl = dataUrls[resolved] ?: continue
                builder.append(css, cursor, match.range.first)
                builder.append("""url("$dataUrl${HtmlAssetPolicy.fragmentOf(ref)}")""")
                cursor = match.range.last + 1
                changed = true
            }
            if (!changed) return css
            builder.append(css, cursor, css.length)
            return builder.toString()
        }

        // ── attribute plumbing ───────────────────────────────────────────────

        /**
         * One attribute of a tag: lowercase name, raw value, and the absolute
         * [valueStart, valueEnd) span of the quoted value (quotes included)
         * plus the attribute's full span ([attrStart], [valueEnd]) so a whole
         * attribute can be deleted.
         */
        private data class Attr(
            val name: String,
            val value: String,
            val valueStart: Int,
            val valueEnd: Int,
            val quote: Char,
            val attrStart: Int,
        )

        private fun parseAttributes(tag: String, tagStart: Int): List<Attr> {
            val attrs = mutableListOf<Attr>()
            var i = 0
            while (i < tag.length) {
                val nameMatch = ATTR_NAME.find(tag, i) ?: break
                val attrStart = tagStart + nameMatch.range.first
                var cursor = nameMatch.range.last + 1
                while (cursor < tag.length && tag[cursor].isWhitespace()) cursor += 1
                if (cursor >= tag.length || tag[cursor] != '=') {
                    // Valueless attribute (defer/async): not one we rewrite.
                    i = cursor
                    continue
                }
                cursor += 1
                while (cursor < tag.length && tag[cursor].isWhitespace()) cursor += 1
                if (cursor >= tag.length) break
                val quote = tag[cursor]
                if (quote == '"' || quote == '\'') {
                    val close = tag.indexOf(quote, cursor + 1)
                    if (close < 0) break
                    attrs += Attr(
                        name = nameMatch.value.lowercase(),
                        value = tag.substring(cursor + 1, close),
                        valueStart = tagStart + cursor,
                        valueEnd = tagStart + close + 1,
                        quote = quote,
                        attrStart = attrStart,
                    )
                    i = close + 1
                } else {
                    val valueMatch = ATTR_UNQUOTED.find(tag, cursor)
                    val valueEnd = valueMatch?.range?.first ?: (tag.length - 1)
                    if (valueEnd <= cursor) break
                    attrs += Attr(
                        name = nameMatch.value.lowercase(),
                        value = tag.substring(cursor, valueEnd),
                        valueStart = tagStart + cursor,
                        valueEnd = tagStart + valueEnd,
                        quote = ' ',
                        attrStart = attrStart,
                    )
                    i = valueEnd
                }
            }
            return attrs
        }

        private fun replaceAttributeValue(attr: Attr, replacement: String) {
            val quoted = when (attr.quote) {
                '"', '\'' -> "${attr.quote}${replacement.replace(attr.quote.toString(), "")}${attr.quote}"
                else -> "\"$replacement\""
            }
            replacements += Replacement(attr.valueStart, attr.valueEnd, quoted)
        }

        /** Deletes a whole attribute (name, `=`, value) from its tag. */
        private fun removeAttribute(attr: Attr) {
            replacements += Replacement(attr.attrStart, attr.valueEnd, "")
        }

        private fun decodeText(base64: String): String? = try {
            String(Base64.getMimeDecoder().decode(base64), Charsets.UTF_8)
        } catch (_: IllegalArgumentException) {
            null
        }

        private companion object {
            val TAG = Regex("""<(link|script|img|source|video|input)\b[^>]*>""", RegexOption.IGNORE_CASE)
            val STYLE_BLOCK = Regex(
                """<style\b[^>]*>(.*?)</style\s*>""",
                setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL),
            )
            val STYLE_ATTRIBUTE = Regex("""style\s*=\s*("([^"]*)"|'([^']*)')""", RegexOption.IGNORE_CASE)
            val ATTR_NAME = Regex("""[A-Za-z_:][-A-Za-z0-9_:.]*""")
            val ATTR_UNQUOTED = Regex("""[\s>]""")
        }
    }
}

/** Fail-silent suspend wrapper (web: `readFile(path).catch(() => null)`). */
internal suspend fun <T> catchToNull(block: suspend () -> T): T? = try {
    block()
} catch (cancellation: CancellationException) {
    throw cancellation
} catch (_: Exception) {
    null
}

/**
 * Gateway-backed factory: reads through the session's `readFile`, listings
 * through `listDirectory` (both fail-silent, like the web's wrappers).
 */
fun htmlAssetInlinerFromGateway(gateway: FilesGateway, sessionId: String): HtmlAssetInliner =
    HtmlAssetInliner(
        readFileBase64 = { path -> catchToNull { gateway.readFile(sessionId, path).content } },
        listDirectory = { path -> catchToNull { gateway.listDirectory(sessionId, path).entries } },
    )
