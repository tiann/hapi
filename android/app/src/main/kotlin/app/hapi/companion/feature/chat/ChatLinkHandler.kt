package app.hapi.companion.feature.chat

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.widget.Toast
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.material3.MaterialTheme
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.core.net.toUri
import app.hapi.companion.R
import app.hapi.companion.ui.components.HapiAlertDialog
import app.hapi.companion.ui.components.HapiButtonVariant
import app.hapi.companion.ui.components.HapiDialogConfirmButton
import app.hapi.companion.ui.components.HapiDialogDismissButton
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.markdown.MarkdownLinkHandler
import app.hapi.companion.ui.theme.HapiTypography
import app.hapi.protocol.markdown.HrefDecision
import app.hapi.protocol.markdown.HrefPolicy
import kotlinx.coroutines.launch


/**
 * The confirm-aware URL opener the M2d1 markdown module defers to this
 * milestone: [HrefDecision.Allowed] dispatches immediately,
 * [HrefDecision.ConfirmFirst] asks first (custom schemes) — unless the user
 * chose to always allow that scheme (web `useAllowedSchemes`: the dialog's
 * "Always allow" keeps the scheme, and a later link of it opens at once) —
 * and blocked never gets here. The allow-set is read when the link is
 * tapped, so a choice made in one part of the conversation is in force in
 * another at once; and it only ever stands in for the confirmation: the
 * decision is still [HrefPolicy.classify]'s, so a deny-listed scheme is
 * inert whether or not a store holds it. Workspace-file citations route to
 * the session file viewer (B-M4c) via [onOpenFile] — the chat screen wires
 * it to `chat/{id}/file` in full mode, passing the cited line along as a
 * hint. Session citations (`/sessions/<id>`) route to that session's chat
 * via [onOpenSession] (web `SessionPathAnchor` parity); a link to another
 * in-app page (`/settings/voice`, `/sessions/<id>/files`, …) is
 * [HrefDecision.Navigate] and goes to this app's route via [onOpenSpaRoute]
 * — the web router's job, done by the caller's nav controller.
 *
 * [allowedSchemes] is the app's own DataStore set when null; tests and
 * previews hand in a [MemoryAllowedLinkSchemes].
 */
@Composable
fun rememberChatLinkHandler(
    onOpenFile: (path: String, line: Int?) -> Unit = { _, _ -> },
    onOpenSession: (sessionId: String) -> Unit = {},
    onOpenSpaRoute: (target: String) -> Unit = {},
    allowedSchemes: AllowedLinkSchemes? = null,
): MarkdownLinkHandler {
    val context = LocalContext.current
    val store = allowedSchemes ?: remember(context) { DataStoreAllowedLinkSchemes(context.allowedLinkSchemesDataStore) }
    val allowed by store.allowed.collectAsState(initial = emptySet())
    val currentAllowed by rememberUpdatedState(allowed)
    val scope = rememberCoroutineScope()
    var confirmUrl by remember { mutableStateOf<String?>(null) }

    confirmUrl?.let { url ->
        val scheme = (HrefPolicy.classify(url) as? HrefDecision.ConfirmFirst)?.scheme
        HapiAlertDialog(
            onDismissRequest = { confirmUrl = null },
            title = { Text(stringResource(R.string.chat_link_open_title)) },
            text = {
                Column {
                    // Web `dialog.uri.description`; the address itself follows, as the web's mono box does.
                    Text(stringResource(R.string.chat_link_open_description))
                    Text(
                        text = url,
                        style = MaterialTheme.typography.bodyMedium.copy(fontFamily = HapiTypography.monoFamily),
                        modifier = Modifier.padding(top = 6.dp).testTag("chat-link-url"),
                    )
                }
            },
            // Web: `mt-4 flex gap-2 justify-end flex-wrap` — Cancel, Open, and the
            // filled "Always allow {scheme}:" that wraps under the two when narrow.
            footer = {
                FlowRow(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    HapiDialogDismissButton(
                        label = stringResource(R.string.chat_cancel),
                        modifier = Modifier.testTag("chat-link-cancel"),
                        onClick = { confirmUrl = null },
                    )
                    HapiDialogConfirmButton(
                        stringResource(R.string.chat_link_open),
                        onClick = {
                            confirmUrl = null
                            context.openUrl(url)
                        },
                        modifier = Modifier.testTag("chat-link-open"),
                        variant = HapiButtonVariant.Outline,
                    )
                    if (scheme != null) {
                        // Web `handleAlwaysAllow`: remember the scheme, then open this link as "Open" would.
                        HapiDialogConfirmButton(
                            stringResource(R.string.chat_link_always_allow, scheme),
                            onClick = {
                                confirmUrl = null
                                scope.launch { store.allow(scheme) }
                                context.openUrl(url)
                            },
                            modifier = Modifier.testTag("chat-link-always-allow"),
                        )
                    }
                }
            },
        )
    }

    return remember(context, onOpenFile, onOpenSession, onOpenSpaRoute, store) {
        object : MarkdownLinkHandler {
            override fun onFilePath(path: String, line: Int?) = onOpenFile(path, line)

            override fun onSessionReference(sessionId: String) = onOpenSession(sessionId)

            override fun onSpaRoute(target: String) = onOpenSpaRoute(target)

            override fun onUrl(url: String, decision: HrefDecision) {
                when (decision) {
                    is HrefDecision.Allowed -> context.openUrl(url)
                    is HrefDecision.ConfirmFirst ->
                        if (HrefPolicy.isAlwaysAllowed(decision.scheme, currentAllowed)) {
                            context.openUrl(url)
                        } else {
                            confirmUrl = url
                        }
                    is HrefDecision.Navigate -> onOpenSpaRoute(decision.target)
                    is HrefDecision.Blocked -> Unit
                }
            }
        }
    }
}

private fun Context.openUrl(url: String) {
    try {
        startActivity(Intent(Intent.ACTION_VIEW, url.toUri()).addCategory(Intent.CATEGORY_BROWSABLE))
    } catch (_: ActivityNotFoundException) {
        Toast.makeText(this, getString(R.string.chat_link_no_app), Toast.LENGTH_SHORT).show()
    }
}
