package app.hapi.companion.feature.files

import androidx.compose.runtime.Immutable
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.emptyPreferences
import androidx.datastore.preferences.core.stringPreferencesKey
import java.io.IOException
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * Identity of an in-flight download that must survive process recreation.
 * Bytes are never stored in DataStore; recovery re-fetches the same lossless
 * `readSessionFile` payload on the recreated ViewModel.
 */
@Immutable
data class PendingDownloadRequest(
    /** Session-root-relative path of the file being downloaded. */
    val path: String,
    /** Suggested save name (the SAF picker's `EXTRA_TITLE`). */
    val fileName: String,
    /**
     * True once the SAF `CreateDocument` picker has been launched for this
     * request. A recreated process must then NOT launch another picker: the
     * system redelivers the outstanding picker's result to the restored
     * launcher, so the screen only has to re-fetch the bytes and wait for it.
     */
    val pickerLaunched: Boolean = false,
)

/**
 * Persists pending file downloads across process recreation for both download
 * entry points (directory rows in [FilesScreen] and the single-file viewer in
 * [FileViewerScreen]).
 *
 * Each surface records its request before launching the SAF picker and clears
 * it once the save completes, is cancelled, or reports a fetch failure. Keys
 * carry an opaque owner string (`"files:$hub:$session"` or
 * `"viewer:$hub:$session:$path"`) so concurrent screens never collide. Corrupt
 * payloads degrade to no pending download.
 */
class PendingDownloadPrefs(private val dataStore: DataStore<Preferences>) {

    fun pendingDownload(owner: String): Flow<PendingDownloadRequest?> = dataStore.data
        .catch { error -> if (error is IOException) emit(emptyPreferences()) else throw error }
        .map { prefs -> decode(prefs[key(owner)]) }
        .distinctUntilChanged()

    suspend fun setPendingDownload(owner: String, request: PendingDownloadRequest?) {
        dataStore.edit { prefs ->
            if (request == null) prefs.remove(key(owner)) else prefs[key(owner)] = encode(request)
        }
    }

    private fun key(owner: String): Preferences.Key<String> = stringPreferencesKey("pending_download:$owner")

    companion object {
        fun encode(request: PendingDownloadRequest): String = JsonObject(
            buildMap {
                put("path", JsonPrimitive(request.path))
                put("fileName", JsonPrimitive(request.fileName))
                // Only persisted when true so the payload stays minimal and the
                // pre-existing (two-field) encoding still decodes.
                if (request.pickerLaunched) put("pickerLaunched", JsonPrimitive(true))
            },
        ).toString()

        /** Non-object or non-string payloads degrade to no pending download. */
        fun decode(raw: String?): PendingDownloadRequest? {
            if (raw == null) return null
            val element = try {
                Json.parseToJsonElement(raw)
            } catch (_: Exception) {
                return null
            }
            if (element !is JsonObject) return null
            val path = element["path"]
            val fileName = element["fileName"]
            if (path !is JsonPrimitive || !path.isString || path.content.isEmpty()) return null
            if (fileName !is JsonPrimitive || !fileName.isString || fileName.content.isEmpty()) return null
            val pickerLaunched = (element["pickerLaunched"] as? JsonPrimitive)?.content?.toBooleanStrictOrNull() ?: false
            return PendingDownloadRequest(path.content, fileName.content, pickerLaunched)
        }
    }
}
