package app.hapi.companion.feature.settings

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import app.hapi.companion.BuildConfig
import app.hapi.companion.R
import app.hapi.companion.di.LocalAppGraph
import app.hapi.companion.di.localizedForAppLanguage
import app.hapi.companion.ui.components.HapiToastWords
import app.hapi.companion.ui.components.LocalHapiToasts
import app.hapi.companion.ui.components.PrivacyPolicyLink
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.protocol.wire.SUPPORTED_PROTOCOL_VERSION
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.time.LocalDate
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** The in-app Settings → About destination; transfers use Android's document picker. */
@Composable
internal fun SettingsAboutScreen(gateway: SettingsBackupGateway, onBack: () -> Unit) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val toasts = LocalHapiToasts.current
    var busy by remember { mutableStateOf(false) }
    var error by rememberSaveable { mutableStateOf<Int?>(null) }
    // The hub's own build, as its `/health` names it (P6s): asked once per entry through the bare pre-pairing client,
    // so the row says what the hub is rather than what this app is (2026-12-11 audit, D8).
    val graph = LocalAppGraph.current
    val hubUrl = graph.hubRegistry.activeHubUrl
    val about = remember(hubUrl) {
        SettingsAboutViewModel(
            fetchHealth = {
                val url = hubUrl ?: error("no active hub")
                graph.pairingClientFactory.create(url).health()
            },
            scope = scope,
        )
    }
    LaunchedEffect(about) { about.load() }
    val hubBuild by about.hubBuild.collectAsState()

    // The updater talks to the fork's public release feed, not to the hub: no
    // pairing needed, and asking is the user's own tap (About → App updates).
    val updates = remember(hubUrl) {
        UpdateCheckViewModel(
            currentVersionCode = BuildConfig.VERSION_CODE,
            currentVersionName = BuildConfig.VERSION_NAME,
            scope = scope,
            check = { graph.updateChecker.check() },
            download = { update, onProgress -> graph.updateDownloader.download(update, onProgress) },
            install = { apk -> graph.updateInstaller.install(apk) },
        )
    }
    val updateState by updates.state.collectAsState()

    val export = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("application/json")) { uri ->
        if (uri == null) return@rememberLauncherForActivityResult
        busy = true
        scope.launch {
            try {
                withContext(Dispatchers.IO) {
                    val payload = gateway.exportJson().toByteArray(Charsets.UTF_8)
                    require(payload.size <= MAX_SETTINGS_BACKUP_BYTES)
                    checkNotNull(context.contentResolver.openOutputStream(uri, "wt")).use { it.write(payload) }
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                error = R.string.settings_about_backup_export_error
            } finally {
                busy = false
            }
        }
    }
    val importBackup = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri == null) return@rememberLauncherForActivityResult
        busy = true
        scope.launch {
            try {
                val committed = withContext(Dispatchers.IO) {
                    val raw = checkNotNull(context.contentResolver.openInputStream(uri)).use { it.readSettingsBackup() }
                    gateway.importJson(raw)
                }
                // The generation is already durable. The activity applies/acknowledges it even
                // if the locale switch recreates this screen or the import coroutine is cancelled.
                val localized = context.localizedForAppLanguage(committed.language)
                toasts.show(HapiToastWords(title = localized.getString(R.string.settings_about_backup_imported)))
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                error = R.string.settings_about_backup_import_error
            } finally {
                busy = false
            }
        }
    }
    SettingsAboutContent(
        onBack = onBack,
        busy = busy,
        error = error,
        hubBuild = hubBuild,
        update = if (BuildConfig.BUILD_TYPE == "candidate") null else UpdatePanel(
            state = updateState,
            currentVersion = updates.currentVersion,
            onCheck = updates::checkForUpdate,
            onDownload = updates::downloadUpdate,
            onInstall = updates::installUpdate,
            onRetry = updates::retry,
            onOpenInstallSettings = { graph.updateInstaller.openUnknownSourcesSettings() },
        ),
        onExportBackup = {
            error = null
            try {
                export.launch("hapi-settings-${LocalDate.now()}.json")
            } catch (_: Exception) {
                error = R.string.settings_about_backup_export_error
            }
        },
        onImportBackup = {
            error = null
            try {
                importBackup.launch(arrayOf("application/json", "*/*"))
            } catch (_: Exception) {
                error = R.string.settings_about_backup_import_error
            }
        },
    )
}

@Composable
internal fun SettingsAboutContent(
    onBack: () -> Unit,
    onExportBackup: () -> Unit,
    onImportBackup: () -> Unit,
    busy: Boolean = false,
    error: Int? = null,
    /** What `/health` said the hub is; [AboutHubBuild.Unknown] draws the stand-in rather than the app's own version. */
    hubBuild: AboutHubBuild = AboutHubBuild.Unknown,
    /** The "check for update" card; null leaves it out (a preview or a test that is only about transfers). */
    update: UpdatePanel? = null,
) {
    SettingsPage(
        title = stringResource(R.string.settings_section_about),
        description = stringResource(R.string.settings_category_about_summary),
        onBack = onBack,
    ) {
        SettingsSection(title = null) {
            SettingsWebsiteRow()
            SettingsDivider()
            SettingsRow(label = stringResource(R.string.settings_app_version), value = BuildConfig.VERSION_NAME)
            SettingsDivider()
            // The hub is its own program: its build is what its `/health` names, and the row says so rather than
            // repeating the app's version under a different label (P6s).
            SettingsRow(
                label = stringResource(R.string.settings_about_hub_build),
                value = hubBuildValue(hubBuild) ?: stringResource(R.string.settings_value_missing),
                modifier = Modifier.testTag("settings-about-hub-build"),
            )
            SettingsDivider()
            SettingsRow(label = stringResource(R.string.settings_protocol_version), value = SUPPORTED_PROTOCOL_VERSION.toString())
            SettingsDivider()
            PrivacyPolicyLink()
        }
        // The app's own upgrade path: the fork publishes APKs to a public release
        // feed, and this build compares their version code with its own.
        if (update != null) SettingsUpdateSection(update)
        SettingsSection(title = null) {
            SettingsRow(
                label = stringResource(R.string.settings_about_backup_title),
                description = stringResource(R.string.settings_about_backup_description),
            )
            Row(Modifier.padding(start = 12.dp, end = 12.dp, bottom = 12.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                SettingsFilledButton(stringResource(R.string.settings_about_backup_export), onExportBackup, Modifier.testTag("settings-backup-export"), enabled = !busy)
                SettingsFilledButton(stringResource(R.string.settings_about_backup_import), onImportBackup, Modifier.testTag("settings-backup-import"), enabled = !busy)
            }
            if (error != null) {
                Text(
                    text = stringResource(error),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.error,
                    modifier = Modifier.padding(start = 12.dp, end = 12.dp, bottom = 12.dp).testTag(
                        if (error == R.string.settings_about_backup_export_error) "settings-backup-export-error" else "settings-backup-import-error",
                    ),
                )
            }
        }
    }
}

@Composable
internal fun SettingsWebsiteRow() {
    val uriHandler = LocalUriHandler.current
    SettingsRow(
        label = stringResource(R.string.settings_about_website),
        trailing = { Text("hapi.run", color = MaterialTheme.hapiTokens.link) },
        onClick = { runCatching { uriHandler.openUri("https://hapi.run") } },
        modifier = Modifier.testTag("settings-about-website"),
    )
}

/** Bound reads up front, including providers that don't report a document size. */
private fun InputStream.readSettingsBackup(): String {
    val bytes = ByteArrayOutputStream()
    val buffer = ByteArray(8192)
    while (true) {
        val size = read(buffer)
        if (size < 0) break
        require(size <= MAX_SETTINGS_BACKUP_BYTES - bytes.size()) { "HAPI settings file is too large" }
        bytes.write(buffer, 0, size)
    }
    return bytes.toByteArray().decodeToString(throwOnInvalidSequence = true)
}
