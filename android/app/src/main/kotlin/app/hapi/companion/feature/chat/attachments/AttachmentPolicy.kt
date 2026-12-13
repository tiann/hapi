package app.hapi.companion.feature.chat.attachments

import java.util.Base64

/**
 * Pure sizing/compression policy for composer attachments (B-M3f) — no
 * Android types, so every decision is JVM-testable.
 *
 * Wire contract (`rest.md` uploads): `POST /api/sessions/:id/upload` is
 * JSON + base64 with a hard 50 MB decoded limit. The web sends originals
 * (`attachmentAdapter.ts`); on mobile data that is hostile for camera
 * photos, so images above [IMAGE_COMPRESS_THRESHOLD_BYTES] are downscaled
 * to [MAX_IMAGE_DIMENSION] px and re-encoded as JPEG ([COMPRESS_JPEG_QUALITY])
 * before upload. Non-image files always keep their original bytes, and so do
 * the images whose bytes an animation would be lost from: a GIF, or an
 * animated WebP (P6w, read off the file's own head by [isAnimatedWebp]).
 */
object AttachmentPolicy {

    /** Hub upload ceiling (decoded bytes) — `MAX_UPLOAD_BYTES` on the web. */
    const val MAX_UPLOAD_BYTES: Long = 50L * 1024 * 1024

    /** Images larger than this get downscaled + JPEG-recompressed. */
    const val IMAGE_COMPRESS_THRESHOLD_BYTES: Long = 4L * 1024 * 1024

    /** Longest edge after downscaling. */
    const val MAX_IMAGE_DIMENSION: Int = 2048

    /** JPEG quality for recompressed uploads. */
    const val COMPRESS_JPEG_QUALITY: Int = 85

    /**
     * Longest edge of the thumbnail embedded as `AttachmentMetadata.previewUrl`
     * (a JPEG data URL). The web embeds the full original (≤ 5 MB) there; a
     * small thumb keeps `SendMessageRequest` bodies tiny while still giving
     * every client (web included) something to render in the user bubble.
     */
    const val PREVIEW_MAX_DIMENSION: Int = 512

    /** JPEG quality for the embedded preview thumbnail. */
    const val PREVIEW_JPEG_QUALITY: Int = 80

    /**
     * Heap guard for reading picked content whose provider reports no size:
     * recompressible images may legitimately exceed 50 MB pre-compression,
     * everything else stops at the wire cap (see [readCapFor]).
     */
    const val MAX_IMAGE_SOURCE_BYTES: Long = 192L * 1024 * 1024

    /**
     * Formats that are safe to decode + re-encode as a still JPEG. GIFs are
     * excluded (recompression would drop animation) and SVG/unknown types
     * are not bitmap-decodable — those upload as originals or get rejected.
     *
     * WebP is on the list because most of them *are* stills; an animated one
     * is taken off it per file by [isAnimatedWebp] (P6w) — a flattened
     * animation is worse than a 6 MB upload.
     */
    private val RECOMPRESSIBLE_IMAGE_MIMES = setOf(
        "image/jpeg",
        "image/jpg",
        "image/png",
        "image/webp",
        "image/heic",
        "image/heif",
    )

    /** What the preparer should do with a picked file. */
    sealed interface Plan {
        /** Upload the original bytes untouched. */
        data object KeepOriginal : Plan

        /** Downscale to [MAX_IMAGE_DIMENSION] + JPEG-recompress, then upload. */
        data object CompressImage : Plan

        /** Over the 50 MB wire cap and not recoverable by compression. */
        data object Reject : Plan
    }

    /**
     * Decide the handling for a file of [mimeType] and [sizeBytes].
     *
     * Recompressible images over the threshold are compressed even when the
     * original exceeds 50 MB — downscaling brings any camera photo far under
     * the cap (the post-compression size is re-checked by the preparer).
     *
     * [animatedWebp] (what [isAnimatedWebp] reads off the file's head) takes a
     * WebP off the recompression list: a still JPEG of an animation is not the
     * file the operator picked, so the original bytes go up as they are — and
     * the 50 MB wire cap still decides alone, as it does for a GIF.
     */
    fun planFor(mimeType: String, sizeBytes: Long, animatedWebp: Boolean = false): Plan = when {
        isRecompressibleImageMime(mimeType) && !(animatedWebp && isWebpMime(mimeType)) &&
            sizeBytes > IMAGE_COMPRESS_THRESHOLD_BYTES ->
            Plan.CompressImage
        sizeBytes > MAX_UPLOAD_BYTES -> Plan.Reject
        else -> Plan.KeepOriginal
    }

    /** How many bytes to read at most before giving up on a pick as too large. */
    fun readCapFor(mimeType: String): Long =
        if (isRecompressibleImageMime(mimeType)) MAX_IMAGE_SOURCE_BYTES else MAX_UPLOAD_BYTES

    fun isImageMime(mimeType: String): Boolean = mimeType.startsWith("image/")

    fun isRecompressibleImageMime(mimeType: String): Boolean =
        mimeType.lowercase() in RECOMPRESSIBLE_IMAGE_MIMES

    fun isWebpMime(mimeType: String): Boolean = mimeType.lowercase() == "image/webp"

    /**
     * Whether [head] is the head of an **animated** WebP (P6w): a `RIFF`/`WEBP`
     * container whose first chunk is `VP8X` with the animation flag (bit 1 of
     * the flags byte, offset 20) set, or one that carries an `ANIM`/`ANMF`
     * chunk in its first [ANIMATION_SCAN_BYTES] bytes.
     *
     * Only the first bytes of the file are needed — the preparer reads the
     * whole stream anyway, so this costs a few comparisons and never a decode.
     * Anything that is not a WebP, or a head too short to say, is `false`:
     * the file is then treated as the still it claims to be.
     */
    fun isAnimatedWebp(head: ByteArray): Boolean {
        if (head.size < 12) return false
        if (!head.asciiAt(0, "RIFF") || !head.asciiAt(8, "WEBP")) return false
        if (head.asciiAt(12, "VP8X") && head.size > ANIMATION_FLAGS_OFFSET) {
            val flags = head[ANIMATION_FLAGS_OFFSET].toInt() and 0xFF
            if (flags and VP8X_ANIMATION_FLAG != 0) return true
        }
        val scanTo = minOf(head.size, ANIMATION_SCAN_BYTES)
        for (index in 12 until scanTo - 3) {
            if (head.asciiAt(index, "ANIM") || head.asciiAt(index, "ANMF")) return true
        }
        return false
    }

    /** The bytes of a WebP that may carry an animation chunk, scanned for `ANIM`/`ANMF`. */
    private const val ANIMATION_SCAN_BYTES = 96

    /** Where a `VP8X` chunk puts its flags byte: after the 4-byte chunk size. */
    private const val ANIMATION_FLAGS_OFFSET = 20

    /** `VP8X` flags: bit 1 says the canvas carries frames (the WebP spec's Animation bit). */
    private const val VP8X_ANIMATION_FLAG = 0x02

    private fun ByteArray.asciiAt(offset: Int, text: String): Boolean {
        if (offset < 0 || offset + text.length > size) return false
        for (index in text.indices) {
            if (this[offset + index].toInt() and 0xFF != text[index].code) return false
        }
        return true
    }

    /**
     * Power-of-two `BitmapFactory.Options.inSampleSize` so the decoded bitmap
     * is the smallest one whose longest edge is still ≥ [maxDimension]
     * (exact scaling happens after decode via [scaledDimensions]).
     */
    fun sampleSizeFor(width: Int, height: Int, maxDimension: Int): Int {
        if (width <= 0 || height <= 0) return 1
        var sample = 1
        val longest = maxOf(width, height)
        while (longest / (sample * 2) >= maxDimension) {
            sample *= 2
        }
        return sample
    }

    /** Final (width, height) with the longest edge clamped to [maxDimension]. */
    fun scaledDimensions(width: Int, height: Int, maxDimension: Int): Pair<Int, Int> {
        val longest = maxOf(width, height)
        if (longest <= maxDimension || longest <= 0) return width to height
        val scale = maxDimension.toDouble() / longest
        val w = (width * scale).toInt().coerceAtLeast(1)
        val h = (height * scale).toInt().coerceAtLeast(1)
        return w to h
    }

    /**
     * Recompression re-encodes as JPEG, so the advertised filename swaps its
     * extension to `.jpg` (a `shot.png` upload that is actually JPEG bytes
     * would confuse the agent reading it from disk).
     */
    fun compressedFilename(original: String): String {
        val dot = original.lastIndexOf('.')
        val stem = if (dot > 0) original.substring(0, dot) else original
        return "$stem.jpg"
    }

    /** `data:<mime>;base64,<...>` — the wire `previewUrl` format (web parity). */
    fun dataUrl(mimeType: String, bytes: ByteArray): String =
        "data:$mimeType;base64,${Base64.getEncoder().encodeToString(bytes)}"

    /**
     * The base64 payload of a data URL, or null when [url] is not one.
     * Accepts any `data:*;base64,` head — web previews are `data:image/png`
     * etc., Android-authored ones are always JPEG.
     */
    fun base64FromDataUrl(url: String): String? {
        if (!url.startsWith("data:")) return null
        val comma = url.indexOf(',')
        if (comma < 0) return null
        if (!url.substring(0, comma).endsWith(";base64")) return null
        return url.substring(comma + 1).takeIf { it.isNotEmpty() }
    }

    /** Decoded bytes of a base64 data URL, or null when unparseable. */
    fun bytesFromDataUrl(url: String): ByteArray? {
        val base64 = base64FromDataUrl(url) ?: return null
        return try {
            Base64.getDecoder().decode(base64)
        } catch (_: IllegalArgumentException) {
            null
        }
    }
}
