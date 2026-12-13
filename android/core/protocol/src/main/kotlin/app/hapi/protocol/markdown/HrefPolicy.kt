package app.hapi.protocol.markdown

import java.io.ByteArrayOutputStream
import java.util.Base64

/**
 * Fail-closed policy for markdown link destinations, ported from the web
 * client's scheme policy (`web/src/components/assistant-ui/markdown-text.tsx`)
 * and scheme-less href policy (`web/src/lib/markdown-href-policy.ts`).
 *
 * Product rule (#1452): never paint a clickable control that dead-ends.
 * Native mapping of the web decisions:
 * - IANA-safe schemes (`https` ...)         -> [HrefDecision.Allowed]: open directly.
 * - Custom schemes (`vscode:` ...)          -> [HrefDecision.ConfirmFirst]: confirm dialog,
 *   or none at all for a scheme the user chose to always allow — the set is
 *   persisted by the app, its rules are here ([isAlwaysAllowed] and friends).
 * - Known in-app SPA paths (`/settings/voice`, `/sessions/<id>/files`) ->
 *   [HrefDecision.Navigate]: the app's own navigation graph has that page, so
 *   the link opens it ([HrefPolicy.spaRoute] maps the web path onto the
 *   native route).
 * - Deny-listed schemes / any other scheme-less target -> [HrefDecision.Blocked]:
 *   inert text.
 *
 * Scheme-less targets that the web router would 404 (a relative `docs/a.md`,
 * an `#anchor`, a protocol-relative `//host`) stay Blocked — there is no page
 * to open. Workspace-file targets are the caller's job: run
 * [MarkdownTransforms.rewriteExplicitLinkTarget] BEFORE [classify]; anything
 * that survives to classify() without a scheme is either a known SPA route or
 * inert.
 */
sealed interface HrefDecision {
    /** IANA-registered safe scheme: open without ceremony. */
    data object Allowed : HrefDecision

    /** Unknown custom scheme: ask the user before dispatching. */
    data class ConfirmFirst(val scheme: String) : HrefDecision

    /**
     * A known in-app route: navigate to [target], which is a destination of
     * this app's own navigation graph (`Routes`, `Navigation.kt`) — the native
     * twin of the web router's path. Never a web URL.
     *
     * [target] is a route string, and it carries the search the link carried
     * (P6y): a chat link's `messageId`/`messageQuery`/`pendingRequestId` and its
     * `sidebar=hidden`, a file link's base64url `path` and diff side — the same
     * state the web route reads out of its URL. See [SpaDestination].
     */
    data class Navigate(val target: String) : HrefDecision

    /** Deny-listed or unresolvable: render as inert text, never dispatch. */
    data object Blocked : HrefDecision
}

/**
 * One web SPA path resolved onto this app's navigation graph (P6y).
 *
 * The web's session URLs carry their state in the search — `/sessions/<id>?sidebar=hidden&messageId=…&messageQuery=…&pendingRequestId=…`
 * (`web/src/router.tsx` `sessionDetailRoute`'s `validateSearch`). A link that
 * dropped that search landed the reader on the conversation's tail with the
 * rail back open, so the native route keeps it: [target] is the app's own
 * route string with the parameters its `Routes` pattern declares, which is
 * what `NavController.navigate` takes (and what `ChatOpenTarget` reads back).
 */
data class SpaDestination(
    /** The native route without its search (`chat/<id>`, `chat/<id>/files`, `settings/chat`, …). */
    val route: String,
    /** Web `sidebar=hidden`: the session rail is folded away while this page is up. */
    val sidebarHidden: Boolean = false,
    /** Web `messageId` — the message the link points at, if the link carried a query too. */
    val messageId: String? = null,
    /** Web `messageQuery` — the search the target message was found by (web `normalizeMessageSearchTarget`). */
    val messageQuery: String? = null,
    /** Web `pendingRequestId` — a permission/question card the chat opens on. */
    val pendingRequestId: String? = null,
) {
    /** Route plus the search it carried, as `NavController.navigate` takes it. */
    val target: String
        get() {
            val params = buildList {
                // The two halves of a message target only mean something together
                // (web `normalizeMessageSearchTarget`); one alone locates nothing.
                val id = messageId
                val query = messageQuery
                if (id != null && query != null) {
                    add("$MESSAGE_ID_PARAM=${encodeQueryValue(id)}")
                    add("$MESSAGE_QUERY_PARAM=${encodeQueryValue(query)}")
                }
                pendingRequestId?.let { add("$PENDING_REQUEST_ID_PARAM=${encodeQueryValue(it)}") }
                if (sidebarHidden) add("$SIDEBAR_PARAM=$SIDEBAR_HIDDEN")
            }
            if (params.isEmpty()) return route
            // A route that already carries a query (`file`'s `path`/`staged`/…)
            // takes the fold as one more parameter, never as a second `?`.
            val separator = if ('?' in route) "&" else "?"
            return "$route$separator${params.joinToString("&")}"
        }
}

/** Web `sidebar` search parameter (`web/src/lib/sessionNavigation.ts`). */
const val SIDEBAR_PARAM = "sidebar"

/** Web `SESSION_SIDEBAR_HIDDEN`. */
const val SIDEBAR_HIDDEN = "hidden"

/** The session-detail search parameters this app's chat route keeps (see [SpaDestination]). */
const val MESSAGE_ID_PARAM = "messageId"
const val MESSAGE_QUERY_PARAM = "messageQuery"
const val PENDING_REQUEST_ID_PARAM = "pendingRequestId"

/** The unreserved characters of RFC 3986 §2.3; every other byte is escaped. */
private const val UNRESERVED =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~"
private val HEX_DIGITS = "0123456789ABCDEF".toCharArray()

/**
 * Percent-encodes a query value over UTF-8 bytes, leaving only [UNRESERVED]
 * alone — the navigation argument parser decodes it back, so spaces, `&`, `=`
 * and `#` inside a message query survive the round trip.
 */
internal fun encodeQueryValue(value: String): String = buildString(value.length) {
    for (byte in value.toByteArray(Charsets.UTF_8)) {
        val code = byte.toInt() and 0xFF
        val char = code.toChar()
        if (char in UNRESERVED) {
            append(char)
        } else {
            append('%').append(HEX_DIGITS[code shr 4]).append(HEX_DIGITS[code and 0x0F])
        }
    }
}

/**
 * `Routes.encodeFilePath`: base64url without padding over the path's UTF-8
 * bytes — the spelling that survives a route's path segments. The file route is
 * built here, so the spelling lives here too; `P6yDeepLinkTest` asserts the two
 * agree (`Routes.encodeFilePath` in the app module).
 */
internal fun encodeFilePath(path: String): String =
    Base64.getUrlEncoder().withoutPadding().encodeToString(path.toByteArray(Charsets.UTF_8))

object HrefPolicy {

    /** Mirrors react-markdown's `defaultUrlTransform` allowlist exactly. */
    val IANA_SAFE_SCHEMES: Set<String> = setOf("http", "https", "irc", "ircs", "mailto", "xmpp")

    /** Always blocked regardless of user preference. */
    val DENY_SCHEMES: Set<String> = setOf("javascript", "data", "vbscript", "file", "intent", "content")

    private val SCHEME_STRIP = Regex("""[\x00-\x1F\x7F\s]""")

    /**
     * Extract the normalised scheme from a URL string.
     *
     * Applies up to two rounds of percent-decoding so double-encoded bypasses
     * (`javascript%253A` -> `javascript%3A` -> `javascript:`) are unwrapped, then
     * strips ASCII control characters and whitespace from the scheme name --
     * platform URL handling silently discards those during dispatch, so
     * `java\nscript:alert(1)` must classify as `javascript`.
     *
     * Returns null when no scheme separator is found.
     */
    fun normalizedScheme(url: String): String? {
        var value = url.trimStart()
        repeat(2) {
            val next = percentDecodeOrNull(value) ?: return@repeat
            if (next == value) return@repeat
            value = next
        }
        val colonIndex = value.indexOf(':')
        if (colonIndex <= 0) return null
        return SCHEME_STRIP.replace(value.take(colonIndex), "").lowercase()
    }

    /**
     * True when [href] carries a URL scheme -- a `scheme:` prefix appearing before
     * any `/`, `?` or `#`. Distinguishes `mailto:x` (true) from relative targets
     * like `docs/a.md`, `#section`, or `/path:colon` (false).
     */
    fun hasScheme(href: String): Boolean {
        val colonIdx = href.indexOf(':')
        if (colonIdx <= 0) return false
        val boundaryIdx = href.indexOfFirst { it == '/' || it == '?' || it == '#' }
        return boundaryIdx < 0 || colonIdx < boundaryIdx
    }

    /**
     * Classify a markdown link destination. Callers handle workspace file paths
     * first (see [MarkdownTransforms.rewriteExplicitLinkTarget]); everything else
     * flows through here.
     */
    fun classify(url: String): HrefDecision {
        val trimmed = url.trim()
        if (trimmed.isEmpty()) return HrefDecision.Blocked

        // Windows drive paths look like a `c:` scheme; they are file candidates
        // owned by the file-path layer, never confirmable custom schemes.
        if (MarkdownTransforms.isWindowsAbsolutePath(trimmed)) return HrefDecision.Blocked

        // Scheme-less: a known in-app page opens it, anything else is inert.
        if (!hasScheme(trimmed)) {
            // The native route keeps the search the web route reads (P6y): a
            // deep link's message target, its permission card and a folded rail
            // would otherwise be dropped on the way in.
            val destination = spaDestination(trimmed) ?: return HrefDecision.Blocked
            return HrefDecision.Navigate(destination.target)
        }

        val scheme = normalizedScheme(trimmed) ?: return HrefDecision.Blocked
        return when {
            scheme in DENY_SCHEMES -> HrefDecision.Blocked
            scheme in IANA_SAFE_SCHEMES -> HrefDecision.Allowed
            else -> HrefDecision.ConfirmFirst(scheme)
        }
    }

    // ----------------------------------------------------------- SPA routes --
    // Web `markdown-href-policy.ts` keeps a list of SPA paths the web router
    // serves; a markdown href of one of them is a link into the app, not a
    // dead end. The native app has the same pages under its own route names
    // (`Routes`, `Navigation.kt`), so the same href navigates here — the map
    // is the only place the two spellings meet.

    /** Web `splitHrefMeta`: the path before the first `?`/`#`, and the suffix from it (or `""`). */
    fun splitHrefMeta(href: String): Pair<String, String> {
        val hashIdx = href.indexOf('#')
        val queryIdx = href.indexOf('?')
        val cut = when {
            hashIdx >= 0 && queryIdx >= 0 -> minOf(hashIdx, queryIdx)
            hashIdx >= 0 -> hashIdx
            queryIdx >= 0 -> queryIdx
            else -> -1
        }
        return if (cut < 0) href to "" else href.substring(0, cut) to href.substring(cut)
    }

    /**
     * Web `STATIC_SPA_PATHS` -> this app's route for each page (`Routes.*`).
     *
     * Two deliberate degradations:
     * - `/share` is the web's pending-share picker; the app keeps pending
     *   shares on its home list, whose pending-share strip is where the picker
     *   lives.
     * - `/settings/voice/voices` and `/settings/voice/advanced` are separate
     *   pages on the web but sections of the voice page here, so they land on
     *   the voice page rather than a route of their own.
     */
    val STATIC_SPA_ROUTES: Map<String, String> = mapOf(
        "/" to "home",
        "/sessions" to "home",
        "/browse" to "browse",
        "/share" to "home",
        "/settings" to "settings",
        "/settings/general" to "settings/general",
        "/settings/display" to "settings/display",
        "/settings/chat" to "settings/chat",
        "/settings/shortcuts" to "settings/shortcuts",
        "/settings/voice" to "settings/voice",
        "/settings/voice/voices" to "settings/voice",
        "/settings/voice/advanced" to "settings/voice",
        "/settings/machines" to "settings/machines",
        "/settings/models" to "settings/models",
        "/settings/passkeys" to "settings/passkeys",
        "/settings/about" to "settings/about",
        "/settings/storage" to "settings/storage",
        "/settings/usage" to "settings/usage",
    )

    /**
     * Web `SESSION_SPA_PATH`: `/sessions/<id>` plus the known children only —
     * the session's chat, its files browser, one file (`file` needs a path
     * query, so it opens the browser it came from) and its terminal.
     */
    private val SESSION_SPA_PATH = Regex("""^/sessions/([^/]+)(?:/(files|file|terminal))?/?$""")

    /**
     * The native route for a web SPA path, or null when the path is no page
     * of this app. Query and fragment are stripped first (web `splitHrefMeta`),
     * as is a trailing slash; protocol-relative and relative targets never
     * match (they are not app paths).
     *
     * This is [spaDestination]'s bare route: callers that need the search the
     * link carried (a message target, a folded rail) take the destination.
     */
    fun spaRoute(href: String): String? = spaDestination(href)?.route

    /**
     * A web SPA path resolved onto this app's graph: the native route plus the
     * search a deep link carried. See [SpaDestination] for what survives.
     *
     * Session pages keep what the web's route keeps (`web/src/router.tsx`):
     * the chat page its message target / pending request / folded rail, the
     * file page the workspace path it names (base64url, the spelling
     * `Routes.encodeFilePath` writes) and the diff side, and the files /
     * terminal pages the folded rail. Static pages carry nothing: the settings
     * pages have a rail of their own and the session list always shows one.
     */
    fun spaDestination(href: String): SpaDestination? {
        val trimmed = href.trim()
        if (trimmed.isEmpty()) return null
        if (trimmed.startsWith("//")) return null
        val (raw, suffix) = splitHrefMeta(trimmed)
        if (raw.isEmpty() || !raw.startsWith("/")) return null
        val path = raw.trimEnd('/').ifEmpty { "/" }
        STATIC_SPA_ROUTES[path]?.let { return SpaDestination(it) }
        val match = SESSION_SPA_PATH.matchEntire(path) ?: return null
        val id = percentDecodeOrNull(match.groupValues[1]) ?: return null
        if (id.isEmpty() || '/' in id) return null
        val query = queryParameters(suffix)
        val sidebarHidden = query[SIDEBAR_PARAM] == SIDEBAR_HIDDEN
        return when (match.groupValues[2]) {
            "" -> {
                // Only together do the two halves locate a message (web
                // `normalizeMessageSearchTarget`); one alone is dropped.
                val messageId = query[MESSAGE_ID_PARAM]?.takeIf { it.isNotBlank() }
                val messageQuery = query[MESSAGE_QUERY_PARAM]?.takeIf { it.isNotBlank() }
                val locatesMessage = messageId != null && messageQuery != null
                SpaDestination(
                    route = "chat/$id",
                    sidebarHidden = sidebarHidden,
                    messageId = messageId.takeIf { locatesMessage },
                    messageQuery = messageQuery.takeIf { locatesMessage },
                    pendingRequestId = query[PENDING_REQUEST_ID_PARAM]?.takeIf { it.isNotBlank() },
                )
            }
            "terminal" -> SpaDestination("chat/$id/terminal", sidebarHidden = sidebarHidden)
            // `file` names a workspace path (web `sessionFileRoute`); without one
            // there is nothing to open, so the browser it came from is the page.
            "file" -> {
                val filePath = query["path"]?.takeIf { it.isNotEmpty() }
                if (filePath == null) {
                    SpaDestination("chat/$id/files", sidebarHidden = sidebarHidden)
                } else {
                    val params = buildList {
                        add("path=${encodeFilePath(filePath)}")
                        query["staged"]?.let { staged ->
                            staged.toBooleanStrictOrNull()?.let { add("staged=$it") }
                        }
                        query["mode"]?.let { mode -> add("mode=${encodeQueryValue(mode)}") }
                        query["line"]?.let { line -> line.toIntOrNull()?.let { add("line=$it") } }
                    }
                    SpaDestination("chat/$id/file?${params.joinToString("&")}", sidebarHidden = sidebarHidden)
                }
            }
            // `files`: the session's browser.
            else -> SpaDestination("chat/$id/files", sidebarHidden = sidebarHidden)
        }
    }

    /**
     * The search of a href as parameters (web `URLSearchParams`): the `?…` of
     * [splitHrefMeta]'s suffix, decoded, with a repeated name keeping its first
     * value. A `#fragment` in the suffix contributes nothing.
     */
    private fun queryParameters(suffix: String): Map<String, String> {
        val question = suffix.indexOf('?')
        if (question < 0) return emptyMap()
        val query = suffix.substring(question + 1).substringBefore('#')
        if (query.isEmpty()) return emptyMap()
        val params = LinkedHashMap<String, String>()
        for (pair in query.split('&')) {
            if (pair.isEmpty()) continue
            val eq = pair.indexOf('=')
            val name = percentDecodeOrNull(if (eq < 0) pair else pair.substring(0, eq)) ?: continue
            val value = if (eq < 0) "" else percentDecodeOrNull(pair.substring(eq + 1)) ?: continue
            if (name.isEmpty() || name in params) continue
            params[name] = value
        }
        return params
    }


    // ------------------------------------------------- "always allow" set --
    // The web keeps the schemes the user chose to always allow in
    // localStorage (`hapi-allowed-schemes`, `markdown-text.tsx`); the app
    // keeps them in a DataStore. These three are its rules, so that a stored
    // scheme can never widen what [classify] hands out.

    /** A scheme name as RFC 3986 writes it: a letter, then letters, digits, `+`, `-` or `.`. */
    private val SCHEME_NAME = Regex("[A-Za-z][A-Za-z0-9+.-]*")

    /** Web `isDeniedScheme`: on the deny list, whatever its case. */
    fun isDeniedScheme(scheme: String): Boolean = scheme.lowercase() in DENY_SCHEMES

    /**
     * A scheme the user may choose to always allow (web `allow()` refuses
     * denied ones): a real scheme name that is not deny-listed.
     */
    fun isAlwaysAllowable(scheme: String): Boolean =
        SCHEME_NAME.matches(scheme) && !isDeniedScheme(scheme)

    /**
     * Web `isAllowed`: a [ConfirmFirst][HrefDecision.ConfirmFirst] scheme the
     * user chose before opens without the dialog — never one that is
     * deny-listed, whatever the store holds (an older store, a hand-edited
     * one). Only [HrefDecision.ConfirmFirst] is subject to this: the decision
     * itself is [classify]'s, made before the set is read.
     */
    fun isAlwaysAllowed(scheme: String, allowed: Set<String>): Boolean =
        isAlwaysAllowable(scheme) && allowed.any { it.equals(scheme, ignoreCase = true) }

    /** What may be kept of a stored allow-set (web `readAllowedFromStorage` drops denied schemes as it reads). */
    fun sanitiseAllowedSchemes(allowed: Set<String>): Set<String> =
        allowed.mapNotNull { stored -> stored.takeIf(::isAlwaysAllowable)?.lowercase() }.toSet()

    /**
     * JS `decodeURIComponent` equivalent: strict `%HH` decoding (no `+` -> space),
     * null on malformed escapes so the caller keeps the previous value, mirroring
     * the web's try/catch-break loop. Internal: [SessionPathLinks] reuses this
     * strict port for session-id decoding.
     */
    internal fun percentDecodeOrNull(value: String): String? {
        if ('%' !in value) return value
        val bytes = ByteArrayOutputStream(value.length)
        var i = 0
        while (i < value.length) {
            val c = value[i]
            if (c == '%') {
                if (i + 3 > value.length) return null
                val hi = Character.digit(value[i + 1], 16)
                val lo = Character.digit(value[i + 2], 16)
                if (hi < 0 || lo < 0) return null
                bytes.write((hi shl 4) or lo)
                i += 3
            } else {
                for (b in c.toString().toByteArray(Charsets.UTF_8)) bytes.write(b.toInt())
                i += 1
            }
        }
        return bytes.toByteArray().toString(Charsets.UTF_8)
    }
}
