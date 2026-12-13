package app.hapi.companion.feature.home

import app.hapi.protocol.wire.Machine
import app.hapi.protocol.wire.MachineMetadata
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

/**
 * Why a skewed runner's Restart is greyed (web `RunnerVersionSkewBanner.tsx`):
 * no newer binary on disk yet, else no supervisor to bring the runner back.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class RunnerSkewRestartBlockTest {

    private fun machine(id: String, startedCliMtimeMs: Long, installedCliMtimeMs: Long, supervisedRestart: Boolean) = Machine(
        id = id,
        namespace = "ns",
        seq = 1,
        createdAt = 0,
        updatedAt = 0,
        active = true,
        activeAt = 0,
        metadata = MachineMetadata(
            host = "$id.local",
            platform = "darwin",
            happyCliVersion = "0.30.7",
            capabilities = null, // pre-capabilities runner: fully skewed
            startedCliMtimeMs = startedCliMtimeMs,
            installedCliMtimeMs = installedCliMtimeMs,
            supervisedRestart = supervisedRestart,
        ),
        metadataVersion = 1,
        runnerStateVersion = 1,
    )

    @Test
    fun `the newer binary is asked for first, then the supervisor`() {
        assertEquals(RunnerSkewRestartBlock.NEWER_BINARY, RunnerSkewRestartBlock.of(newerBinaryOnDisk = false, supervised = false))
        assertEquals(RunnerSkewRestartBlock.NEWER_BINARY, RunnerSkewRestartBlock.of(newerBinaryOnDisk = false, supervised = true))
        assertEquals(RunnerSkewRestartBlock.SUPERVISOR, RunnerSkewRestartBlock.of(newerBinaryOnDisk = true, supervised = false))
        assertNull(RunnerSkewRestartBlock.of(newerBinaryOnDisk = true, supervised = true))
    }

    @Test
    fun `each skewed row carries the one reason its restart waits for`() = runTest {
        val machines = MutableStateFlow(
            listOf(
                machine("stale-binary", startedCliMtimeMs = 100, installedCliMtimeMs = 100, supervisedRestart = false),
                machine("unsupervised", startedCliMtimeMs = 100, installedCliMtimeMs = 200, supervisedRestart = false),
                machine("ready", startedCliMtimeMs = 100, installedCliMtimeMs = 200, supervisedRestart = true),
            ),
        )
        val chrome = RunnerSkewChrome(machines = machines, restartRunner = {}, scope = backgroundScope, nowMs = { 0L })
        runCurrent()

        val rows = chrome.state.value.rows.associateBy { it.machineId }
        assertEquals(RunnerSkewRestartBlock.NEWER_BINARY, rows.getValue("stale-binary").restartBlock)
        assertEquals(RunnerSkewRestartBlock.SUPERVISOR, rows.getValue("unsupervised").restartBlock)
        assertNull(rows.getValue("ready").restartBlock)
        assertFalse(rows.getValue("stale-binary").canRestart)
        assertFalse(rows.getValue("unsupervised").canRestart)
        assertTrue(rows.getValue("ready").canRestart)
    }
}
