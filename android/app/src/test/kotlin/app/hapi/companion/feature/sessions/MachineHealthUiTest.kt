package app.hapi.companion.feature.sessions

import app.hapi.protocol.wire.HapiJson
import app.hapi.protocol.wire.Machine
import app.hapi.protocol.wire.MachineHealth
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The machine health the filter sheet shows (`presentMachineHealth`,
 * `web/src/lib/machineHealth.ts`): the percents with their 75/90 tones, the
 * load average against the cores, the `df` Use% of the runner's home
 * filesystem on its own 85/95 thresholds, and the status word the web's
 * tooltip header says. A health snapshot from before the disk read — the
 * usual case on an older runner — carries no disk and still presents.
 */
class MachineHealthUiTest {

    private fun health(
        cpu: Double? = null,
        mem: Double? = null,
        load: Double? = 1.0,
        cores: Int? = 8,
        uptime: Double? = 100.0,
        diskTotal: Double? = null,
        diskUsed: Double? = null,
        diskAvailable: Double? = null,
    ) = MachineHealth(
        collectedAt = 1,
        cpuCount = cores,
        load1m = load,
        cpuPercent = cpu,
        memoryPercent = mem,
        uptimeSeconds = uptime,
        diskTotalBytes = diskTotal,
        diskUsedBytes = diskUsed,
        diskAvailableBytes = diskAvailable,
    )

    @Test
    fun `formats cpu and memory percents with worst tone winning`() {
        // Thresholds mirror the web's percentTone: ≥ 90 critical, ≥ 75 warn.
        val warn = MachineHealthUi.present(health(cpu = 72.0, mem = 81.0))!!
        assertEquals("CPU 72% · Mem 81%", warn.label)
        assertEquals(MachineHealthUi.Tone.WARN, warn.tone)

        val critical = MachineHealthUi.present(health(cpu = 5.0, mem = 93.0))!!
        assertEquals("CPU 5% · Mem 93%", critical.label)
        assertEquals(MachineHealthUi.Tone.CRITICAL, critical.tone)

        val ok = MachineHealthUi.present(health(cpu = 12.0, mem = 45.0))!!
        assertEquals("CPU 12% · Mem 45%", ok.label)
        assertEquals(MachineHealthUi.Tone.OK, ok.tone)
    }

    @Test
    fun `cpu alone still presents and rounds toward zero`() {
        val cpuOnly = MachineHealthUi.present(health(cpu = 12.9))!!
        assertEquals("CPU 12%", cpuOnly.label)
        assertEquals(MachineHealthUi.Tone.OK, cpuOnly.tone)
        val memOnly = MachineHealthUi.present(health(mem = 75.4))!!
        assertEquals("Mem 75%", memOnly.label)
        assertEquals(MachineHealthUi.Tone.WARN, memOnly.tone)
    }

    @Test
    fun `boundary percents land on the web thresholds`() {
        assertEquals(MachineHealthUi.Tone.OK, MachineHealthUi.present(health(cpu = 74.9))!!.tone)
        assertEquals(MachineHealthUi.Tone.WARN, MachineHealthUi.present(health(cpu = 75.0))!!.tone)
        assertEquals(MachineHealthUi.Tone.WARN, MachineHealthUi.present(health(cpu = 89.9))!!.tone)
        assertEquals(MachineHealthUi.Tone.CRITICAL, MachineHealthUi.present(health(cpu = 90.0))!!.tone)
    }

    @Test
    fun `missing health or nothing measurable presents nothing`() {
        assertNull(MachineHealthUi.present(null))
        // A snapshot with no percent, no load, no uptime and no disk says nothing a row can draw.
        val empty = MachineHealth(collectedAt = 1, cpuCount = 8)
        assertNull(MachineHealthUi.present(empty))
        // Zero is a real reading (idle box), same as the web's
        // `cpuPercent !== undefined` check — it still presents.
        val idle = MachineHealthUi.present(health(cpu = 0.0))!!
        assertEquals("CPU 0%", idle.label)
        assertEquals(MachineHealthUi.Tone.OK, idle.tone)
    }

    @Test
    fun `load is the average against the cores and hidden on windows`() {
        val box = MachineHealthUi.present(health(cpu = 12.0, load = 1.4, cores = 8))!!
        assertEquals("1.4/8", box.loadDetail)
        // The ratio to the cores picks the tone, exactly as the web's loadTone.
        assertEquals(MachineHealthUi.Tone.OK, MachineHealthUi.loadTone(1.4, 8))
        assertEquals(MachineHealthUi.Tone.WARN, MachineHealthUi.loadTone(8.0, 8))
        assertEquals(MachineHealthUi.Tone.CRITICAL, MachineHealthUi.loadTone(12.0, 8))
        // No core count: the load stands alone, one decimal.
        assertEquals("2.4", MachineHealthUi.formatLoad(2.36, null))
        assertEquals("2.4", MachineHealthUi.formatLoad(2.36, 0))
        // Windows has no load average; the web drops the line there and so does this.
        val windows = MachineHealthUi.present(health(cpu = 12.0, load = 9.0, cores = 4), platform = "win32")!!
        assertNull(windows.loadDetail)
        assertEquals(MachineHealthUi.Tone.OK, windows.tone, "the dropped load no longer colours the tone")
    }

    @Test
    fun `load alone still presents a tone`() {
        val busy = MachineHealthUi.present(health(load = 12.0, cores = 4, uptime = null))!!
        assertEquals("", busy.label)
        assertEquals("12.0/4", busy.loadDetail)
        assertEquals(MachineHealthUi.Tone.CRITICAL, busy.tone)
        assertEquals(MachineHealthUi.Status.HIGH, busy.status)
    }

    @Test
    fun `uptime is the web's compact form`() {
        assertEquals("37s", MachineHealthUi.formatMachineUptime(37.0))
        assertEquals("5m", MachineHealthUi.formatMachineUptime(300.0))
        assertEquals("1h 54m", MachineHealthUi.formatMachineUptime(6_840.0))
        assertEquals("2d 4h", MachineHealthUi.formatMachineUptime(187_200.0))
        assertNull(MachineHealthUi.formatMachineUptime(-1.0))
        assertNull(MachineHealthUi.formatMachineUptime(Double.NaN))
        assertEquals("1h 40m", MachineHealthUi.present(health(cpu = 1.0, uptime = 6_000.0))!!.uptimeDetail)
    }

    @Test
    fun `disk use is used over used plus available on the web thresholds`() {
        // df Use% = used / (used + available): 163 / 189 → 87%, warn (≥ 85).
        val disk = MachineHealthUi.present(
            health(cpu = 2.0, diskTotal = 197.0 * GIB, diskUsed = 163.0 * GIB, diskAvailable = 26.0 * GIB),
        )!!.disk
        assertNotNull(disk)
        assertEquals(87, disk.percent)
        assertEquals(MachineHealthUi.Tone.WARN, disk.tone)
        assertEquals(163.0 * GIB, disk.usedBytes)
        assertEquals(26.0 * GIB, disk.availableBytes)
        // The disk never drives the machine's own tone (web says so in as many words).
        assertEquals(MachineHealthUi.Tone.OK, MachineHealthUi.present(
            health(cpu = 2.0, diskTotal = 100.0, diskUsed = 99.0, diskAvailable = 1.0),
        )!!.tone)
        // Thresholds: ≥ 95 critical, ≥ 85 warn; the missing "Avail" is a subtraction.
        assertEquals(MachineHealthUi.Tone.CRITICAL, MachineHealthUi.diskTone(95))
        assertEquals(MachineHealthUi.Tone.WARN, MachineHealthUi.diskTone(85))
        assertEquals(MachineHealthUi.Tone.OK, MachineHealthUi.diskTone(84))
        val subtract = MachineHealthUi.present(health(diskTotal = 100.0, diskUsed = 40.0))!!.disk!!
        assertEquals(60.0, subtract.availableBytes)
        assertEquals(40, subtract.percent)
        // A disk without a total (or with a zero one) is no reading at all.
        assertNull(MachineHealthUi.present(health(cpu = 1.0, diskUsed = 10.0))!!.disk)
        assertNull(MachineHealthUi.present(health(cpu = 1.0, diskTotal = 0.0, diskUsed = 10.0))!!.disk)
        assertNull(MachineHealthUi.present(health(cpu = 1.0, diskTotal = 10.0))!!.disk)
    }

    @Test
    fun `storage sizes read like df -h`() {
        assertEquals("0 B", MachineHealthUi.formatStorageBytes(0.0))
        assertEquals("512 B", MachineHealthUi.formatStorageBytes(512.0))
        assertEquals("1.0 KB", MachineHealthUi.formatStorageBytes(1024.0))
        assertEquals("9.5 GB", MachineHealthUi.formatStorageBytes(9.5 * GIB))
        assertEquals("162 GB", MachineHealthUi.formatStorageBytes(162.0 * GIB))
        assertEquals("—", MachineHealthUi.formatStorageBytes(-1.0))
    }

    @Test
    fun `status words follow the overall tone`() {
        assertEquals(MachineHealthUi.Status.HEALTHY, MachineHealthUi.present(health(cpu = 10.0))!!.status)
        assertEquals(MachineHealthUi.Status.ELEVATED, MachineHealthUi.present(health(cpu = 80.0))!!.status)
        assertEquals(MachineHealthUi.Status.HIGH, MachineHealthUi.present(health(cpu = 96.0))!!.status)
    }

    @Test
    fun `a health snapshot from before the disk read decodes and presents the rest`() {
        // The runner that has not been updated sends no disk fields at all: the
        // stored record simply has none, and nothing about it breaks.
        val old = HapiJson.decodeFromString<MachineHealth>(
            """{"collectedAt":1,"cpuCount":8,"load1m":0.7,"cpuPercent":12.0,"memoryPercent":40.0,"uptimeSeconds":600.0}""",
        )
        assertNull(old.diskTotalBytes)
        assertNull(old.diskUsedBytes)
        assertNull(old.diskAvailableBytes)
        val presentation = MachineHealthUi.present(old)!!
        assertEquals("CPU 12% · Mem 40%", presentation.label)
        assertEquals("0.7/8", presentation.loadDetail)
        assertEquals("10m", presentation.uptimeDetail)
        assertNull(presentation.disk)
        assertTrue(presentation.hasDetail)

        // And the whole machine row decodes with the disk trio present.
        val machine = HapiJson.decodeFromString<Machine>(
            """
            {"id":"m1","namespace":"default","seq":1,"createdAt":1,"updatedAt":1,"active":true,
             "activeAt":1,"metadataVersion":1,"runnerStateVersion":1,
             "metadata":{"host":"box","platform":"linux","happyCliVersion":"1.0.0"},
             "health":{"collectedAt":1,"cpuPercent":12.0,"diskTotalBytes":197.0,"diskUsedBytes":163.0,
                       "diskAvailableBytes":26.0}}
            """.trimIndent(),
        )
        assertEquals(163.0, machine.health!!.diskUsedBytes)
        assertEquals(87, MachineHealthUi.present(machine.health, machine.metadata?.platform)!!.disk!!.percent)
    }

    private companion object {
        const val GIB = 1024.0 * 1024.0 * 1024.0
    }
}
