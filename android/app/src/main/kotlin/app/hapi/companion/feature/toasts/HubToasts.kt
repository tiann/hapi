package app.hapi.companion.feature.toasts

import app.hapi.companion.Routes
import app.hapi.protocol.wire.SyncEvent

/**
 * What a touch on a toast the hub pushed does (web `ToastContainer`'s
 * `onClick`, then `navigate`): the web's toast names a session, and failing
 * that a url of the web app; the app opens the conversation of the first, or
 * of the session the one url shape it can read names. Everything else is
 * shown only. The SSE payload (`SyncEvent.Toast`) has no action field.
 */
internal object HubToasts {

    /**
     * The one web-SPA url shape the app can map: `/sessions/<id>` (TanStack
     * route, optionally with query/fragment/sub-path). Lenient on purpose —
     * opening the session's chat is the closest Android affordance for any
     * session-targeted url.
     */
    private val WEB_SESSION_PATH = Regex("""^/sessions/([^/?#]+)""")

    /**
     * Where a touch on [toast] goes: a session id wins; otherwise a known
     * web url path maps to its Android route; null = shown only.
     */
    fun routeFor(toast: SyncEvent.Toast): String? {
        if (toast.data.sessionId.isNotEmpty()) return Routes.chat(toast.data.sessionId)
        val fromUrl = WEB_SESSION_PATH.find(toast.data.url)?.groupValues?.get(1)
        return fromUrl?.takeIf { it.isNotEmpty() }?.let(Routes::chat)
    }
}
