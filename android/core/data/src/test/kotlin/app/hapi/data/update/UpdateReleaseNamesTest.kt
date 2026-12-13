package app.hapi.data.update

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/**
 * The naming rules the update check rests on. The release tag and the asset
 * name are the only two strings that decide "is this newer", so every shape the
 * fork publishes — and every shape an attacker could publish instead — is
 * pinned here rather than on a phone.
 */
class UpdateReleaseNamesTest {

    private val realAsset = "berry-hapi-android-0.0.1-v29.268-stack-3284.apk"

    @Test
    fun `the asset name's trailing integer is the version code`() {
        assertEquals(3284, apkVersionCode(realAsset))
    }

    @Test
    fun `the tag drops a single leading v`() {
        assertEquals("0.0.1-v29.268-stack", releaseVersionName("v0.0.1-v29.268-stack"))
        assertEquals("0.0.1", releaseVersionName("V0.0.1"))
        // A tag that is only a prefix is returned as it came, never as "".
        assertEquals("v", releaseVersionName("v"))
    }

    @Test
    fun `an older build's asset name keeps its own code`() {
        assertEquals(3270, apkVersionCode("berry-hapi-android-0.0.1-v29.266-stack-3270.apk"))
    }

    @Test
    fun `the same build's asset name parses to the same code`() {
        assertEquals(3284, apkVersionCode("berry-hapi-android-0.0.1-v29.268-stack-3284.APK"))
    }

    @Test
    fun `a newer build's asset name parses to a later code`() {
        assertEquals(3285, apkVersionCode("berry-hapi-android-0.0.2-v29.269-stack-3285.apk"))
    }

    @Test
    fun `hostile asset names yield no version code at all`() {
        val hostile = listOf(
            // No trailing code.
            "berry-hapi-android-0.0.1.apk",
            "berry-hapi-android.apk",
            // Not an APK at all, however it is dressed up.
            "berry-hapi-android-3284.apk.exe",
            "berry-hapi-android-3284.zip",
            "berry-hapi-android-3284.apk/../evil",
            // Overflows an Int; too long to be a real code.
            "berry-hapi-android-99999999999.apk",
            // Not ASCII digits (Arabic-Indic).
            "berry-hapi-android-٣٢٨٤.apk",
            // A space inside the code, a signed number, a zero/negative code.
            "berry-hapi-android-32 84.apk",
            "berry-hapi-android-+3284.apk",
            "berry-hapi-android--0.apk",
            "berry-hapi-android-00000.apk",
            // A path, not a file name.
            "../../updates/berry-hapi-android-3284.apk",
            // Control characters.
            "berry-hapi-android-3284\u0000.apk",
            "",
            "   ",
        )
        hostile.forEach { name ->
            assertNull(apkVersionCode(name), "expected no version code for \"$name\"")
        }
    }

    @Test
    fun `only a strictly later code is an update`() {
        assertEquals(false, isNewerVersion(candidate = 3284, current = 3284))
        assertEquals(false, isNewerVersion(candidate = 3270, current = 3284))
        assertEquals(true, isNewerVersion(candidate = 3285, current = 3284))
    }

    @Test
    fun `the checksums asset is found whatever its case`() {
        val release = LatestRelease(
            tagName = "v0.0.1-v29.268-stack",
            notes = "",
            assets = listOf(
                ReleaseAsset("berry-hapi-android-0.0.1-v29.268-stack-3284.apk", "https://example.test/a.apk", 10),
                ReleaseAsset("Checksums.SHA256", "https://example.test/c", 61),
            ),
        )
        assertEquals("https://example.test/c", release.checksumsAsset()?.url)
    }

    @Test
    fun `two assets naming the same code resolve to the later one, not the last one listed`() {
        val release = LatestRelease(
            tagName = "v1",
            notes = "",
            assets = listOf(
                ReleaseAsset("app-3270.apk", "https://example.test/old.apk", 1),
                ReleaseAsset("app-3284.apk", "https://example.test/new.apk", 2),
                ReleaseAsset("app-notes.apk", "https://example.test/notes.apk", 3),
            ),
        )
        assertEquals(3284, release.installableApk()?.second)
        assertEquals("https://example.test/new.apk", release.installableApk()?.first?.url)
    }
}
