package app.hapi.companion.feature.chat.voice

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioManager
import androidx.annotation.RequiresApi
import android.os.Build

/**
 * The `AudioManager` surface the voice call drives: one call-shaped route in,
 * the previous one out (P6d). Named so the enter/restore handshake is
 * JVM-testable without an audio HAL ([AndroidVoiceAudioSystem] is the device
 * side; tests script the calls).
 */
internal interface VoiceAudioSystem {
    /**
     * Claims `AUDIOFOCUS_GAIN_TRANSIENT` for a call-shaped stream. False when
     * someone else owns audio (an ongoing call, another app mid-playback), in
     * which case the caller must not open the mic. [onLoss] fires when the
     * claim is revoked later.
     */
    fun requestVoiceFocus(onLoss: () -> Unit): Boolean

    fun abandonVoiceFocus()

    fun currentMode(): Int

    fun setMode(mode: Int)

    /**
     * Routes the communication stream to the built-in speaker (loudspeaker by
     * default, not the earpiece). False when the device exposes no speaker,
     * leaving the caller to unwind.
     */
    fun useBuiltinSpeaker(): Boolean

    /** Undoes [useBuiltinSpeaker] — the pre-call route is back in force. */
    fun clearBuiltinSpeaker()
}

/**
 * A voice call's audio route (web `useVoiceCall`'s audio bootstrap): while the
 * session is live the app is in `MODE_IN_COMMUNICATION` with the communication
 * device pinned to the loudspeaker and holds transient audio focus; leaving the
 * call puts the mode, the device and the focus back exactly as they were.
 *
 * [activate] and [deactivate] are idempotent and safe from any thread — a
 * lost focus arrives on the framework's listener thread and ends up calling
 * back into [deactivate] through the session's stop.
 */
internal class VoiceAudioRoute(
    private val system: VoiceAudioSystem,
    private val onFocusLost: () -> Unit,
) {
    private val lock = Any()
    private var previousMode: Int? = null
    private var active = false

    val isActive: Boolean
        get() = synchronized(lock) { active }

    /**
     * Focus, then mode, then device — each step undoing the ones before it when
     * it fails, so a refusal never leaves the app holding half a route.
     */
    fun activate(): Boolean {
        synchronized(lock) { if (active) return true }
        if (!system.requestVoiceFocus { handleFocusLoss() }) return false
        synchronized(lock) {
            if (active) return true
            val mode = system.currentMode()
            system.setMode(AudioManager.MODE_IN_COMMUNICATION)
            if (!system.useBuiltinSpeaker()) {
                system.setMode(mode)
                system.abandonVoiceFocus()
                return false
            }
            previousMode = mode
            active = true
            return true
        }
    }

    fun deactivate() {
        synchronized(lock) {
            if (!active) return
            active = false
            system.clearBuiltinSpeaker()
            previousMode?.let(system::setMode)
            previousMode = null
            system.abandonVoiceFocus()
        }
    }

    /** Framework thread: only a call that is still live ends on a focus loss. */
    private fun handleFocusLoss() {
        val live = synchronized(lock) { active }
        if (live) onFocusLost()
    }
}

/** [VoiceAudioSystem] over the platform `AudioManager` (API 26+; device routing differs below 31). */
internal class AndroidVoiceAudioSystem(context: Context) : VoiceAudioSystem {
    private val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager

    private val focusLock = Any()
    private var focusRequest: AudioFocusRequest? = null
    private var previousSpeakerphone: Boolean? = null
    private var previousDevice: AudioDeviceInfo? = null

    override fun requestVoiceFocus(onLoss: () -> Unit): Boolean {
        val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
            .setAudioAttributes(
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build(),
            )
            // A call does not duck: any loss ends it (the session stops and the mic closes).
            .setWillPauseWhenDucked(false)
            .setOnAudioFocusChangeListener { change ->
                when (change) {
                    AudioManager.AUDIOFOCUS_LOSS,
                    AudioManager.AUDIOFOCUS_LOSS_TRANSIENT,
                    AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK,
                    -> onLoss()
                }
            }
            .build()
        synchronized(focusLock) { focusRequest = request }
        return runCatching {
            audioManager.requestAudioFocus(request) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
        }.getOrDefault(false)
    }

    override fun abandonVoiceFocus() {
        val request = synchronized(focusLock) {
            focusRequest.also { focusRequest = null }
        } ?: return
        runCatching { audioManager.abandonAudioFocusRequest(request) }
    }

    override fun currentMode(): Int = runCatching { audioManager.mode }
        .getOrDefault(AudioManager.MODE_NORMAL)

    override fun setMode(mode: Int) {
        runCatching { audioManager.mode = mode }
    }

    override fun useBuiltinSpeaker(): Boolean = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        useCommunicationDevice()
    } else {
        useSpeakerphoneSwitch()
    }

    override fun clearBuiltinSpeaker() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) restoreCommunicationDevice() else restoreSpeakerphoneSwitch()
    }

    /**
     * API 31+: pin the communication device to the built-in speaker and remember what was there.
     *
     * `@RequiresApi` because the checker reads annotations, not the `SDK_INT` test in the caller: without it the six
     * communication-device calls below read as a minSdk-26 crash waiting to happen, and the only way to silence that
     * would be to delete the guard-and-annotation pair that makes them safe (2026-12-12, the android gate's first run).
     */
    @RequiresApi(Build.VERSION_CODES.S)
    private fun useCommunicationDevice(): Boolean {
        val speaker = runCatching {
            audioManager.availableCommunicationDevices.firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER }
        }.getOrNull() ?: return false
        previousDevice = runCatching { audioManager.communicationDevice }.getOrNull()
        return runCatching { audioManager.setCommunicationDevice(speaker) }.isSuccess
    }

    /** API 31+: the device the call found (or the platform default) is in force again. */
    @RequiresApi(Build.VERSION_CODES.S)
    private fun restoreCommunicationDevice() {
        val restore = previousDevice
        previousDevice = null
        runCatching {
            if (restore != null) audioManager.setCommunicationDevice(restore)
            else audioManager.clearCommunicationDevice()
        }
    }

    /** API 26–30: no communication-device API; the speakerphone switch is the route in `MODE_IN_COMMUNICATION`. */
    @Suppress("DEPRECATION")
    private fun useSpeakerphoneSwitch(): Boolean {
        previousSpeakerphone = runCatching { audioManager.isSpeakerphoneOn }.getOrDefault(false)
        return runCatching { audioManager.setSpeakerphoneOn(true) }.isSuccess
    }

    @Suppress("DEPRECATION")
    private fun restoreSpeakerphoneSwitch() {
        val restore = previousSpeakerphone
        previousSpeakerphone = null
        if (restore != null) runCatching { audioManager.setSpeakerphoneOn(restore) }
    }
}
