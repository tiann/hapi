package app.hapi.companion.feature.settings

import androidx.compose.material3.Surface
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.hasAnyDescendant
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onNodeWithText
import app.hapi.companion.R
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.wire.ModelCallAuditResponse
import app.hapi.protocol.wire.ModelCallAuditRow
import app.hapi.protocol.wire.ModelCatalogMachineAgentView
import app.hapi.protocol.wire.ModelCatalogMachineStatus
import app.hapi.protocol.wire.ModelCatalogSnapshot
import app.hapi.protocol.wire.ModelCatalogSourceView
import app.hapi.protocol.wire.ModelCatalogStatusResponse
import app.hapi.protocol.wire.modelCatalogCallTone
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P6s E: "Recent calls" (web `ModelCatalogCalls.tsx`).
 *
 * A call says how it ended in the page's words (`Done`, `Cancelled`, `Failed`,
 * `Refused`) rather than as a bare status number, what the gateway answered, why
 * it did not end well by the hub's own code, which machine held the key when the
 * hub refused, and how much went both ways. A code this build has not learned
 * falls back to the hub's sentence — and to the code itself when the hub wrote
 * none — never to a guess.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en")
class ModelCatalogCallsP6sTest {
    @get:Rule val compose = createComposeRule()

    private val machine = ModelCatalogMachineStatus(
        machineId = "m-home",
        name = "Home",
        online = true,
        capable = true,
        collectedAt = 1L,
        claude = ModelCatalogMachineAgentView(status = "managed"),
        dsh = ModelCatalogMachineAgentView(status = "routes"),
    )

    private val source = ModelCatalogSourceView(
        id = "src_1",
        name = "Primary Gateway",
        baseUrl = "https://llm.example.test/v1",
    )

    private fun mount(calls: List<ModelCallAuditRow>) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface {
                    SettingsModelsContent(
                        state = ModelCatalogScreenState(
                            loading = false,
                            status = ModelCatalogStatusResponse(
                                disabled = false,
                                catalog = ModelCatalogSnapshot(sources = listOf(source)),
                                machines = listOf(machine),
                            ),
                            selectedCallsMachineId = "m-home",
                            callsByMachine = mapOf(
                                "m-home" to ModelCallsAuditState(
                                    loading = false,
                                    response = ModelCallAuditResponse(retainedDays = 7, calls = calls),
                                ),
                            ),
                        ),
                        onBack = {},
                        onRetry = {},
                        onToggleModelShown = { _, _ -> },
                        onToggleManyShown = { _, _ -> },
                        onRenameSource = { _, _ -> },
                        onSetSourceAddress = { _, _ -> },
                        onSetSourceFastModel = { _, _ -> },
                        onSetSourceContext1m = { _, _ -> },
                        onDiscoverSource = {},
                        onDeleteSource = {},
                        onAddModel = { _, _, _ -> },
                        onRenameModel = { _, _ -> },
                        onDeleteModel = {},
                        onRecollectMachine = {},
                        onRecollectAll = {},
                        onProbeMachine = {},
                        onForgetMachine = {},
                        onAcknowledgeUnreadable = {},
                        onDisableCatalog = {},
                        onSelectCallsMachine = {},
                        onRefreshCalls = {},
                    )
                }
            }
        }
        compose.waitForIdle()
    }

    private fun call(
        end: String = "ok",
        status: Int? = 200,
        reasonCode: String? = null,
        reason: String? = null,
        bytesIn: Long? = 1_048_576L,
        bytesOut: Long? = 2_048L,
    ) = ModelCallAuditRow(
        at = 1_700_000_000_000L,
        sessionId = "s1",
        caller = "m-office",
        provider = "m-home",
        gateway = "src_1",
        model = "claude-sonnet-4",
        end = end,
        status = status,
        reasonCode = reasonCode,
        reason = reason,
        ms = 1_500L,
        bytesIn = bytesIn,
        bytesOut = bytesOut,
    )

    @Test
    fun `a call that went through names its gateway and model, and how much went both ways`() {
        mount(listOf(call()))

        // The gateway card names it too; the call's own row is what this test is about.
        compose.onNodeWithTag("model-call-row").assertExists()
        // The gateway's card names it too, so the row is what is read: its own text names the gateway it called.
        compose.onNodeWithTag("model-call-row")
            .assert(hasAnyDescendant(hasText("Primary Gateway", substring = true)))
        compose.onNodeWithText("Done").assertExists()
        compose.onNodeWithText("the gateway answered 200", substring = true).assertExists()
        compose.onNodeWithText("Sent 1 MB", substring = true).assertExists()
        compose.onNodeWithText("Received 2 KB", substring = true).assertExists()
        compose.onNodeWithText("1.5 s", substring = true).assertExists()
    }

    @Test
    fun `a refusal says so, names the machine that holds the key, and claims no traffic`() {
        mount(listOf(call(end = "refused", status = null, reasonCode = "holder-offline", bytesIn = null, bytesOut = null)))

        compose.onNodeWithText("Refused").assertExists()
        // Nothing was sent or received, and it took no time: the page does not print a size for it.
        compose.onNodeWithText("Sent", substring = true).assertDoesNotExist()
        compose.onNodeWithText("Received", substring = true).assertDoesNotExist()
        compose.onNodeWithText("the machine holding the gateway's key is not online", substring = true).assertExists()
        compose.onNodeWithText("the machine that holds the key: Home", substring = true).assertExists()
    }

    @Test
    fun `a gateway status kept only as a code is still said as a status`() {
        mount(listOf(call(end = "error", status = null, reasonCode = "gateway-429")))

        // `gateway-<status>` is the hub keeping the status itself: the status line says it, and no reason is invented.
        compose.onNodeWithText("the gateway answered 429", substring = true).assertExists()
        compose.onNodeWithText("Failed").assertExists()
    }

    @Test
    fun `a code this build has not learned falls back to the hub's sentence, then to the code`() {
        mount(
            listOf(
                call(end = "error", status = 500, reasonCode = "a-code-from-the-future", reason = "the hub's own words"),
                call(end = "error", status = 500, reasonCode = "another-new-code", reason = null),
            ),
        )

        compose.onNodeWithText("the hub's own words", substring = true).assertExists()
        compose.onNodeWithText("another-new-code", substring = true).assertExists()
    }

    @Test
    fun `a 4xx call is drawn as failed whatever its end says, and a 3xx is not`() {
        assertEquals("ok", modelCatalogCallTone(call(status = 302)))
        assertEquals("error", modelCatalogCallTone(call(status = 500)))
        assertEquals("refused", modelCatalogCallTone(call(end = "refused", status = null)))
    }

    @Test
    fun `every reason code the hub keeps a row for has words here`() {
        // `MODEL_CALL_REASON_CODES` in `shared/src/modelCatalog.ts`: a code the hub adds has to be worded here, and the
        // ones that never have a row of their own (`no-token`, the two rate limits) are counts, not rows.
        val codes = listOf(
            "token-unknown", "token-expired", "gateway-not-given", "gateway-unknown", "body-too-large",
            "holder-offline", "holder-relay-disconnected", "holder-not-connected", "runner-not-admitted",
            "runner-no-key", "runner-ack-timeout", "gateway-unreachable", "gateway-unreachable-timeout",
            "gateway-unreachable-tls", "gateway-first-byte-timeout", "gateway-stream-idle-timeout",
            "holder-went-away", "holder-frame-dropped", "hub-time-limit", "catalog-switched-off",
            "runner-error", "cancelled",
        )

        val unwritten = codes.filter { modelCatalogCallReasonRes(it) == null }
        assertTrue(unwritten.isEmpty(), "no words for: $unwritten")
        val distinct = codes.mapNotNull { modelCatalogCallReasonRes(it) }.toSet()
        assertEquals(codes.size, distinct.size, "each code has its own sentence")
        assertNull(modelCatalogCallReasonRes("gateway-429"), "the status itself is said, not worded as a reason")
        assertNull(modelCatalogCallReasonRes(null))
        assertEquals(R.string.settings_models_calls_reason_cancelled, modelCatalogCallReasonRes("cancelled"))
    }

    @Test
    fun `an end this build does not know is drawn as done rather than as nothing`() {
        assertEquals(R.string.settings_models_calls_end_ok, modelCatalogCallEndRes("ok"))
        assertEquals(R.string.settings_models_calls_end_cancelled, modelCatalogCallEndRes("cancelled"))
        assertEquals(R.string.settings_models_calls_end_error, modelCatalogCallEndRes("error"))
        assertEquals(R.string.settings_models_calls_end_refused, modelCatalogCallEndRes("refused"))
    }

    @Test
    fun `durations say milliseconds under a second and their length above one`() {
        assertEquals("820 ms", modelCatalogCallDuration(820))
        assertEquals("1.5 s", modelCatalogCallDuration(1_500))
        assertEquals("59.9 s", modelCatalogCallDuration(59_900))
        assertEquals("2 min 5 s", modelCatalogCallDuration(125_000))
    }

    @Test
    fun `a gateway the list no longer has is still named, by its id`() {
        // No sources in the snapshot: `call.gateway` is the only name left, and dropping the row would hide the call.
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface {
                    SettingsModelsContent(
                        state = ModelCatalogScreenState(
                            loading = false,
                            status = ModelCatalogStatusResponse(
                                disabled = false,
                                catalog = ModelCatalogSnapshot(),
                                machines = listOf(machine),
                            ),
                            selectedCallsMachineId = "m-home",
                            callsByMachine = mapOf(
                                "m-home" to ModelCallsAuditState(
                                    loading = false,
                                    response = ModelCallAuditResponse(calls = listOf(call())),
                                ),
                            ),
                        ),
                        onBack = {},
                        onRetry = {},
                        onToggleModelShown = { _, _ -> },
                        onToggleManyShown = { _, _ -> },
                        onRenameSource = { _, _ -> },
                        onSetSourceAddress = { _, _ -> },
                        onSetSourceFastModel = { _, _ -> },
                        onSetSourceContext1m = { _, _ -> },
                        onDiscoverSource = {},
                        onDeleteSource = {},
                        onAddModel = { _, _, _ -> },
                        onRenameModel = { _, _ -> },
                        onDeleteModel = {},
                        onRecollectMachine = {},
                        onRecollectAll = {},
                        onProbeMachine = {},
                        onForgetMachine = {},
                        onAcknowledgeUnreadable = {},
                        onDisableCatalog = {},
                        onSelectCallsMachine = {},
                        onRefreshCalls = {},
                    )
                }
            }
        }
        compose.waitForIdle()

        compose.onNodeWithTag("model-call-row").assertExists()
        compose.onNodeWithText("src_1", substring = true).assertExists()
    }
}
