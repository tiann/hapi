package app.hapi.companion.feature.chat.blocks

import android.content.ClipData
import android.content.ClipboardManager
import android.widget.Toast
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.ui.markdown.LocalMarkdownLinkHandler
import app.hapi.companion.ui.theme.hapi
import app.hapi.protocol.chat.DisplayLinksBlock
import app.hapi.protocol.chat.isDisplayableHttpHref
import app.hapi.protocol.markdown.HrefPolicy

/**
 * Port of web `DisplayLinksCard`: tappable http(s) URL rows with Copy.
 */
@Composable
fun DisplayLinksBlockView(block: DisplayLinksBlock, modifier: Modifier = Modifier) {
    val context = LocalContext.current
    val linkHandler = LocalMarkdownLinkHandler.current
    val copyLabel = stringResource(R.string.code_copy)

    Surface(
        modifier = modifier.fillMaxWidth(),
        shape = RoundedCornerShape(16.dp),
        tonalElevation = 1.dp,
    ) {
        Column(
            modifier = Modifier.padding(12.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                text = stringResource(R.string.display_links_heading),
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.hapi.hint,
            )
            for (url in block.urls) {
                val urlTitle = url.title
                // Same validator as normalize / shared — no residual scheme-only gate.
                val navigable = isDisplayableHttpHref(url.href)
                if (navigable) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Column(
                            modifier = Modifier
                                .weight(1f)
                                .clickable {
                                    // Prefer space-escaped href for ACTION_VIEW; keep card text original.
                                    val openHref = if (url.href.contains(' ')) {
                                        url.href.replace(" ", "%20")
                                    } else {
                                        url.href
                                    }
                                    // Same path as markdown links (confirm / open policy).
                                    linkHandler.onUrl(openHref, HrefPolicy.classify(openHref))
                                }
                                .padding(10.dp),
                        ) {
                            Text(
                                text = urlTitle?.takeIf { it.isNotBlank() } ?: url.href,
                                style = MaterialTheme.typography.bodyMedium,
                                color = MaterialTheme.colorScheme.primary,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            if (!urlTitle.isNullOrBlank()) {
                                Text(
                                    text = url.href,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = MaterialTheme.hapi.hint,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                        TextButton(
                            onClick = {
                                runCatching {
                                    context.getSystemService(ClipboardManager::class.java)
                                        .setPrimaryClip(ClipData.newPlainText("HAPI link", url.href))
                                }
                                Toast.makeText(context, copyLabel, Toast.LENGTH_SHORT).show()
                            },
                            modifier = Modifier.semantics {
                                contentDescription = copyLabel
                            },
                        ) {
                            Text(copyLabel)
                        }
                    }
                } else {
                    Text(
                        text = urlTitle?.takeIf { it.isNotBlank() } ?: url.href,
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.hapi.hint,
                    )
                }
            }
        }
    }
}