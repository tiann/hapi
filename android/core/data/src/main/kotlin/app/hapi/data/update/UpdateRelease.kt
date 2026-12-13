package app.hapi.data.update

/**
 * Why a release check or a download could not answer — a closed set, so the
 * page can say one sentence per reason instead of echoing a stack trace.
 *
 * The four the check distinguishes are the ones a user can act on: no network
 * ([Offline]), GitHub throttling this device ([RateLimited]), a release that
 * publishes nothing installable ([NoApkAsset], [NoRelease]), and an answer that
 * was not the release feed ([MalformedRelease]). Anything else non-2xx keeps
 * its status ([Http]). A download adds the two checksum reasons, which are the
 * ones that must *refuse* rather than install.
 */
sealed interface UpdateFailure {
    /** The request never reached GitHub: no DNS, no route, a timeout, a dropped connection. */
    data object Offline : UpdateFailure

    /** GitHub answered that this device has spent its unauthenticated quota. */
    data object RateLimited : UpdateFailure

    /** The feed answered, and published no release (or only a draft/prerelease). */
    data object NoRelease : UpdateFailure

    /** The release is real, and carries no asset whose name ends in a version code. */
    data object NoApkAsset : UpdateFailure

    /** The feed answered with something that is not a GitHub release object. */
    data object MalformedRelease : UpdateFailure

    /** Any other non-2xx answer, kept as it came. */
    data class Http(val status: Int) : UpdateFailure

    /** A checksums asset exists and lists no digest for the file that was downloaded. */
    data object ChecksumMissing : UpdateFailure

    /** The bytes arrived (or did not) but the cache could not hold the file: a full or unwritable disk. */
    data object Storage : UpdateFailure

    /** The downloaded bytes hash to something the release did not publish. */
    data class ChecksumMismatch(val expected: String, val actual: String) : UpdateFailure
}

/**
 * An [UpdateFailure] as the exception a `suspend` check or download throws —
 * the same shape as `ApiError` for hub calls, so call sites read one way.
 */
class UpdateFailureException(val failure: UpdateFailure) :
    Exception("Update step failed: $failure")

/** One downloadable file of a release. */
data class ReleaseAsset(
    val name: String,
    val url: String,
    val sizeBytes: Long,
)

/** A published release, as the update check reads it. */
data class LatestRelease(
    val tagName: String,
    val notes: String,
    val assets: List<ReleaseAsset>,
)

/** What a release offers before anything is downloaded. */
data class AvailableUpdate(
    /** The release tag, verbatim (`v0.0.1-v29.268-stack`). */
    val tagName: String,
    /** The tag as the page prints it (`0.0.1-v29.268-stack`). */
    val versionName: String,
    /** The version code the asset name ends with — what a comparison is made on. */
    val versionCode: Int,
    /** The release body, verbatim. */
    val notes: String,
    val apk: ReleaseAsset,
    /** The release's `checksums.sha256`, when it published one. */
    val checksums: ReleaseAsset?,
)

/** The answer to "is there a newer build than the one running". */
sealed interface UpdateCheckResult {
    /** The feed's newest release is this build or older. */
    data class UpToDate(val remoteVersionCode: Int, val tagName: String) : UpdateCheckResult

    /** The feed publishes a later build. */
    data class Available(val update: AvailableUpdate) : UpdateCheckResult
}

/**
 * One download's progress: bytes written so far against the total, where the
 * total is the response's `Content-Length` (or the asset's published size) and
 * `-1` where neither is known — an unknown total draws an indeterminate bar
 * rather than a made-up percentage.
 */
data class DownloadProgress(val bytesRead: Long, val totalBytes: Long) {
    val known: Boolean get() = totalBytes > 0

    val fraction: Float
        get() = if (!known) 0f else (bytesRead.toFloat() / totalBytes.toFloat()).coerceIn(0f, 1f)

    val percent: Int get() = (fraction * 100f).toInt()
}
