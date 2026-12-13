package app.hapi.data.update

import app.hapi.data.api.await
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.security.MessageDigest
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request

/**
 * Fetches a release APK into the app's cache and refuses it when the published
 * checksum disagrees.
 *
 * The digest is computed *while* the bytes are written, so a rejected file never
 * costs a second pass over 40 MB, and a mismatch deletes the partial download
 * before the exception leaves: what a mismatch leaves behind is nothing the
 * installer could be pointed at.
 *
 * The APK lands as `<downloadsDir>/<asset name>` (the name the release itself
 * published, reduced to its base name) via a `.part` file, so a cancelled or
 * failed download never replaces a complete earlier one.
 */
class UpdateDownloader(
    private val client: OkHttpClient,
    private val downloadsDir: File,
    private val userAgent: String,
) {

    /**
     * Downloads [update]'s APK, reporting every buffer written, and returns the
     * finished file.
     *
     * Throws [UpdateFailureException] with [UpdateFailure.ChecksumMismatch] when
     * the release published a digest that the bytes do not hash to, and with
     * [UpdateFailure.ChecksumMissing] when a checksums asset exists but lists no
     * digest for this file — the requirement being that a published checksums
     * file must be matched, never skipped.
     */
    suspend fun download(
        update: AvailableUpdate,
        onProgress: (DownloadProgress) -> Unit = {},
    ): File {
        val fileName = safeDownloadName(update.apk.name)
        if (!downloadsDir.isDirectory && !downloadsDir.mkdirs() && !downloadsDir.isDirectory) {
            throw UpdateFailureException(UpdateFailure.Storage)
        }
        val expected = update.checksums?.let { publishedChecksum(fetchChecksumsText(it), fileName) }
            ?: if (update.checksums != null) throw UpdateFailureException(UpdateFailure.ChecksumMissing) else null
        val part = File(downloadsDir, "$fileName.part")
        try {
            val actual = stream(part, update, onProgress)
            if (expected != null && !actual.equals(expected, ignoreCase = true)) {
                throw UpdateFailureException(UpdateFailure.ChecksumMismatch(expected, actual))
            }
            return promote(part, File(downloadsDir, fileName))
        } catch (failure: Throwable) {
            // Nothing half-written may survive a failed download (a mismatched one included).
            part.delete()
            throw failure
        }
    }

    /** Streams the APK to [part] and answers its SHA-256, lowercase hex. */
    private suspend fun stream(
        part: File,
        update: AvailableUpdate,
        onProgress: (DownloadProgress) -> Unit,
    ): String = withContext(Dispatchers.IO) {
        val request = Request.Builder()
            .url(update.apk.url)
            .header("User-Agent", userAgent)
            .header("Accept", "application/octet-stream")
            .build()
        val response = try {
            client.newCall(request).await()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: IOException) {
            throw UpdateFailureException(UpdateFailure.Offline)
        }
        response.use { response ->
            if (!response.isSuccessful) {
                throw UpdateFailureException(
                    classifyHttpFailure(response.code, response.header("X-RateLimit-Remaining"), ""),
                )
            }
            val body = response.body ?: throw UpdateFailureException(UpdateFailure.NoApkAsset)
            // The published size stands in when the CDN answers without a length.
            val total = body.contentLength().takeIf { it > 0 } ?: update.apk.sizeBytes
            val digest = MessageDigest.getInstance("SHA-256")
            var read = 0L
            onProgress(DownloadProgress(bytesRead = 0L, totalBytes = total))
            try {
                FileOutputStream(part).use { output ->
                    body.byteStream().use { input ->
                        val buffer = ByteArray(DOWNLOAD_BUFFER_BYTES)
                        while (true) {
                            val size = try {
                                input.read(buffer)
                            } catch (cancelled: CancellationException) {
                                throw cancelled
                            } catch (_: IOException) {
                                throw UpdateFailureException(UpdateFailure.Offline)
                            }
                            if (size < 0) break
                            ensureActive()
                            output.write(buffer, 0, size)
                            digest.update(buffer, 0, size)
                            read += size
                            onProgress(DownloadProgress(bytesRead = read, totalBytes = total))
                        }
                    }
                    output.flush()
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: UpdateFailureException) {
                throw failure
            } catch (_: IOException) {
                // A full disk or an unwritable cache: the bytes are not there to verify.
                throw UpdateFailureException(UpdateFailure.Storage)
            }
            digest.digest().toHex()
        }
    }

    /** Moves the finished `.part` over the real name, replacing an earlier download. */
    private fun promote(part: File, target: File): File {
        target.delete()
        if (part.renameTo(target)) return target
        // A rename across a mount that refuses it: copy, then drop the part file.
        try {
            part.copyTo(target, overwrite = true)
        } catch (cancelled: CancellationException) {
            target.delete()
            throw cancelled
        } catch (_: IOException) {
            // A half-copied file must not be left where the installer could be pointed at it.
            target.delete()
            throw UpdateFailureException(UpdateFailure.Storage)
        }
        part.delete()
        return target
    }

    private suspend fun fetchChecksumsText(asset: ReleaseAsset): String {
        val request = Request.Builder()
            .url(asset.url)
            .header("User-Agent", userAgent)
            .header("Accept", "text/plain")
            .build()
        return client.fetchText(request)
    }
}

/**
 * The name a download is written under: the asset's base name, and only if it is
 * actually an APK. This is the one place an attacker-controlled string could
 * become a path, so it is reduced to a base name and then checked, rather than
 * trusted because the release feed said so.
 */
internal fun safeDownloadName(assetName: String): String {
    val base = normalizeChecksumName(assetName)
    val usable = base.isNotEmpty() && base != "." && base != ".." && base.length <= MAX_DOWNLOAD_NAME_LENGTH
    if (!usable || !base.endsWith(".apk", ignoreCase = true)) {
        throw UpdateFailureException(UpdateFailure.NoApkAsset)
    }
    return base
}

/** 64 KiB: one progress emission per buffer is a readable bar, not a churn of state updates. */
private const val DOWNLOAD_BUFFER_BYTES = 64 * 1024

private const val MAX_DOWNLOAD_NAME_LENGTH = 200
