package app.hapi.companion

import android.app.Application
import android.content.ComponentCallbacks2
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner
import androidx.work.Configuration
import app.hapi.companion.di.AppGraph
import app.hapi.companion.di.HapiWorkerFactory
import app.hapi.companion.fcm.NotificationChannels
import kotlinx.coroutines.launch

/**
 * Owns the process-singleton [AppGraph]. Compose reads it through
 * [app.hapi.companion.di.LocalAppGraph]; non-Compose entry points (FCM
 * service, WorkManager workers) reach it via `(context.applicationContext as
 * HapiApp).appGraph`.
 *
 * Also bridges [ProcessLifecycleOwner] into the graph (B-M3ab): foreground /
 * background drives `SseEngine.setLifecycleForeground` (retry deferral,
 * stale-socket rebuild on resume) and `POST /api/visibility` reporting so the
 * hub can suppress redundant push while the app is visibly connected.
 *
 * Push (B-M4a): notification channels are created here so they exist before
 * the first FCM message, and WorkManager is switched to on-demand
 * initialization (manifest removes the default initializer) with
 * [HapiWorkerFactory] — the push workers need [AppGraph], which this class
 * guarantees exists first even when WorkManager cold-starts the process.
 *
 * P6b: the channels' names follow the app language, so once at cold start (in
 * the system language, before the stored choice has been read) and again on
 * every change to [AppGraph.appLanguage] — the same choice MainActivity applies
 * through per-app locales, which never retargets this application context below
 * API 33.
 *
 * Persistence (2026-12-12 audit, A): both halves of "the process may not get another turn" flush the
 * hub's snapshots — `onStop` (via [AppGraph.setForeground] → `HubGraph.setLifecycleForeground`) and
 * the low-memory callbacks below, where a swipe is not even needed for the process to be reaped. The
 * summary list's `sessions.json` sits on a 500 ms debounce, so without this the list came back as it
 * was *before* the last state change; iOS has flushed from `enterBackground()` all along.
 */
class HapiApp : Application(), Configuration.Provider {

    lateinit var appGraph: AppGraph
        private set

    override fun onCreate() {
        super.onCreate()
        appGraph = AppGraph(this)
        appGraph.start()
        NotificationChannels.ensureCreated(this)
        appGraph.scope.launch {
            appGraph.appLanguage.collect { language -> NotificationChannels.ensureCreated(this@HapiApp, language) }
        }
        ProcessLifecycleOwner.get().lifecycle.addObserver(object : DefaultLifecycleObserver {
            override fun onStart(owner: LifecycleOwner) {
                appGraph.setForeground(true)
            }

            override fun onStop(owner: LifecycleOwner) {
                appGraph.setForeground(false)
            }
        })
    }

    /**
     * Low memory: the process may be reaped before any lifecycle event reaches it, and the snapshots
     * a debounce is holding are exactly what the next cold start would lose. The level is checked
     * ([shouldFlushOnTrimMemory]) so the "running low/critical" family counts — the hidden/background
     * family does too, which is harmless: `onStop` has usually just flushed, so the second call finds
     * nothing pending.
     */
    override fun onTrimMemory(level: Int) {
        super.onTrimMemory(level)
        if (shouldFlushOnTrimMemory(level)) appGraph.flushPersistence()
    }

    /** Pre-API-14 spelling of the same warning; both are delivered on modern Android. */
    override fun onLowMemory() {
        super.onLowMemory()
        appGraph.flushPersistence()
    }

    companion object {
        /**
         * Whether a `ComponentCallbacks2.onTrimMemory` level means "flush now": `TRIM_MEMORY_RUNNING_LOW`
         * and everything above it — `RUNNING_CRITICAL`, `UI_HIDDEN`, and the background/complete family
         * (all of which mean the app is behind something, i.e. the swipe-away risk). `RUNNING_MODERATE`
         * is a hint about memory, not a moment the process is about to go.
         */
        internal fun shouldFlushOnTrimMemory(level: Int): Boolean =
            level >= ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW
    }

    override val workManagerConfiguration: Configuration
        get() = Configuration.Builder()
            .setWorkerFactory(HapiWorkerFactory { appGraph })
            .build()
}
