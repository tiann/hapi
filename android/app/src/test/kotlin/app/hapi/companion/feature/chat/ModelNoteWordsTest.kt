package app.hapi.companion.feature.chat

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.R
import app.hapi.protocol.wire.ModelFallbackNote
import app.hapi.protocol.wire.ModelPlanStaleNote
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * What the two notes say (web `ModelFallbackNotice`): the fallback's body
 * names the model it runs on and the one planned — by model, not by the
 * stored value; with the gateway's name when it is known; the machine's own
 * default in words when the hub recorded no model — and the reason in the
 * picker rows' words; the stale plan's reason is one of its two sentences,
 * or the hub's code when it is neither.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "en-rUS")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ModelNoteWordsTest {
    private val context: Context = ApplicationProvider.getApplicationContext()
    private val gateways = mapOf("src_bbbbbbbb" to "gw-away")

    private fun note(to: String = "src_bbbbbbbb:made-up-big[1m]", toSourceId: String? = "src_bbbbbbbb", from: String = "made-up-gone", fromSourceId: String? = null, reasonCode: String = "machine-offline") =
        ModelFallbackNote(from = from, fromSourceId = fromSourceId, to = to, toSourceId = toSourceId, at = 1, reasonCode = reasonCode)

    @Test
    fun `the fallback says which model it runs on with its gateway, which was planned, and why`() {
        val words = fallbackWords(context, note(), gateways)
        assertEquals(context.getString(R.string.model_catalog_fallback_title), words.title)
        assertEquals(
            context.getString(
                R.string.model_catalog_fallback_body,
                context.getString(R.string.model_catalog_fallback_model_on_gateway, "made-up-big[1m]", "gw-away"),
                "made-up-gone",
                context.getString(R.string.model_catalog_reason_machine_offline),
            ),
            words.body,
        )
        // The reason comes from the picker rows' table: a code it does not know is the general sentence.
        val general = fallbackWords(context, note(reasonCode = "made-up"), gateways).body
        assertEquals(
            context.getString(
                R.string.model_catalog_fallback_body,
                context.getString(R.string.model_catalog_fallback_model_on_gateway, "made-up-big[1m]", "gw-away"),
                "made-up-gone",
                context.getString(R.string.model_catalog_reason_unavailable),
            ),
            general,
        )
    }

    @Test
    fun `a model is named as a model, with its gateway only when known, and the machine's default in words`() {
        // A dsh value: its model, not the pair.
        assertEquals(
            context.getString(R.string.model_catalog_fallback_body, "made-up-small", "made-up-gone", context.getString(R.string.model_catalog_reason_machine_offline)),
            fallbackWords(context, note(to = """["hapi-22222222","made-up-small"]""", toSourceId = null), gateways).body,
        )
        // The gateway's id is there but its name is not known: the model alone.
        assertEquals(
            context.getString(R.string.model_catalog_fallback_body, "made-up-big[1m]", "made-up-gone", context.getString(R.string.model_catalog_reason_machine_offline)),
            fallbackWords(context, note(), emptyMap()).body,
        )
        // The hub recorded no model: the session was started on the machine's own default.
        assertEquals(
            context.getString(R.string.model_catalog_fallback_body, context.getString(R.string.model_catalog_fallback_machine_default), "made-up-gone", context.getString(R.string.model_catalog_reason_machine_offline)),
            fallbackWords(context, note(to = "", toSourceId = null), gateways).body,
        )
        // The planned model with its gateway too.
        assertEquals(
            context.getString(
                R.string.model_catalog_fallback_body,
                context.getString(R.string.model_catalog_fallback_model_on_gateway, "made-up-big[1m]", "gw-away"),
                context.getString(R.string.model_catalog_fallback_model_on_gateway, "made-up-big", "gw-away"),
                context.getString(R.string.model_catalog_reason_machine_offline),
            ),
            fallbackWords(context, note(from = "src_bbbbbbbb:made-up-big", fromSourceId = "src_bbbbbbbb"), gateways).body,
        )
    }

    @Test
    fun `the stale plan says why, in its two sentences, or in the hub's code`() {
        val changed = planStaleWords(context, ModelPlanStaleNote(reasonCode = "gateway-changed", at = 1))
        assertEquals(context.getString(R.string.model_catalog_plan_stale_title), changed.title)
        assertEquals(context.getString(R.string.model_catalog_plan_stale_body, context.getString(R.string.model_catalog_plan_stale_reason_gateway_changed)), changed.body)
        assertEquals(
            context.getString(R.string.model_catalog_plan_stale_body, context.getString(R.string.model_catalog_plan_stale_reason_push_failed)),
            planStaleWords(context, ModelPlanStaleNote(reasonCode = "push-failed", at = 1)).body,
        )
        assertEquals(
            context.getString(R.string.model_catalog_plan_stale_body, "made-up"),
            planStaleWords(context, ModelPlanStaleNote(reasonCode = "made-up", at = 1)).body,
        )
        assertNotEquals(context.getString(R.string.model_catalog_plan_stale_reason_gateway_changed), context.getString(R.string.model_catalog_plan_stale_reason_push_failed))
    }
}
