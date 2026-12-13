package app.hapi.companion.feature.directorybrowser

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.vector.ImageVector
import app.hapi.companion.ui.components.shape
import app.hapi.companion.ui.components.spec
import app.hapi.companion.ui.components.webIcon

/**
 * The directory browser page's own icons, as the web draws them (`WorkspaceBrowser.tsx`: every one a 24 box with a
 * 2px round stroke, shown at 14 or 16). The folder is the app's `HapiIcons.Folder` — the same path as the web's
 * `FolderIcon`.
 */
internal object BrowseIcons {
    /** `ChevronLeftIcon`: `polyline 15 18 9 12 15 6` — the way back up. */
    val ChevronLeft: ImageVector by lazy {
        webIcon(spec("BrowseChevronLeft", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round, shapes = arrayOf(shape("m15 18-6-6 6-6"))))
    }

    /** `MachineIcon`, shown at 14: a screen on a stand. */
    val Monitor: ImageVector by lazy {
        webIcon(
            spec(
                "BrowseMonitor", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round,
                shapes = arrayOf(
                    shape("M2 5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2z"),
                    shape("M8 21h8"),
                    shape("M12 17v4"),
                ),
            ),
        )
    }

    /**
     * `RefreshIcon` of this page (not the app's `Refresh`, which is another of the web's icons): `polyline 23 4 23 10 17 10`
     * and the nearly closed circle.
     */
    val Refresh: ImageVector by lazy {
        webIcon(
            spec(
                "BrowseRefresh", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round,
                shapes = arrayOf(shape("M23 4v6h-6"), shape("M20.49 15a9 9 0 1 1-2.12-9.36L23 10")),
            ),
        )
    }

    /** `CheckboxBlankIcon` (14, filled): the square of a checkbox nothing is ticked in. */
    val CheckboxBlank: ImageVector by lazy {
        webIcon(
            spec(
                "BrowseCheckboxBlank", fill = true,
                shapes = arrayOf(shape("M4 3H20C20.5523 3 21 3.44772 21 4V20C21 20.5523 20.5523 21 20 21H4C3.44772 21 3 20.5523 3 20V4C3 3.44772 3.44772 3 4 3ZM5 5V19H19V5H5Z")),
            ),
        )
    }

    /** `CheckboxCheckedIcon` (14, filled): the same square with its tick. */
    val CheckboxChecked: ImageVector by lazy {
        webIcon(
            spec(
                "BrowseCheckboxChecked", fill = true,
                shapes = arrayOf(
                    shape(
                        "M4 3H20C20.5523 3 21 3.44772 21 4V20C21 20.5523 20.5523 21 20 21H4C3.44772 21 3 20.5523 3 20V4C3 3.44772 3.44772 3 4 3Z" +
                            "M5 5V19H19V5H5ZM11.0026 16L6.75999 11.7574L8.17421 10.3431L11.0026 13.1716L16.6595 7.51472L18.0737 8.92893L11.0026 16Z",
                    ),
                ),
            ),
        )
    }

    /** `GitIcon`: three commits of radius 3 — (12,18), (6,6), (18,6) — and the lines between them. */
    val Git: ImageVector by lazy {
        webIcon(
            spec(
                "BrowseGit", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round,
                shapes = arrayOf(
                    shape("M18 9v2c0 .6-.4 1-1 1H7c-.6 0-1-.4-1-1V9"),
                    shape("M12 12v3"),
                    shape("M15 18a3 3 0 1 1-6 0a3 3 0 1 1 6 0z"),
                    shape("M9 6a3 3 0 1 1-6 0a3 3 0 1 1 6 0z"),
                    shape("M21 6a3 3 0 1 1-6 0a3 3 0 1 1 6 0z"),
                ),
            ),
        )
    }
}

/** Tailwind `orange-500` (`oklch(0.705 0.213 47.606)`), as the web's git icon and its pill have it — the same in both themes. */
internal val GitBadgeColor: Color = Color(0xFFF97316)
