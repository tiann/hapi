package app.hapi.companion.feature.pairing

import android.content.ClipData
import android.content.ClipboardManager
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.di.LocalAppGraph
import app.hapi.companion.feature.settings.SettingsSection
import app.hapi.companion.feature.settings.SettingsSmallButton
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.data.auth.CredentialStore
import app.hapi.protocol.pairing.BindLink
import com.google.zxing.WriterException
import com.google.zxing.common.BitMatrix
import com.google.zxing.qrcode.decoder.ErrorCorrectionLevel
import com.google.zxing.qrcode.encoder.Encoder
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext

/**
 * Settings → General → the pairing card (web `CompanionPairing.tsx` under
 * `routes/settings/general.tsx`'s `settings.companion.title` section): this
 * app is the companion, so the card exists to bind **another** device — it
 * renders the `hapicompanion://bind` link the web builds from the hub origin
 * plus the paired access token, as a QR the other phone scans, and as text it
 * can copy.
 *
 * The link carries the access token, so nothing here is ever logged, and the
 * card is gated: the QR and the link stay hidden behind [R.string.settings_companion_reveal]
 * until asked for (the web's `revealed` state). The gate is composition state
 * only (`rememberSaveable`, i.e. the saved-instance-state bundle) — the token
 * never reaches `SettingsBackup`, which carries local prefs and no credentials
 * at all.
 */
@Composable
fun CompanionPairingSection(
    hubUrl: String,
    modifier: Modifier = Modifier,
) {
    val credentials = LocalAppGraph.current.credentialStore
    // Reading the stores is blocking I/O (EncryptedPrefs), so it happens off the main thread;
    // until it answers, the card is neither "paired" nor "no token".
    val token by produceState<CompanionPairingToken>(CompanionPairingToken.Loading, credentials, hubUrl) {
        value = withContext(Dispatchers.IO) { readCompanionPairingToken(credentials, hubUrl) }
    }
    CompanionPairingContent(
        credential = token,
        hubUrl = hubUrl,
        modifier = modifier,
        copy = rememberClipboardWriter(),
    )
}

/** How long [R.string.settings_companion_copied] stays up, as on the web (`setTimeout(…, 2000)`). */
internal const val COMPANION_COPY_FEEDBACK_MS = 2_000L

internal const val COMPANION_TAG_QR = "settings-companion-qr"
internal const val COMPANION_TAG_REVEAL = "settings-companion-reveal"
internal const val COMPANION_TAG_COPY = "settings-companion-copy"
internal const val COMPANION_TAG_HIDE = "settings-companion-hide"
internal const val COMPANION_TAG_LINK = "settings-companion-link"
internal const val COMPANION_TAG_NO_TOKEN = "settings-companion-no-token"

/**
 * What the credential store said about this hub: [Loading] until it answers,
 * then [Known] with the access token — or null, which is the passkey-only (or
 * not-yet-paired) case the web's `settings.companion.noToken` describes.
 */
internal sealed interface CompanionPairingToken {
    data object Loading : CompanionPairingToken
    data class Known(val credential: String?) : CompanionPairingToken
}

/** Reads [hubUrl]'s access token from [store]; blocking — call it off the main thread. */
internal fun readCompanionPairingToken(store: CredentialStore, hubUrl: String): CompanionPairingToken {
    val url = hubUrl.trim()
    if (url.isEmpty()) return CompanionPairingToken.Known(credential = null)
    return CompanionPairingToken.Known(credential = store.get(url)?.accessToken)
}

/**
 * State-injected body of [CompanionPairingSection] — previewable and testable
 * without the graph. [copy] writes the link to the clipboard and answers
 * whether it landed (the web's `safeCopyToClipboard`).
 */
@Composable
internal fun CompanionPairingContent(
    credential: CompanionPairingToken,
    hubUrl: String,
    modifier: Modifier = Modifier,
    copy: (String) -> Boolean = { false },
) {
    val tokens = MaterialTheme.hapiTokens
    val link = when (credential) {
        is CompanionPairingToken.Known -> CompanionPairingLink.build(hubUrl, credential.credential)
        CompanionPairingToken.Loading -> ""
    }
    // The reveal gate and the "Copied!" flash are per hub: switching hubs re-arms both.
    var revealed by rememberSaveable(hubUrl) { mutableStateOf(false) }
    var copied by rememberSaveable(hubUrl) { mutableStateOf(false) }
    LaunchedEffect(copied) {
        if (!copied) return@LaunchedEffect
        delay(COMPANION_COPY_FEEDBACK_MS)
        copied = false
    }
    val qr = remember(link) { CompanionPairingQrEncoder.encode(link) }

    SettingsSection(title = stringResource(R.string.settings_companion_title), modifier = modifier) {
        Column(
            modifier = Modifier.fillMaxWidth().padding(12.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            when {
                // One frame of silence beats flashing "no token" at a paired hub.
                credential is CompanionPairingToken.Loading -> Unit
                link.isEmpty() -> Text(
                    text = stringResource(R.string.settings_companion_no_token),
                    modifier = Modifier.testTag(COMPANION_TAG_NO_TOKEN),
                    color = tokens.hint,
                    style = MaterialTheme.typography.bodyMedium,
                )
                else -> {
                    Text(
                        text = stringResource(R.string.settings_companion_description),
                        color = tokens.hint,
                        style = MaterialTheme.typography.bodyMedium,
                    )
                    if (!revealed) {
                        Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.Center) {
                            SettingsSmallButton(
                                label = stringResource(R.string.settings_companion_reveal),
                                onClick = { revealed = true },
                                modifier = Modifier.testTag(COMPANION_TAG_REVEAL),
                            )
                        }
                    } else {
                        Column(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            // A token past what even level L holds has no QR; the link below still pairs by hand.
                            qr?.let { PairingQrImage(it) }
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                SettingsSmallButton(
                                    label = stringResource(
                                        if (copied) R.string.settings_companion_copied else R.string.settings_companion_copy,
                                    ),
                                    onClick = { copied = copy(link) },
                                    modifier = Modifier.testTag(COMPANION_TAG_COPY),
                                )
                                SettingsSmallButton(
                                    label = stringResource(R.string.settings_companion_hide),
                                    onClick = { revealed = false },
                                    modifier = Modifier.testTag(COMPANION_TAG_HIDE),
                                )
                            }
                            Text(
                                text = link,
                                modifier = Modifier.testTag(COMPANION_TAG_LINK),
                                color = tokens.hint,
                                style = MaterialTheme.typography.bodySmall,
                                textAlign = TextAlign.Center,
                            )
                        }
                    }
                }
            }
        }
    }
}

/** The code itself: white quiet zone, black modules, drawn to fill its box. */
@Composable
private fun PairingQrImage(qr: CompanionPairingQr) {
    val label = stringResource(R.string.settings_companion_qr_content_description)
    Box(
        modifier = Modifier
            .clip(RoundedCornerShape(6.dp))
            .background(Color.White)
            .padding(8.dp),
    ) {
        Canvas(
            modifier = Modifier
                .size(200.dp)
                .testTag(COMPANION_TAG_QR)
                .semantics { contentDescription = label },
        ) {
            val module = size.minDimension / qr.totalModules
            val quiet = qr.quietZone * module
            for (y in 0 until qr.modules) {
                for (x in 0 until qr.modules) {
                    if (!qr.matrix.get(x, y)) continue
                    drawRect(
                        color = Color.Black,
                        topLeft = Offset(quiet + x * module, quiet + y * module),
                        size = Size(module, module),
                    )
                }
            }
        }
    }
}

/** The OS clipboard, as the chat's copy actions use it; true when the clip landed. */
@Composable
private fun rememberClipboardWriter(): (String) -> Boolean {
    val context = LocalContext.current
    return remember(context) {
        { link ->
            try {
                context.getSystemService(ClipboardManager::class.java)
                    ?.setPrimaryClip(ClipData.newPlainText("HAPI", link))
                true
            } catch (_: Exception) {
                // A device without a clipboard (or an app-op block): the link is still on screen to copy by hand.
                false
            }
        }
    }
}

/**
 * The pairing deep link, built the way the web's `buildDeeplink` builds it:
 * `hapicompanion://bind?hub=<origin>&code=<accessToken>` with the query
 * encoded as `application/x-www-form-urlencoded` (`URLSearchParams`), which is
 * exactly what [BindLink.parse] decodes on the far side — `+` for a space,
 * `%xx` for everything outside the form-safe set.
 */
internal object CompanionPairingLink {

    /** `hapicompanion://bind`, spelled from the parser's own constants. */
    const val SCHEME: String = BindLink.SCHEME + "://" + BindLink.HOST

    private const val HEX = "0123456789ABCDEF"

    /** Empty when either half is blank — the web's `if (!hub || !code) return ''`. */
    fun build(hub: String, code: String?): String {
        val origin = hub.trim()
        val token = code?.trim().orEmpty()
        if (origin.isEmpty() || token.isEmpty()) return ""
        return "$SCHEME?hub=${formEncode(origin)}&code=${formEncode(token)}"
    }

    /** `URLSearchParams`' escape: form-safe ASCII verbatim, space as `+`, the rest `%xx` over UTF-8. */
    fun formEncode(raw: String): String {
        val out = StringBuilder(raw.length)
        for (byte in raw.encodeToByteArray()) {
            val code = byte.toInt() and 0xFF
            when {
                code == ' '.code -> out.append('+')
                code < 0x80 && isFormSafe(code.toChar()) -> out.append(code.toChar())
                else -> out.append('%').append(HEX[code shr 4]).append(HEX[code and 0x0F])
            }
        }
        return out.toString()
    }

    private fun isFormSafe(c: Char): Boolean = c in 'A'..'Z' || c in 'a'..'z' || c in '0'..'9' ||
        c == '*' || c == '-' || c == '.' || c == '_'
}

/**
 * One encoded pairing QR: the module grid with the level it kept.
 *
 * [matrix] holds the bare modules (no quiet zone); the card draws the zone
 * around them, [QUIET_ZONE_MODULES] like the web's `margin: 2`. [sizePx] is
 * the web's own pixel size — `scale: 6` over grid plus margin — which is what
 * "the QR's size" means here: modules are integers and the image is drawn to
 * whatever box the card has.
 */
internal class CompanionPairingQr(
    val matrix: BitMatrix,
    val errorCorrection: ErrorCorrectionLevel,
) {
    /** Modules on a side (21 for version 1, 177 for version 40). */
    val modules: Int get() = matrix.width

    /** QR version 1..40, derived from the module count as the spec defines it. */
    val version: Int get() = (modules - 17) / 4

    val quietZone: Int get() = QUIET_ZONE_MODULES

    val totalModules: Int get() = modules + quietZone * 2

    val sizePx: Int get() = totalModules * MODULE_SCALE_PX

    /** True when the token was too long for the web's level M and the code lost a level to fit. */
    val downgraded: Boolean get() = errorCorrection != ErrorCorrectionLevel.M

    companion object {
        /** Quiet zone in modules (web `margin: 2`). */
        const val QUIET_ZONE_MODULES = 2

        /** Pixels per module (web `scale: 6`). */
        const val MODULE_SCALE_PX = 6
    }
}

/**
 * Encodes the pairing link with the already-shipped zxing core (the scanner's
 * own library, no extra dependency): the web's error-correction level `M`,
 * degraded to `L` only when the access token is long enough that `M` cannot
 * hold it — the same trade the web's `qrcode` call makes silently by throwing,
 * here made explicit so the card can say the code got weaker. A payload past
 * even level 40's `L` capacity answers null (no QR; the link text still pairs).
 */
internal object CompanionPairingQrEncoder {

    /** Preferred first, the degradation second (web `errorCorrectionLevel: 'M'`). */
    val LEVELS: List<ErrorCorrectionLevel> = listOf(ErrorCorrectionLevel.M, ErrorCorrectionLevel.L)

    fun encode(link: String): CompanionPairingQr? {
        val payload = link.trim()
        if (payload.isEmpty()) return null
        for (level in LEVELS) {
            val code = try {
                Encoder.encode(payload, level)
            } catch (_: WriterException) {
                // Too long for this level (or unencodable): try the weaker one.
                continue
            }
            val source = code.matrix ?: continue
            val modules = BitMatrix(source.width, source.height)
            for (y in 0 until source.height) {
                for (x in 0 until source.width) {
                    if (source.get(x, y).toInt() != 0) modules.set(x, y)
                }
            }
            return CompanionPairingQr(modules, level)
        }
        return null
    }
}
