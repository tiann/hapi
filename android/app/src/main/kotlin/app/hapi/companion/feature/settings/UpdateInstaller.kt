package app.hapi.companion.feature.settings

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.Settings
import androidx.core.content.FileProvider
import java.io.File

/**
 * Handing a downloaded APK to Android's own installer — the last step of the
 * update flow, and the only one this app cannot do itself.
 *
 * The file goes out as a `content://` URI from this app's update [FileProvider]
 * (`cache/updates/`, authority `${applicationId}.updates`) with a read grant
 * for the installer only: a `file://` URI would be refused outright since
 * targetSdk 24. Two things can stop the handoff before the installer draws, and
 * both are answered rather than swallowed: the device has this app's "install
 * unknown apps" switch off ([InstallLaunch.UnknownSourcesBlocked], the page
 * offers the system screen that turns it on), or no activity claims the
 * package-archive type at all ([InstallLaunch.NoInstaller]).
 */

/** Where the package-archive type lives; the installer is what claims it. */
const val APK_MIME_TYPE: String = "application/vnd.android.package-archive"

/** How the handoff ended, as the page has to draw it. */
sealed interface InstallLaunch {
    /** The system installer opened; whether the user goes through with it is theirs to decide. */
    data object Started : InstallLaunch

    /** This app may not install packages yet — "unknown sources" is off for it. */
    data object UnknownSourcesBlocked : InstallLaunch

    /** Nothing on this device can install a package. */
    data object NoInstaller : InstallLaunch
}

/** The two system interactions the update panel needs. */
interface UpdateInstaller {
    /** Hands [apk] to the system installer. */
    fun install(apk: File): InstallLaunch

    /**
     * Opens this app's "install unknown apps" screen; false when the device has
     * no such screen (an OEM build without the permission page).
     */
    fun openUnknownSourcesSettings(): Boolean
}

/** The real one: [FileProvider] grant out, package manager answer back. */
class SystemUpdateInstaller(private val context: Context) : UpdateInstaller {

    override fun install(apk: File): InstallLaunch {
        // API 26+ (minSdk): the per-app switch that `REQUEST_INSTALL_PACKAGES` gates.
        if (!context.packageManager.canRequestPackageInstalls()) return InstallLaunch.UnknownSourcesBlocked
        val uri = try {
            FileProvider.getUriForFile(context, authority(), apk)
        } catch (_: IllegalArgumentException) {
            // The file is outside the provider's paths — nothing installable to hand over.
            return InstallLaunch.NoInstaller
        }
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, APK_MIME_TYPE)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        return try {
            context.startActivity(intent)
            InstallLaunch.Started
        } catch (_: ActivityNotFoundException) {
            InstallLaunch.NoInstaller
        } catch (_: SecurityException) {
            InstallLaunch.NoInstaller
        }
    }

    override fun openUnknownSourcesSettings(): Boolean {
        val intent = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${context.packageName}"))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        return try {
            context.startActivity(intent)
            true
        } catch (_: ActivityNotFoundException) {
            false
        } catch (_: SecurityException) {
            false
        }
    }

    /** The provider declared in the manifest for `cache/updates/`. */
    private fun authority(): String = "${context.packageName}.updates"
}
