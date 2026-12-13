package app.hapi.data.update

/**
 * The naming rules of the distribution release feed — the only thing that ties
 * a GitHub release to "is this newer than the build I am running".
 *
 * The fork publishes into `miuiadmin/berry-hapi-android` with tags shaped
 * `v0.0.1-v29.268-stack` and assets shaped
 * `berry-hapi-android-0.0.1-v29.268-stack-3284.apk`: the trailing integer of an
 * asset's file name *is* the APK's `versionCode`, which is what makes an
 * upgrade decidable without downloading anything. Everything here is pure, so
 * the shapes (including the hostile ones) are pinned by plain JVM tests.
 */

/** The suffix an installable release asset has to carry. */
private const val APK_SUFFIX = ".apk"

/** The asset the fork publishes next to the APK (`sha256sum hapi-*` output). */
const val CHECKSUMS_ASSET_NAME: String = "checksums.sha256"

/**
 * The version a release tag names, as the app prints it: the tag without the
 * `v` prefix GitHub's `tag_name` carries (`v0.0.1-v29.268-stack` →
 * `0.0.1-v29.268-stack`). A tag that is nothing but a prefix is returned as it
 * came rather than as an empty string.
 */
fun releaseVersionName(tagName: String): String {
    val tag = tagName.trim()
    val stripped = tag.removePrefix("v").removePrefix("V")
    return stripped.ifEmpty { tag }
}

/**
 * The version code an APK asset name ends with, or null when the name does not
 * end in one.
 *
 * The rule is deliberately narrow, because the name is attacker-adjacent data
 * (it is whatever the release was uploaded with): the whole name must end in
 * `.apk` (any case), the base name must carry a `-` before a purely ASCII-digit
 * tail, the tail must fit in an `Int`, and it must be positive — so `…-3284.apk`
 * is 3284 while `…-3284.apk.exe`, `…-99999999999.apk`, `…-٣٢٨٤.apk` (non-ASCII
 * digits), `…-32 84.apk` and a name with no code at all are all "unknown", not
 * some guess. A name that leads anywhere but a plain file (`/`, `\`, NUL) is
 * refused outright rather than trimmed into something installable-looking.
 */
fun apkVersionCode(fileName: String): Int? {
    val name = fileName.trim()
    if (name.isEmpty() || name.length > MAX_ASSET_NAME_LENGTH) return null
    if (name.any { it.code < 0x20 || it == '/' || it == '\\' }) return null
    if (!name.endsWith(APK_SUFFIX, ignoreCase = true)) return null
    val base = name.dropLast(APK_SUFFIX.length)
    if (!base.contains('-')) return null
    val tail = base.substringAfterLast('-')
    if (tail.isEmpty() || tail.length > MAX_VERSION_CODE_DIGITS) return null
    if (!tail.all { it in '0'..'9' }) return null
    val code = tail.toIntOrNull() ?: return null
    return code.takeIf { it > 0 }
}

/** Whether [candidate] is the later build. An install never moves backwards. */
fun isNewerVersion(candidate: Int, current: Int): Boolean = candidate > current

/** The apk asset of a release whose name yielded the version code, or null. */
internal fun LatestRelease.installableApk(): Pair<ReleaseAsset, Int>? =
    assets
        .mapNotNull { asset -> apkVersionCode(asset.name)?.let { code -> asset to code } }
        // Two assets naming the same code (a re-upload) must not make the answer order-dependent.
        .maxByOrNull { it.second }

/** The release's checksums asset, if the release published one. */
internal fun LatestRelease.checksumsAsset(): ReleaseAsset? =
    assets.firstOrNull { it.name.trim().equals(CHECKSUMS_ASSET_NAME, ignoreCase = true) }

/** `2147483647` is the largest `Int`; a tail longer than this cannot be one. */
private const val MAX_VERSION_CODE_DIGITS = 9

/** Long enough for any real asset name, short enough to refuse a padded one. */
private const val MAX_ASSET_NAME_LENGTH = 200
