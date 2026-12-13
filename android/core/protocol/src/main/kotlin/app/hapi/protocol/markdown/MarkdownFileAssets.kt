package app.hapi.protocol.markdown

/**
 * Workspace-file asset resolution for a Markdown document previewed from the
 * session file viewer — the port of `web/src/lib/markdown-file-assets.ts`
 * (with `markdown-href-policy.ts`'s lexical helpers reused through
 * [MarkdownTransforms]).
 *
 * Both entry points classify an href/src against the directory of the
 * Markdown file being previewed:
 * - [resolveFileLink] — links: a workspace path opens the same session's file
 *   viewer (web `MarkdownRenderer.tsx` link handler), remote/uri/anchor keep
 *   their own semantics;
 * - [resolveFileImage] — images: only local image-mime targets qualify (web
 *   checks type AND size before reading; the size cap lives here as
 *   [MAX_MARKDOWN_IMAGE_BYTES] for the fetching layer).
 *
 * Native divergences, on purpose: the web's SPA-route branch
 * (`isKnownSpaHref` — `/settings`, `/sessions/<id>`, …) has no native
 * equivalent, so those fall to [Target.Anchor] only for `#`/`?` hrefs and
 * otherwise [Target.Inert] — never an invented route. Windows absolute
 * paths, `~/` expansion and `..`-escape containment follow the web rules.
 */
object MarkdownFileAssets {

    /** Web `MAX_MARKDOWN_IMAGE_BYTES`: refuse to read/inline images beyond this. */
    const val MAX_MARKDOWN_IMAGE_BYTES = 10L * 1024 * 1024

    /** Web `IMAGE_MIME_BY_EXTENSION` (`markdown-file-assets.ts`). */
    val IMAGE_MIME_BY_EXTENSION: Map<String, String> = mapOf(
        "apng" to "image/apng",
        "avif" to "image/avif",
        "bmp" to "image/bmp",
        "gif" to "image/gif",
        "ico" to "image/x-icon",
        "jpeg" to "image/jpeg",
        "jpg" to "image/jpeg",
        "png" to "image/png",
        "svg" to "image/svg+xml",
        "tif" to "image/tiff",
        "tiff" to "image/tiff",
        "webp" to "image/webp",
    )

    /** What a markdown href/src resolves to (web `MarkdownAssetTarget`). */
    sealed interface Target {
        /** A workspace-relative path under the session root, safe to read/open. */
        data class Local(val path: String) : Target

        /** `http(s)` / protocol-relative — load as-is (never with hub auth attached). */
        data class Remote(val href: String) : Target

        /** Custom scheme that survives the href policy (mailto: etc.). */
        data class Uri(val href: String) : Target

        /** `#fragment` / `?query` — stays inside the document. */
        data class Anchor(val href: String) : Target

        /** Everything else: render, never dispatch (fail closed). */
        data class Inert(val href: String) : Target
    }

    private val WINDOWS_ABSOLUTE = Regex("""^[A-Za-z]:[\\/]""")
    private val SCHEME = Regex("""^[A-Za-z][A-Za-z0-9+.-]*:""")

    /** Web `getMarkdownImageMimeType`: extension lookup, null when not an image. */
    fun imageMimeType(path: String): String? {
        val extension = path.substringAfterLast('/').substringAfterLast('.').lowercase()
        return IMAGE_MIME_BY_EXTENSION[extension]
    }

    /** Web `resolveMarkdownFileLink`. */
    fun resolveFileLink(currentFilePath: String, href: String, workspacePath: String? = null): Target =
        classify(currentFilePath, href, workspacePath)

    /** Web `resolveMarkdownFileImage`: uri and non-image local targets go inert. */
    fun resolveFileImage(currentFilePath: String, src: String, workspacePath: String? = null): Target {
        val target = classify(currentFilePath, src, workspacePath)
        return when {
            target is Target.Uri -> Target.Inert(src)
            target is Target.Local && imageMimeType(target.path) == null -> Target.Inert(src)
            else -> target
        }
    }

    private fun classify(currentFilePath: String, href: String, workspacePath: String?): Target {
        val raw = href.trim()
        if (raw.isEmpty()) return Target.Inert(href)
        if (raw.startsWith("#") || raw.startsWith("?")) return Target.Anchor(raw)
        if (raw.startsWith("//") || raw.startsWith("http://", ignoreCase = true) ||
            raw.startsWith("https://", ignoreCase = true)
        ) return Target.Remote(raw)
        if (SCHEME.containsMatchIn(raw) && !WINDOWS_ABSOLUTE.containsMatchIn(raw)) {
            // Custom scheme: keep the href policy as the single classifier
            // (deny-listed → inert; the rest stays a uri target).
            return if (HrefPolicy.classify(raw) == HrefDecision.Blocked) Target.Inert(raw) else Target.Uri(raw)
        }
        // No SPA router on native: the web's isKnownSpaHref branch has no
        // equivalent here, so route-shaped hrefs stay inert.

        val decoded = decodeHref(stripHrefMeta(raw)) ?: return Target.Inert(raw)
        if (decoded.isEmpty() || decoded.startsWith("~/")) return Target.Inert(raw)
        if (!MarkdownTransforms.hasKnownFileExtension(decoded) && imageMimeType(decoded) == null) {
            return Target.Inert(raw)
        }

        val absoluteTarget = isAbsolutePath(decoded)
        val absoluteCurrent = isAbsolutePath(currentFilePath)
        if (absoluteTarget && (workspacePath == null || !isWithinWorkspace(decoded, workspacePath))) {
            return Target.Inert(raw)
        }
        if (absoluteCurrent && workspacePath == null) return Target.Inert(raw)

        val path = normalizeLocalPath(currentFilePath, decoded) ?: return Target.Inert(raw)
        if (workspacePath != null && isAbsolutePath(path) && !isWithinWorkspace(path, workspacePath)) {
            return Target.Inert(raw)
        }
        return Target.Local(path)
    }

    /** JS `decodeURIComponent` equivalent: null on malformed escapes (keeps raw on the web). */
    private fun decodeHref(value: String): String? = HrefPolicy.percentDecodeOrNull(value)

    /** Web `stripHrefMeta`: cut at the first `#` or `?`. */
    private fun stripHrefMeta(value: String): String {
        val hashIndex = value.indexOf('#')
        val queryIndex = value.indexOf('?')
        val cut = when {
            hashIndex < 0 -> queryIndex
            queryIndex < 0 -> hashIndex
            else -> minOf(hashIndex, queryIndex)
        }
        return if (cut < 0) value else value.substring(0, cut)
    }

    private fun isWindowsAbsolutePath(value: String): Boolean = WINDOWS_ABSOLUTE.containsMatchIn(value)

    private fun isAbsolutePath(value: String): Boolean = value.startsWith("/") || isWindowsAbsolutePath(value)

    /**
     * Web `normalizeLocalPath`: resolve `.`/`..` against the current file's
     * directory; null when `..` escapes above the file's root. Absolute
     * targets pass through (containment is checked by the caller).
     */
    internal fun normalizeLocalPath(currentFilePath: String, target: String): String? {
        val current = currentFilePath.replace('\\', '/')
        val rawTarget = target.replace('\\', '/')
        val absolute = rawTarget.startsWith("/") || Regex("""^[A-Za-z]:/""").containsMatchIn(rawTarget)
        val currentAbsolute = current.startsWith("/") || Regex("""^[A-Za-z]:/""").containsMatchIn(current)
        val baseParts = if (absolute) mutableListOf() else current.split('/').dropLast(1).toMutableList()
        val targetParts = rawTarget.split('/')
        val parts = if (absolute) mutableListOf<String>() else baseParts
        val rootBoundary = if (absolute) {
            if (Regex("""^[A-Za-z]:/""").containsMatchIn(rawTarget)) 1 else 0
        } else {
            if (currentAbsolute) 1 else 0
        }

        if (absolute && Regex("""^[A-Za-z]:/""").containsMatchIn(rawTarget)) {
            parts.add(rawTarget.substring(0, 2))
            // Drop the drive segment from the target parts; the loop below
            // walks the rest.
            targetParts.drop(1).forEach { part ->
                if (part.isEmpty() || part == ".") return@forEach
                if (part == "..") {
                    if (parts.size <= rootBoundary || (parts.size == 1 && Regex("""^[A-Za-z]:$""").matches(parts[0]))) {
                        return null
                    }
                    parts.removeAt(parts.size - 1)
                    return@forEach
                }
                parts.add(part)
            }
        } else {
            for (part in targetParts) {
                if (part.isEmpty() || part == ".") continue
                if (part == "..") {
                    if (parts.size <= rootBoundary || (parts.size == 1 && Regex("""^[A-Za-z]:$""").matches(parts[0]))) {
                        return null
                    }
                    parts.removeAt(parts.size - 1)
                    continue
                }
                parts.add(part)
            }
        }

        if (parts.isEmpty()) return if (absolute) "/" else null
        val joined = parts.joinToString("/")
        if (absolute && joined.length == 2 && Regex("""^[A-Za-z]:$""").matches(joined)) return "$joined/"
        return if (absolute && !joined.startsWith("/") && !Regex("""^[A-Za-z]:""").containsMatchIn(joined)) {
            "/$joined"
        } else {
            joined
        }
    }

    /** Web `isWithinWorkspace` (lexical, Windows case-insensitive when both drive-qualified). */
    internal fun isWithinWorkspace(absPath: String, workspacePath: String): Boolean {
        val target = resolveLexicalPath(absPath) ?: return false
        val root = resolveLexicalPath(workspacePath) ?: return false
        val normTarget = target.replace('\\', '/').trimEnd('/')
        val normRoot = root.replace('\\', '/').trimEnd('/')
        val windows = isWindowsAbsolutePath(normTarget) && isWindowsAbsolutePath(normRoot)
        val comparableTarget = if (windows) normTarget.lowercase() else normTarget
        val comparableRoot = if (windows) normRoot.lowercase() else normRoot
        return comparableTarget == comparableRoot || comparableTarget.startsWith("$comparableRoot/")
    }

    /** Web `resolveLexicalPath`: resolve `.`/`..`; null when `..` escapes the root. */
    internal fun resolveLexicalPath(absPath: String): String? {
        val norm = absPath.replace('\\', '/')
        val absolute = norm.startsWith("/")
        val drive = Regex("""^[A-Za-z]:""").find(norm)?.value
        val parts = norm.split('/')
        val out = mutableListOf<String>()
        for (part in parts) {
            if (part.isEmpty() || part == ".") continue
            if (drive != null && part == drive) {
                out.add(part)
                continue
            }
            if (part == "..") {
                if (out.isEmpty()) return null
                // Do not pop a Windows drive root segment.
                if (out.size == 1 && Regex("""^[A-Za-z]:$""").matches(out[0])) return null
                out.removeAt(out.size - 1)
                continue
            }
            out.add(part)
        }
        if (absolute) return "/${out.joinToString("/")}"
        if (drive != null) {
            val root = out.firstOrNull() ?: return null
            val rest = out.drop(1)
            return if (rest.isEmpty()) "$root\\" else "$root\\${rest.joinToString("\\")}"
        }
        return out.joinToString("/")
    }
}
