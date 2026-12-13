package app.hapi.companion.ui.markdown

import app.hapi.companion.Routes
import app.hapi.protocol.markdown.HrefPolicy
import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * P6l: the web SPA paths a chat link may cite (`web/src/lib/markdown-href-policy.ts`
 * `STATIC_SPA_PATHS` / `SESSION_SPA_PATH`) open this app's own pages. The map
 * lives in `:core:protocol` (the parser's home, pure JVM, unit-tested there);
 * this pins every target to a route `Navigation.kt` registers, so a rename on
 * either side cannot leave a link pointing at a page the app does not have.
 */
class SpaRouteParityTest {

    @Test
    fun `every static SPA path names a registered app route`() {
        assertEquals(
            mapOf(
                "/" to Routes.HOME,
                "/sessions" to Routes.HOME,
                "/browse" to Routes.BROWSE,
                // The web's pending-share picker lives on the app's home list.
                "/share" to Routes.HOME,
                "/settings" to Routes.SETTINGS,
                "/settings/general" to Routes.SETTINGS_GENERAL,
                "/settings/display" to Routes.SETTINGS_DISPLAY,
                "/settings/chat" to Routes.SETTINGS_CHAT,
                "/settings/shortcuts" to Routes.SETTINGS_SHORTCUTS,
                // The web's separate voice sub-pages are sections of the voice page here.
                "/settings/voice" to Routes.SETTINGS_VOICE,
                "/settings/voice/voices" to Routes.SETTINGS_VOICE,
                "/settings/voice/advanced" to Routes.SETTINGS_VOICE,
                "/settings/machines" to Routes.SETTINGS_MACHINES,
                "/settings/models" to Routes.SETTINGS_MODELS,
                "/settings/passkeys" to Routes.SETTINGS_PASSKEYS,
                "/settings/about" to Routes.SETTINGS_ABOUT,
                "/settings/storage" to Routes.SETTINGS_STORAGE,
                "/settings/usage" to Routes.SETTINGS_USAGE,
            ),
            HrefPolicy.STATIC_SPA_ROUTES,
        )
    }

    @Test
    fun `session SPA paths name the session routes`() {
        assertEquals(Routes.chat("abc-123"), HrefPolicy.spaRoute("/sessions/abc-123"))
        assertEquals(Routes.files("abc-123"), HrefPolicy.spaRoute("/sessions/abc-123/files"))
        // `/sessions/<id>/file` needs a path query the web route reads; the browser
        // it came from is the page here.
        assertEquals(Routes.files("abc-123"), HrefPolicy.spaRoute("/sessions/abc-123/file"))
        assertEquals(Routes.terminal("abc-123"), HrefPolicy.spaRoute("/sessions/abc-123/terminal"))
        // A session id the graph would have to escape is no route at all.
        assertEquals(null, HrefPolicy.spaRoute("/sessions/a%2Fb"))
    }
}
