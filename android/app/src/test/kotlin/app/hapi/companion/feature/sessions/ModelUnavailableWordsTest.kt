package app.hapi.companion.feature.sessions

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * What the page says of a model it cannot use where the session runs — on a
 * refused switch and on a greyed row alike — in the device's language
 * (English here).
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "en-rUS")
class ModelUnavailableWordsTest {
    private val context: Context = ApplicationProvider.getApplicationContext()

    @Test
    fun `a refused model switch is said in the page's words, by the hub's reason code`() {
        assertEquals("That machine is offline", DialogRefusal.ModelUnavailable("machine-offline").words(context))
        assertEquals(
            "This session was started before the model list existed. Reopen it once to switch to a model of another gateway.",
            DialogRefusal.ModelUnavailable("session-started-before-catalog").words(context),
        )
        assertEquals(
            "This session was resumed from a terminal. Reopen it once to switch to a model of another gateway.",
            DialogRefusal.ModelUnavailable("session-started-locally").words(context),
        )
        // A code the page does not know, or none: the general sentence — never the hub's English.
        assertEquals("This machine can't use it", DialogRefusal.ModelUnavailable("made-up").words(context))
        assertEquals("This machine can't use it", DialogRefusal.ModelUnavailable(null).words(context))
    }

    @Test
    fun `a greyed row carries the same sentence for the same code`() {
        assertEquals("That machine's hapi needs an update", modelUnavailableReason(context, "machine-old-runner"))
        assertEquals("Wrong key", modelUnavailableReason(context, "http-401"))
        assertEquals("This machine can't connect", modelUnavailableReason(context, "network"))
        assertEquals("This machine can't use it", modelUnavailableReason(context, "not-mounted"))
    }

    /** A sentence of the web's English table, read from the repository (not copied by hand). */
    private fun webSentence(key: String): String {
        var dir: java.io.File? = java.io.File(System.getProperty("user.dir") ?: ".")
        repeat(6) {
            dir = dir?.parentFile
            if (dir != null && java.io.File(dir, "web/src/lib/locales/en.ts").isFile) {
                val text = java.io.File(dir, "web/src/lib/locales/en.ts").readText()
                val match = Regex("""'$key':\s*(['"])((?:\\.|(?!\1).)*)\1""").find(text) ?: error("$key not in web en.ts")
                return match.groupValues[2].replace("\\'", "'")
            }
        }
        error("web en.ts not found")
    }

    /**
     * A row the hub greys out with `model-missing` — ticked by the owner, so
     * listed, but the gateway did not offer it the last time it was read — is
     * said in the web's own words, not as "this machine can't use it": the
     * two mean different things (read the machine again, not bring a machine
     * online). Found by the independent review (AND-2).
     */
    @Test
    fun `a row the gateway stopped listing says so, as the web does`() {
        val web = webSentence("modelCatalog.reason.modelMissing")
        assertEquals("The gateway did not list this model last time", web)
        assertEquals(web, modelUnavailableReason(context, "model-missing"))
        assertNotEquals(modelUnavailableReason(context, "made-up"), modelUnavailableReason(context, "model-missing"))
    }

    /**
     * A create the hub refused because it could not get the plan for a model
     * of the catalog (`catalog-unavailable`, new in the second round): said
     * as what to do about it, not as "this machine can't use it", in the
     * web's sentence (which `ModelCatalogStringsTest` holds it to).
     */
    @Test
    fun `a create refused because the catalog could not answer says so, as what to do`() {
        assertEquals(
            "The model list could not answer right now. Try again in a moment, or pick a model of this machine's own.",
            modelUnavailableReason(context, "catalog-unavailable"),
        )
        assertNotEquals(modelUnavailableReason(context, "made-up"), modelUnavailableReason(context, "catalog-unavailable"))
    }
}
