package app.hapi.companion.feature.telemetry

import android.content.Context
import android.content.SharedPreferences
import app.hapi.protocol.wire.TelemetryDeviceWire
import java.util.UUID

/**
 * Once-per-install telemetry device identity (web `getOrCreateDeviceId`, the
 * `hapi:telemetry:device:v1` localStorage twin): a random UUID in plain
 * SharedPreferences — not a credential, not a cross-namespace tracker (the
 * hub stamps namespace/user server-side from the JWT, never from the body).
 */
class TelemetryIdentity(private val prefs: SharedPreferences) {

    fun device(): TelemetryDeviceWire = TelemetryDeviceWire(
        id = id(),
        kind = KIND,
        origin = ORIGIN,
    )

    private fun id(): String {
        val existing = prefs.getString(KEY, null)
        if (!existing.isNullOrEmpty()) return existing
        val generated = UUID.randomUUID().toString()
        prefs.edit().putString(KEY, generated).apply()
        return generated
    }

    private companion object {
        const val PREFS_NAME = "hapi_telemetry"
        const val KEY = "device_id"

        /** Web device kinds: browser/pwa/berry/telegram — Android reports `berry`. */
        const val KIND = "berry"

        /** Web origins: direct/cf-orange/local — the native client is `direct`. */
        const val ORIGIN = "direct"
    }
}

/** Production identity over the app's default shared preferences. */
fun telemetryIdentity(context: Context): TelemetryIdentity =
    TelemetryIdentity(context.getSharedPreferences("hapi_telemetry", Context.MODE_PRIVATE))

/** The client's build label for the batch envelope (web `__APP_VERSION__`). */
fun telemetryAppVersion(context: Context): String = try {
    context.packageManager.getPackageInfo(context.packageName, 0).versionName ?: "unknown"
} catch (_: Exception) {
    "unknown"
}
