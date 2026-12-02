package app.hapi.companion.feature.chat.blocks

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.core.net.toUri
import app.hapi.companion.feature.chat.openUrl
import app.hapi.companion.ui.theme.hapi
import app.hapi.protocol.chat.DisplayLinksBlock

/**
 * Port of web `DisplayLinksCard`: tappable http(s) URL rows.
 */
@Composable
fun DisplayLinksBlockView(block: DisplayLinksBlock, modifier: Modifier = Modifier) {
    val context = LocalContext.current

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
                text = "Links",
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.hapi.hint,
            )
            for (url in block.urls) {
                val urlTitle = url.title
                val navigable = runCatching {
                    // Android Uri.parse is lenient; still mirror http(s) gate used by protocol.
                    val forScheme = url.href.replace(" ", "%20").toUri()
                    forScheme.scheme.equals("http", ignoreCase = true) ||
                        forScheme.scheme.equals("https", ignoreCase = true)
                }.getOrDefault(false)
                if (navigable) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clickable {
                                // Prefer space-escaped href for ACTION_VIEW; keep card text original.
                                val openHref = if (url.href.contains(' ')) {
                                    url.href.replace(" ", "%20")
                                } else {
                                    url.href
                                }
                                context.openUrl(openHref)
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