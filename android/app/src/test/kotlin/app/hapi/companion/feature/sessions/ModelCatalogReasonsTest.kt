package app.hapi.companion.feature.sessions

import app.hapi.companion.R
import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * Each reason code the hub gives for a model that cannot be used where the
 * session runs is one sentence of the page (web `formatModelUnavailableReason`
 * over `modelCatalog.reason.*`); one the page does not know is the general
 * sentence.
 */
class ModelCatalogReasonsTest {

    @Test
    fun `each code of the hub is one sentence`() {
        assertEquals(R.string.model_catalog_reason_bad_key, modelUnavailableReasonRes("http-401"))
        assertEquals(R.string.model_catalog_reason_bad_key, modelUnavailableReasonRes("http-403"))
        assertEquals(R.string.model_catalog_reason_unreachable, modelUnavailableReasonRes("network"))
        assertEquals(R.string.model_catalog_reason_unreachable, modelUnavailableReasonRes("timeout"))
        assertEquals(R.string.model_catalog_reason_machine_offline, modelUnavailableReasonRes("machine-offline"))
        assertEquals(R.string.model_catalog_reason_machine_old_runner, modelUnavailableReasonRes("machine-old-runner"))
        assertEquals(
            R.string.model_catalog_reason_started_before_catalog,
            modelUnavailableReasonRes("session-started-before-catalog"),
        )
        assertEquals(R.string.model_catalog_reason_started_locally, modelUnavailableReasonRes("session-started-locally"))
        assertEquals(R.string.model_catalog_reason_model_missing, modelUnavailableReasonRes("model-missing"))
        assertEquals(R.string.model_catalog_reason_catalog_unavailable, modelUnavailableReasonRes("catalog-unavailable"))
    }

    @Test
    fun `a code the page does not know, or none, is the general sentence`() {
        for (code in listOf("no-key", "not-mounted", "made-up", "")) {
            assertEquals(R.string.model_catalog_reason_unavailable, modelUnavailableReasonRes(code), code)
        }
        assertEquals(R.string.model_catalog_reason_unavailable, modelUnavailableReasonRes(null))
    }
}
