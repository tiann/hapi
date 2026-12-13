package app.hapi.companion.ui.components

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.core.content.FileProvider
import app.hapi.companion.R
import app.hapi.companion.ui.theme.HapiPalette
import app.hapi.companion.ui.theme.hapi
import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.ensureActive

internal const val CLIPBOARD_TEXT_LIMIT = 64 * 1024

/**
 * Copy-or-export state shared by [FullTextAction] and the transcript's
 * response actions: plain clipboard copy up to [CLIPBOARD_TEXT_LIMIT], a
 * UTF-8 file through the sharesheet beyond it (or after a clipboard failure).
 */
internal class FullTextCopyState(
    val export: Boolean,
    val copied: Boolean,
    val busy: Boolean,
    val label: String,
    val invoke: () -> Unit,
)

/**
 * Binder carries only small text or a content URI, never a megabyte log.
 * [revertAfterMs] returns a successful copy to its idle state (web/iOS
 * transient checkmark); null keeps "Copied" until the source changes.
 */
@Composable
internal fun rememberFullTextCopy(source: String, revertAfterMs: Long? = null): FullTextCopyState =
    rememberFullTextCopyOnClick(source, source.length > CLIPBOARD_TEXT_LIMIT, { source }, revertAfterMs)

/** Keep the click atomic with the visible revision; join large sources on the file/export worker. */
@Composable
internal fun rememberFullTextCopyOnClick(
    sourceKey: Any,
    prefersExport: Boolean,
    readSource: () -> String?,
    revertAfterMs: Long? = null,
    exportChunks: (() -> Sequence<String>)? = null,
): FullTextCopyState {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var copyFailed by remember(sourceKey) { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var copied by remember(sourceKey) { mutableStateOf(false) }
    var failed by remember(sourceKey) { mutableStateOf(false) }
    val export = prefersExport || copyFailed
    if (revertAfterMs != null && copied) {
        LaunchedEffect(Unit) {
            delay(revertAfterMs)
            copied = false
        }
    }
    val action: () -> Unit = click@{
        if (busy) return@click
        if (!export) {
            val source = readSource() ?: return@click
            copyFailed = runCatching {
                context.getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("HAPI", source))
            }.isFailure
            copied = !copyFailed
        } else {
            busy = true
            scope.launch {
                try {
                    val file = withContext(Dispatchers.IO) {
                        val chunks = exportChunks?.invoke() ?: sequenceOf(readSource() ?: return@withContext null)
                        val directory = File(context.cacheDir, "text-exports").apply { mkdirs() }
                        directory.listFiles()?.filter { System.currentTimeMillis() - it.lastModified() > 86_400_000 }?.forEach { it.delete() }
                        val file = File.createTempFile("hapi-", ".txt", directory)
                        writeUtf8TextExport(file, chunks) { coroutineContext.ensureActive() }
                    } ?: return@launch
                    val uri = FileProvider.getUriForFile(context, context.packageName + ".attachments", file)
                    val send = Intent(Intent.ACTION_SEND).apply {
                        type = "text/plain"
                        putExtra(Intent.EXTRA_STREAM, uri)
                        clipData = ClipData.newRawUri("HAPI", uri)
                        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    }
                    context.startActivity(Intent.createChooser(send, null))
                    failed = false
                } catch (cancel: kotlinx.coroutines.CancellationException) {
                    throw cancel
                } catch (_: Exception) {
                    failed = true
                } finally {
                    busy = false
                }
            }
        }
    }
    val label = stringResource(when {
            failed -> R.string.chat_export_retry
            export -> R.string.chat_export_full_content
            copied -> R.string.chat_content_copied
            else -> R.string.chat_copy_full_content
        })
    return FullTextCopyState(export = export, copied = copied, busy = busy, label = label, invoke = action)
}

/**
 * The copy/check/share glyph for [state], in the web's outlines (`CopyIcon`,
 * `CheckIcon`, `ShareIcon`); the check is green once copied, as the web's is
 * (`text-green-500`).
 */
@Composable
internal fun FullTextCopyIcon(state: FullTextCopyState, size: Dp, contentDescription: String? = state.label) {
    val iconModifier = Modifier.size(size)
    val tint = if (state.copied && !state.export) HapiPalette.green500 else MaterialTheme.hapi.textSecondary
    when {
        state.export -> Icon(HapiIcons.Share, contentDescription, iconModifier, tint = tint)
        state.copied -> Icon(HapiIcons.Check, contentDescription, iconModifier, tint = tint)
        else -> Icon(HapiIcons.Copy, contentDescription, iconModifier, tint = tint)
    }
}


@Composable
internal fun FullTextAction(
    source: String,
    compact: Boolean = false,
    buttonSize: Dp = 48.dp,
    glyphSize: Dp = 16.dp,
) {
    val state = rememberFullTextCopy(source)
    if (compact) {
        // Compact artwork, not a smaller touch target: by default a 48px
        // button whatever the glyph. The web's code header draws a 22px one
        // (`rounded-md p-1`), and a caller that names that size gets exactly
        // it. Every state is the same size, so copying or exporting never
        // moves the header.
        if (buttonSize >= 48.dp) {
            IconButton(enabled = !state.busy, onClick = state.invoke, modifier = Modifier.size(48.dp)) {
                FullTextCopyIcon(state, glyphSize)
            }
        } else {
            val description = state.label
            Box(
                contentAlignment = Alignment.Center,
                modifier = Modifier
                    .size(buttonSize)
                    .clip(RoundedCornerShape(6.dp))
                    .clickable(enabled = !state.busy, onClickLabel = description, onClick = state.invoke)
                    .semantics { contentDescription = description },
            ) {
                FullTextCopyIcon(state, glyphSize, contentDescription = null)
            }
        }
    } else {
        TextButton(enabled = !state.busy, onClick = state.invoke) { Text(state.label) }
    }
}
