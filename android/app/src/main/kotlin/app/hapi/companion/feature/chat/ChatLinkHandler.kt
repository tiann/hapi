package app.hapi.companion.feature.chat

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.widget.Toast
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.core.net.toUri
import app.hapi.companion.R
import app.hapi.companion.ui.markdown.MarkdownLinkHandler
import app.hapi.protocol.markdown.HrefDecision

/**
 * The confirm-aware URL opener the M2d1 markdown module defers to this
 * milestone: [HrefDecision.Allowed] dispatches immediately,
 * [HrefDecision.ConfirmFirst] asks first (custom schemes), blocked never gets
 * here. Workspace-file citations route to the session file viewer (B-M4c) via
 * [onOpenFile] — the chat screen wires it to `chat/{id}/file` in full mode,
 * passing the cited line along as a hint. Session citations
 * (`/sessions/<id>`) route to that session's chat via [onOpenSession]
 * (web `SessionPathAnchor` parity).
 */
@Composable
fun rememberChatLinkHandler(
    onOpenFile: (path: String, line: Int?) -> Unit = { _, _ -> },
    onOpenSession: (sessionId: String) -> Unit = {},
): MarkdownLinkHandler {
    val context = LocalContext.current
    var confirmUrl by remember { mutableStateOf<String?>(null) }

    confirmUrl?.let { url ->
        AlertDialog(
            onDismissRequest = { confirmUrl = null },
            title = { Text(stringResource(R.string.chat_link_open_title)) },
            text = { Text(url) },
            confirmButton = {
                TextButton(
                    onClick = {
                        confirmUrl = null
                        context.openUrl(url)
                    },
                ) { Text(stringResource(R.string.chat_link_open)) }
            },
            dismissButton = {
                TextButton(onClick = { confirmUrl = null }) { Text(stringResource(R.string.chat_cancel)) }
            },
        )
    }

    return remember(context, onOpenFile, onOpenSession) {
        object : MarkdownLinkHandler {
            override fun onFilePath(path: String, line: Int?) = onOpenFile(path, line)

            override fun onSessionReference(sessionId: String) = onOpenSession(sessionId)

            override fun onUrl(url: String, decision: HrefDecision) {
                when (decision) {
                    is HrefDecision.Allowed -> context.openUrl(url)
                    is HrefDecision.ConfirmFirst -> confirmUrl = url
                    is HrefDecision.Blocked -> Unit
                }
            }
        }
    }
}

/**
 * Lowercase http(s) scheme for ACTION_VIEW. Intent-filter matching is
 * case-sensitive; publisher/card may keep uppercase HTTPS:// in stored href.
 */
internal fun normalizeHttpSchemeForIntent(url: String): String {
    // ASCII padding only. Unicode whitespace such as U+2003 stays part of the
    // destination; String.trim() would drop it and open a different resource.
    val trimmed = url.replace(Regex("^[\\t\\n\\u000B\\u000C\\r ]+"), "")
        .replace(Regex("[\\t\\n\\u000B\\u000C\\r ]+$"), "")
    val match = Regex("^(https?):", RegexOption.IGNORE_CASE).find(trimmed) ?: return trimmed
    return match.groupValues[1].lowercase() + ":" + trimmed.substring(match.range.last + 1)
}

/** Percent-encode spaces and Unicode whitespace so ACTION_VIEW keeps the stored destination. */
internal fun encodeDisplayLinkHrefForIntent(href: String): String {
    val out = StringBuilder(href.length)
    var index = 0
    while (index < href.length) {
        val codePoint = href.codePointAt(index)
        val chars = Character.charCount(codePoint)
        val piece = href.substring(index, index + chars)
        if (codePoint == ' '.code || (codePoint > 0x7F && piece[0].isWhitespace())) {
            for (byte in piece.toByteArray(Charsets.UTF_8)) {
                out.append('%')
                out.append("%02X".format(byte.toInt() and 0xFF))
            }
        } else {
            out.append(piece)
        }
        index += chars
    }
    return out.toString()
}

internal fun Context.openUrl(url: String) {
    try {
        startActivity(Intent(Intent.ACTION_VIEW, normalizeHttpSchemeForIntent(url).toUri()))
    } catch (_: ActivityNotFoundException) {
        Toast.makeText(this, getString(R.string.chat_link_no_app), Toast.LENGTH_SHORT).show()
    }
}
