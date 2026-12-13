package app.hapi.data.update

import java.io.File
import java.io.InputStream
import java.security.MessageDigest

/**
 * The `checksums.sha256` side of a release: the same file `sha256sum hapi-*`
 * writes in the fork's release job, read by the client before an APK is handed
 * to the installer.
 *
 * Everything is pure and takes text, so the formats — `sha256sum`'s two spaces,
 * its `*` binary marker, a `./` prefix, CRLF, a hostile short digest — are
 * pinned by JVM tests rather than discovered on a phone.
 */

/** A digest line: 64 hex digits, then `sha256sum`'s spacing and optional `*` marker, then a name. */
private val CHECKSUM_LINE = Regex("^([0-9a-fA-F]{64})\\s+[*]?(.+)$")

/**
 * Parses a checksums file into file-name → lowercase digest.
 *
 * Names are reduced to their base name (a `./` prefix, or a path as a hostile
 * file could write it, resolves to the name a download is saved under) and
 * lines that are not a 64-hex digest followed by a name are ignored — an
 * unparseable line means "nothing published", never "matches anything".
 */
fun parseChecksums(text: String): Map<String, String> {
    val digests = LinkedHashMap<String, String>()
    text.lineSequence().forEach { raw ->
        val line = raw.trim().removePrefix("\uFEFF").trim()
        if (line.isEmpty() || line.startsWith("#")) return@forEach
        val match = CHECKSUM_LINE.matchEntire(line) ?: return@forEach
        val digest = match.groupValues[1].lowercase()
        val name = normalizeChecksumName(match.groupValues[2])
        if (name.isEmpty()) return@forEach
        digests[name] = digest
    }
    return digests
}

/**
 * The digest published for [fileName], or null when the file lists none.
 *
 * A case-insensitive second pass exists because a re-uploaded asset may be
 * published with its name cased differently; it still requires the digest to be
 * the one line that names this file.
 */
fun publishedChecksum(text: String, fileName: String): String? {
    val digests = parseChecksums(text)
    val name = normalizeChecksumName(fileName)
    digests[name]?.let { return it }
    return digests.entries.firstOrNull { it.key.equals(name, ignoreCase = true) }?.value
}

/** Base name of a checksum entry or of a download: no path survives this. */
internal fun normalizeChecksumName(name: String): String =
    name.trim().replace('\\', '/').substringAfterLast('/').trim()

/** The file's SHA-256 as lowercase hex. */
fun sha256Hex(file: File): String {
    val digest = MessageDigest.getInstance("SHA-256")
    file.inputStream().use { input -> digest.updateFrom(input) }
    return digest.digest().toHex()
}

/** Feeds a whole stream into the digest (the download path updates it as bytes arrive). */
internal fun MessageDigest.updateFrom(input: InputStream) {
    val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
    while (true) {
        val read = input.read(buffer)
        if (read < 0) break
        update(buffer, 0, read)
    }
}

/** Lowercase hex of a digest, the spelling `sha256sum` publishes. */
internal fun ByteArray.toHex(): String {
    val hex = StringBuilder(size * 2)
    for (byte in this) {
        val value = byte.toInt() and 0xFF
        hex.append(HEX_DIGITS[value ushr 4]).append(HEX_DIGITS[value and 0x0F])
    }
    return hex.toString()
}

private const val HEX_DIGITS = "0123456789abcdef"
