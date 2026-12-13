package app.hapi.companion.feature.sessions

import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.material3.MaterialTheme
import app.hapi.protocol.wire.MachineHealth
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min

/**
 * Machine health for the filter sheet — the compact form of the web's
 * `presentMachineHealth` (`web/src/lib/machineHealth.ts`), plus the parts of
 * its tooltip body (`MachineHealthIndicator.tsx`) a phone row can carry.
 *
 * The web reads three things off a health snapshot: the percent metrics
 * (CPU/RAM: ≥ 75 warn, ≥ 90 critical), the load average against the box's
 * cores (≥ 1 warn, ≥ 1.5 critical) and the storage of the runner's home
 * filesystem (≥ 85 warn, ≥ 95 critical — `df` Use%, i.e. used / (used +
 * available)). Disk sits beside the agent-capacity status without driving it,
 * exactly as on web; the overall tone is the worst of the others.
 *
 * Every byte/load/uptime value is optional: a runner (or a stored record) from
 * before the disk read carries none of it, and nothing here throws on that —
 * the pieces it has are shown, the rest are simply absent.
 */
object MachineHealthUi {

    enum class Tone { OK, WARN, CRITICAL }

    /** The web's `status` word: what the tooltip's header says of the machine. */
    enum class Status { HEALTHY, ELEVATED, HIGH, UNKNOWN }

    /** Storage of the runner's home filesystem (web `MachineDiskPresentation`). */
    data class Disk(
        val usedBytes: Double,
        val totalBytes: Double,
        val availableBytes: Double,
        /** `df` Use%: used / (used + available), rounded up and clamped. */
        val percent: Int,
        val tone: Tone,
    )

    data class Presentation(
        /** `CPU 12% · Mem 45%`, matching the new-session picker's format; empty when the runner sends no percents. */
        val label: String,
        val tone: Tone,
        /** The web's status word, for the row's spoken description. */
        val status: Status,
        /** Storage of the runner's home filesystem; null when the runner reports none. */
        val disk: Disk? = null,
        /** `1.4/8` — the 1-minute load average, against the core count when it is known. */
        val loadDetail: String? = null,
        /** Compact uptime (`2d 4h`), as the web's sidebar tile says it. */
        val uptimeDetail: String? = null,
        val cpuCount: Int? = null,
    ) {
        /** Anything at all to say under the machine's name. */
        val hasDetail: Boolean get() = label.isNotEmpty() || disk != null || loadDetail != null || uptimeDetail != null
    }

    /**
     * [platform] is the machine's own (`metadata.platform`): Windows has no
     * load average, so the web drops the load line there and so does this.
     */
    fun present(health: MachineHealth?, platform: String? = null): Presentation? {
        if (health == null) return null
        val parts = mutableListOf<String>()
        val tones = mutableListOf<Tone>()
        for ((percent, prefix) in listOfNotNull(
            health.cpuPercent?.let { it to "CPU" },
            health.memoryPercent?.let { it to "Mem" },
        )) {
            parts += "$prefix ${percent.toInt()}%"
            tones += percentTone(percent)
        }
        val load = health.load1m?.takeIf { platform != "win32" }?.let { formatLoad(it, health.cpuCount) }
        if (load != null) tones += loadTone(health.load1m ?: 0.0, health.cpuCount)
        val uptime = health.uptimeSeconds?.let(::formatMachineUptime)
        val disk = presentDisk(health)

        // Nothing measurable: the web still answers, but there is nothing for a
        // phone row to draw, and no tone to colour it with.
        if (parts.isEmpty() && load == null && uptime == null && disk == null) return null

        // Worst tone wins (web `worstTone`); without percents the load is the
        // only capacity signal, and the disk never drives this one.
        val overall = tones.maxByOrNull { it.ordinal } ?: Tone.OK
        return Presentation(
            label = parts.joinToString(" · "),
            tone = overall,
            status = statusOf(overall),
            disk = disk,
            loadDetail = load,
            uptimeDetail = uptime,
            cpuCount = health.cpuCount,
        )
    }

    /** Web `percentTone`: ≥ 90 critical, ≥ 75 warn. */
    fun percentTone(percent: Double): Tone = when {
        percent >= 90 -> Tone.CRITICAL
        percent >= 75 -> Tone.WARN
        else -> Tone.OK
    }

    /** Web `loadTone`: the ratio to the core count, ≥ 1.5 critical, ≥ 1 warn. */
    fun loadTone(load1m: Double, cpuCount: Int?): Tone {
        val cores = cpuCount?.takeIf { it > 0 } ?: 1
        val ratio = load1m / cores
        return when {
            ratio >= 1.5 -> Tone.CRITICAL
            ratio >= 1.0 -> Tone.WARN
            else -> Tone.OK
        }
    }

    /** Web `formatLoad`: `1.4/8`, or `1.4` when the runner sent no core count. */
    fun formatLoad(load1m: Double, cpuCount: Int?): String {
        val rounded = String.format(java.util.Locale.ROOT, "%.1f", load1m)
        return if (cpuCount != null && cpuCount > 0) "$rounded/$cpuCount" else rounded
    }

    /** Web `formatMachineUptimeSeconds`: `1h 54m`, `2d 4h`, `5m`, `37s`; null for a nonsensical value. */
    fun formatMachineUptime(totalSeconds: Double): String? {
        if (!totalSeconds.isFinite() || totalSeconds < 0) return null
        val seconds = floor(totalSeconds).toLong()
        val days = seconds / 86_400
        val hours = (seconds % 86_400) / 3_600
        val minutes = (seconds % 3_600) / 60
        return when {
            days > 0 -> "${days}d ${hours}h"
            hours > 0 -> "${hours}h ${minutes}m"
            minutes > 0 -> "${minutes}m"
            else -> "${seconds}s"
        }
    }

    /**
     * Web `formatStorageBytes`: binary units with 0 decimals from 10 up and 1
     * below (`162 GB`, `9.5 GB`), `—` for a non-finite or negative size.
     */
    fun formatStorageBytes(bytes: Double): String {
        if (!bytes.isFinite() || bytes < 0) return "—"
        val units = arrayOf("B", "KB", "MB", "GB", "TB", "PB")
        var value = bytes
        var unit = 0
        while (value >= 1024 && unit < units.size - 1) {
            value /= 1024
            unit += 1
        }
        val digits = if (unit == 0 || value >= 10) 0 else 1
        return String.format(java.util.Locale.ROOT, "%.${digits}f %s", value, units[unit])
    }

    /** The disk reading, when the runner sent one (web `presentDisk`). */
    fun presentDisk(health: MachineHealth): Disk? {
        val total = health.diskTotalBytes ?: return null
        val used = health.diskUsedBytes ?: return null
        if (total <= 0) return null
        val available = health.diskAvailableBytes ?: max(0.0, total - used)
        val denominator = used + available
        val percent = if (denominator > 0) min(100, ceil(used / denominator * 100).toInt()) else 0
        return Disk(
            usedBytes = used,
            totalBytes = total,
            availableBytes = available,
            percent = percent,
            tone = diskTone(percent),
        )
    }

    /** Web's disk thresholds: ≥ 95 critical, ≥ 85 warn (`df` Use%). */
    fun diskTone(percent: Int): Tone = when {
        percent >= 95 -> Tone.CRITICAL
        percent >= 85 -> Tone.WARN
        else -> Tone.OK
    }

    private fun statusOf(tone: Tone): Status = when (tone) {
        Tone.CRITICAL -> Status.HIGH
        Tone.WARN -> Status.ELEVATED
        Tone.OK -> Status.HEALTHY
    }
}

/** The web's `--app-badge-warning-text` slot: one amber across health chips. */
private val HealthWarn = Color(0xFFFF9F0A)

@Composable
internal fun healthToneColor(tone: MachineHealthUi.Tone): Color = when (tone) {
    MachineHealthUi.Tone.OK -> MaterialTheme.colorScheme.onSurfaceVariant
    MachineHealthUi.Tone.WARN -> HealthWarn
    MachineHealthUi.Tone.CRITICAL -> MaterialTheme.colorScheme.error
}