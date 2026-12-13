package app.hapi.companion.feature.settings

import android.app.NotificationManager
import android.content.Context
import androidx.annotation.StringRes
import androidx.core.app.NotificationManagerCompat
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.emptyPreferences
import app.hapi.companion.R
import app.hapi.companion.fcm.NotificationChannels
import app.hapi.data.push.PushPayload
import java.io.IOException
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * The local push switch (web `hapi.push.disabled` in localStorage, read as
 * its inverse): on until the user turns it off. Off closes the registrar's
 * token source (AppGraph), so nothing re-registers this install behind the
 * user's back — not the roster observer, not a rotated FCM token, not the
 * retry worker. A device-local preference of this app; the web keeps it out
 * of its settings transfer, and so does the backup here.
 */
interface PushNotificationPrefs {
    /** True while push is on; emits again on every change. */
    val enabled: Flow<Boolean>

    /** One read for the suspend seams that gate on it (the registrar's token source). */
    suspend fun isEnabled(): Boolean = enabled.first()

    suspend fun setEnabled(enabled: Boolean)

    /**
     * The user asked the OS for notifications from the Settings screen and the
     * permission is still ungranted — the web's `denied` (the fix is the
     * system Settings page, not another request). Persisted, so re-entering the
     * page still says so; a device-local fact like [enabled], so it stays out
     * of the settings backup.
     */
    val permissionRequested: Flow<Boolean>

    suspend fun isPermissionRequested(): Boolean = permissionRequested.first()

    /** Records that request; one-way — the standing only changes with the OS. */
    suspend fun markPermissionRequested()
}

/** Pure-state fake for JVM tests and previews. */
class InMemoryPushNotificationPrefs(initial: Boolean = true, permissionRequested: Boolean = false) : PushNotificationPrefs {
    private val state = MutableStateFlow(initial)
    private val requested = MutableStateFlow(permissionRequested)
    override val enabled: StateFlow<Boolean> = state.asStateFlow()
    override val permissionRequested: StateFlow<Boolean> = requested.asStateFlow()
    override suspend fun setEnabled(enabled: Boolean) {
        state.update { enabled }
    }

    override suspend fun markPermissionRequested() {
        requested.update { true }
    }
}

/** Over the app-wide `hapi_prefs` store; an absent key is on, an unreadable one reads as on. */
class DataStorePushNotificationPrefs(private val dataStore: DataStore<Preferences>) : PushNotificationPrefs {

    override val enabled: Flow<Boolean> = dataStore.data
        .catch { error -> if (error is IOException) emit(emptyPreferences()) else throw error }
        .map { it[ENABLED_KEY] ?: true }
        .distinctUntilChanged()

    override suspend fun setEnabled(enabled: Boolean) {
        dataStore.edit { prefs ->
            if (enabled) prefs.remove(ENABLED_KEY) else prefs[ENABLED_KEY] = false
        }
    }

    override val permissionRequested: Flow<Boolean> = dataStore.data
        .catch { error -> if (error is IOException) emit(emptyPreferences()) else throw error }
        .map { it[PERMISSION_REQUESTED_KEY] ?: false }
        .distinctUntilChanged()

    override suspend fun markPermissionRequested() {
        dataStore.edit { prefs -> prefs[PERMISSION_REQUESTED_KEY] = true }
    }

    companion object {
        val ENABLED_KEY: Preferences.Key<Boolean> = booleanPreferencesKey("push_notifications_enabled")

        /** Device-local, like [ENABLED_KEY]: not a `WebSettingsKey`, so the backup never carries it. */
        val PERMISSION_REQUESTED_KEY: Preferences.Key<Boolean> =
            booleanPreferencesKey("push_notification_permission_requested")
    }
}

/** What the OS lets this app show (web `Notification.permission`, as Android has it). */
enum class PushNotificationPermission {
    /** Notifications may be posted. */
    GRANTED,

    /** API 33+: not granted yet — never asked, or declined once and askable again. */
    NOT_GRANTED,

    /** The app's notifications are off in the system (the web's `denied`). */
    DENIED,
}

/**
 * The app's notification standing. The runtime permission is asked first: on
 * API 33+ an ungranted `POST_NOTIFICATIONS` is "not granted" until the user
 * has declined it from this screen (then [pushNotificationNotice] reads it
 * as denied), whatever the OS's app-level toggle reports alongside. Below 33
 * — or once granted — the app-level toggle off is the web's `denied`. A
 * manager that cannot be queried is not evidence of a block.
 */
internal fun pushNotificationPermission(context: Context): PushNotificationPermission {
    if (NotificationChannels.needsNotificationPermission(context)) return PushNotificationPermission.NOT_GRANTED
    val appEnabled = try {
        NotificationManagerCompat.from(context).areNotificationsEnabled()
    } catch (_: RuntimeException) {
        true
    }
    return if (appEnabled) PushNotificationPermission.GRANTED else PushNotificationPermission.DENIED
}

/** The four lines under the web's push switch (`PushNotificationsControl.description`), in its order of precedence. */
enum class PushNotificationNotice { UNSUPPORTED, DENIED, FAILED, DESCRIPTION }

/**
 * Web: unsupported, then denied, then the last failure, else the description.
 * Android has no "asked and declined for good" flag of its own: a request the
 * user made from this screen ([permissionRequested]) that left the permission
 * ungranted reads as denied — the fix is the system Settings page then.
 */
internal fun pushNotificationNotice(
    supported: Boolean,
    permission: PushNotificationPermission,
    permissionRequested: Boolean,
    failed: Boolean,
): PushNotificationNotice = when {
    !supported -> PushNotificationNotice.UNSUPPORTED
    permission == PushNotificationPermission.DENIED -> PushNotificationNotice.DENIED
    permission == PushNotificationPermission.NOT_GRANTED && permissionRequested -> PushNotificationNotice.DENIED
    failed -> PushNotificationNotice.FAILED
    else -> PushNotificationNotice.DESCRIPTION
}

/** What the switch shows and may do (web `checked={isSubscribed} disabled={…}`). */
data class PushNotificationSwitch(
    val checked: Boolean,
    val enabled: Boolean,
)

/** On only while registered (the switch on) and the OS would show the result; off while unsupported, denied or busy. */
internal fun pushNotificationSwitch(
    supported: Boolean,
    permission: PushNotificationPermission,
    registered: Boolean,
    notice: PushNotificationNotice,
    busy: Boolean,
): PushNotificationSwitch = PushNotificationSwitch(
    checked = supported && registered && permission == PushNotificationPermission.GRANTED,
    enabled = supported && notice != PushNotificationNotice.DENIED && !busy,
)

/** What the General page's Notifications section is given — injected, so the page previews without the graph. */
data class PushNotificationsUiState(
    /** Firebase is bound in this build (web `isSupported`). */
    val supported: Boolean = false,
    val permission: PushNotificationPermission = PushNotificationPermission.GRANTED,
    /** The local switch is on (web `isSubscribed`). */
    val registered: Boolean = true,
    val busy: Boolean = false,
    val failed: Boolean = false,
    /** The user asked from this screen; a permission still ungranted reads as denied. */
    val permissionRequested: Boolean = false,
    val channels: List<PushChannelState> = emptyList(),
) {
    val notice: PushNotificationNotice
        get() = pushNotificationNotice(supported, permission, permissionRequested, failed)

    val toggle: PushNotificationSwitch
        get() = pushNotificationSwitch(supported, permission, registered, notice, busy)
}

/**
 * The switch's two moves (web `PushNotificationsControl.change`): on — the
 * gate opens and the device is (re-)registered with every paired hub
 * (`registerHubOnce`); off — unregistered from each while the gate is still
 * open, then the gate closes. The system permission is never touched by a
 * move. One move at a time; a move that throws marks [failed] (web `failed`),
 * and the flag — the source of truth — is what a retry starts from.
 */
class PushNotificationsToggle(
    private val scope: CoroutineScope,
    private val prefs: PushNotificationPrefs,
    private val pairedHubs: () -> List<String>,
    /** `DeviceRegistrar.registerHubOnce`: propagates failures. */
    private val registerHub: suspend (String) -> Unit,
    /** `DeviceRegistrar.unregisterHubOrThrow`: reports failures so the switch can show `failed`. */
    private val unregisterHub: suspend (String) -> Unit,
) {
    private val mutableBusy = MutableStateFlow(false)

    /** A move is out; the switch is disabled meanwhile (web `busy`). */
    val busy: StateFlow<Boolean> = mutableBusy.asStateFlow()

    private val mutableFailed = MutableStateFlow(false)

    /** The last move threw; cleared when the next one starts (web `failed`). */
    val failed: StateFlow<Boolean> = mutableFailed.asStateFlow()

    fun setEnabled(enabled: Boolean) {
        if (!mutableBusy.compareAndSet(false, true)) return
        mutableFailed.value = false
        scope.launch {
            try {
                if (enabled) {
                    // The gate opens first because the registrar's token source
                    // reads it — but the stored truth is only "on" once the
                    // registration went through (web: `setPushNotificationsDisabled(false)`
                    // after `subscribePushNotifications`). A failure rolls it back,
                    // so the switch stays off and one tap retries.
                    prefs.setEnabled(true)
                    try {
                        pairedHubs().forEach { registerHub(it) }
                    } catch (error: Throwable) {
                        // Rolled back even when the move is being cancelled: the
                        // registration never completed, so "on" would be a lie.
                        withContext(NonCancellable) { runCatching { prefs.setEnabled(false) } }
                        throw error
                    }
                } else {
                    // Still gated open, so the unregister can authenticate the DELETE.
                    // A failure is surfaced as `failed` and leaves the switch on:
                    // the hub may still hold this token, so pretending it is off
                    // would be wrong (the message service also gates locally).
                    pairedHubs().forEach { unregisterHub(it) }
                    prefs.setEnabled(false)
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                mutableFailed.value = true
            } finally {
                mutableBusy.value = false
            }
        }
    }
}

/** One of the five push channels as the Notifications section lists it. */
data class PushChannelState(
    val id: String,
    @StringRes val nameRes: Int,
    @StringRes val descriptionRes: Int,
    /** Turned off (importance NONE) in the system settings. */
    val blocked: Boolean,
)

/** The app's five push channels (`NotificationChannels.ensureCreated`) with their names. */
internal val PUSH_CHANNELS: List<Triple<String, Int, Int>> = listOf(
    Triple(PushPayload.CHANNEL_PERMISSION_REQUESTS, R.string.channel_permission_requests, R.string.channel_permission_requests_desc),
    Triple(PushPayload.CHANNEL_INPUT_REQUESTS, R.string.channel_input_requests, R.string.channel_input_requests_desc),
    Triple(PushPayload.CHANNEL_MODEL_ERROR, R.string.channel_model_errors, R.string.channel_model_errors_desc),
    Triple(PushPayload.CHANNEL_READY, R.string.channel_ready, R.string.channel_ready_desc),
    Triple(PushPayload.CHANNEL_OTHER, R.string.channel_other, R.string.channel_other_desc),
)

/** The channels as the system holds them; a channel the OS has not created yet is not blocked. */
internal fun pushChannelStates(context: Context): List<PushChannelState> {
    val manager = context.getSystemService(NotificationManager::class.java)
    return PUSH_CHANNELS.map { (id, nameRes, descriptionRes) ->
        val channel = try {
            manager?.getNotificationChannel(id)
        } catch (_: RuntimeException) {
            null
        }
        PushChannelState(
            id = id,
            nameRes = nameRes,
            descriptionRes = descriptionRes,
            blocked = channel != null && channel.importance == NotificationManager.IMPORTANCE_NONE,
        )
    }
}
