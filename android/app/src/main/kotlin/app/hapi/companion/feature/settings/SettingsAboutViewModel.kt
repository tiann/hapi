package app.hapi.companion.feature.settings

import app.hapi.protocol.wire.HubHealthResponse
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

/**
 * What the About page says of the hub's build — the native twin of the web's
 * `settings.about.hubBuild` row, which reads the `/health` answer the page it
 * runs in was served by.
 *
 * The app's own version ([app.hapi.companion.BuildConfig.VERSION_NAME]) is a
 * different program's number: a hub is its own binary, and a page that printed
 * the app's version in this row would be answering a question nobody asked
 * (2026-12-11 audit, D8). A hub installed without a build tag names none, and a
 * hub that cannot be reached names none either — the row says so instead of
 * guessing.
 */
sealed interface AboutHubBuild {
    /** Nothing has been asked yet. */
    data object Unknown : AboutHubBuild

    /** The connection is open and the hub has not answered yet. */
    data object Loading : AboutHubBuild

    /** The hub answered: the build it names, or null when it named none (no tag, or a hub from before the field). */
    data class Loaded(val build: String?) : AboutHubBuild

    /** The hub could not be asked: nothing is claimed about its build. */
    data object Failed : AboutHubBuild

    /** The build to print, or null where the page must not invent one. */
    val buildOrNull: String?
        get() = (this as? Loaded)?.build
}

/**
 * The About page's one read of `GET /health`, for the hub build row. Failures
 * are not errors to show: the row's value is what the hub said, and a hub that
 * did not answer has said nothing.
 */
class SettingsAboutViewModel(
    private val fetchHealth: suspend () -> HubHealthResponse,
    private val scope: CoroutineScope,
) {
    private val mutableHubBuild = MutableStateFlow<AboutHubBuild>(AboutHubBuild.Unknown)

    val hubBuild: StateFlow<AboutHubBuild> = mutableHubBuild.asStateFlow()

    /** Asks once per page entry; a page that comes back asks again, because a hub can be swapped under it. */
    fun load() {
        if (mutableHubBuild.value is AboutHubBuild.Loading) return
        mutableHubBuild.value = AboutHubBuild.Loading
        scope.launch {
            val next = try {
                AboutHubBuild.Loaded(fetchHealth().buildName)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                AboutHubBuild.Failed
            }
            mutableHubBuild.value = next
        }
    }
}

/**
 * The About row's value: the hub's own build when it named one, and the page's
 * stand-in where it did not — never the app's version, and never a guess from
 * the protocol number.
 */
internal fun hubBuildValue(build: AboutHubBuild): String? = build.buildOrNull
