// GENERATED FILE — DO NOT EDIT.
//
// The web client's icons, read from its JSX: the shared set in
// components/icons.tsx and the glyphs of the surfaces a phone shows. Regenerate
// from the repo root with `bun run gen:icons`. Two suites go red when this file
// drifts from the web: web `src/hooks/designIcons.test.ts`, and
// `HapiIconsParityTest`, which checks every spec below against
// shared/icons/hapi-icons.json.
//
// An icon is its viewBox (24 units square unless it says otherwise) with the
// SVG's shapes as paths, stroked or filled the way the SVG paints them. Every
// paint is black: the Icon that draws it supplies the color (currentColor).
package app.hapi.companion.ui.components

import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.vector.ImageVector

/** The web client's icons, in its own outlines. `shared/icons/README.md` says where each comes from. */
object HapiIcons {

    val Close: ImageVector by lazy { webIcon(Specs.Close) }
    val ArrowLeft: ImageVector by lazy { webIcon(Specs.ArrowLeft) }
    val ArrowRight: ImageVector by lazy { webIcon(Specs.ArrowRight) }
    val Minus: ImageVector by lazy { webIcon(Specs.Minus) }
    val Plus: ImageVector by lazy { webIcon(Specs.Plus) }
    val Share: ImageVector by lazy { webIcon(Specs.Share) }
    val PlusCircle: ImageVector by lazy { webIcon(Specs.PlusCircle) }
    val Copy: ImageVector by lazy { webIcon(Specs.Copy) }
    val Check: ImageVector by lazy { webIcon(Specs.Check) }
    val MarkAllRead: ImageVector by lazy { webIcon(Specs.MarkAllRead) }
    val Info: ImageVector by lazy { webIcon(Specs.Info) }
    val Archive: ImageVector by lazy { webIcon(Specs.Archive) }
    val PinOff: ImageVector by lazy { webIcon(Specs.PinOff) }
    val Fork: ImageVector by lazy { webIcon(Specs.Fork) }
    val Rewind: ImageVector by lazy { webIcon(Specs.Rewind) }
    val Refresh: ImageVector by lazy { webIcon(Specs.Refresh) }
    val Schedule: ImageVector by lazy { webIcon(Specs.Schedule) }
    val StoppedBadge: ImageVector by lazy { webIcon(Specs.StoppedBadge) }
    val Hand: ImageVector by lazy { webIcon(Specs.Hand) }
    val Message: ImageVector by lazy { webIcon(Specs.Message) }
    val Loader: ImageVector by lazy { webIcon(Specs.Loader) }
    val Wrap: ImageVector by lazy { webIcon(Specs.Wrap) }
    val Search: ImageVector by lazy { webIcon(Specs.Search) }
    val SortFilter: ImageVector by lazy { webIcon(Specs.SortFilter) }
    val GroupMore: ImageVector by lazy { webIcon(Specs.GroupMore) }
    val MoreHorizontal: ImageVector by lazy { webIcon(Specs.MoreHorizontal) }
    val ChevronDown: ImageVector by lazy { webIcon(Specs.ChevronDown) }
    val DateChevron: ImageVector by lazy { webIcon(Specs.DateChevron) }
    val Chevron: ImageVector by lazy { webIcon(Specs.Chevron) }
    val X: ImageVector by lazy { webIcon(Specs.X) }
    val PinnedSection: ImageVector by lazy { webIcon(Specs.PinnedSection) }
    val ScopeMetadata: ImageVector by lazy { webIcon(Specs.ScopeMetadata) }
    val ScopeContent: ImageVector by lazy { webIcon(Specs.ScopeContent) }
    val Bulb: ImageVector by lazy { webIcon(Specs.Bulb) }
    val PreviewArrowUp: ImageVector by lazy { webIcon(Specs.PreviewArrowUp) }
    val PreviewArrowDown: ImageVector by lazy { webIcon(Specs.PreviewArrowDown) }
    val SessionBack: ImageVector by lazy { webIcon(Specs.SessionBack) }
    val Files: ImageVector by lazy { webIcon(Specs.Files) }
    val ConciseView: ImageVector by lazy { webIcon(Specs.ConciseView) }
    val Outline: ImageVector by lazy { webIcon(Specs.Outline) }
    val Terminal: ImageVector by lazy { webIcon(Specs.Terminal) }
    val MoreVertical: ImageVector by lazy { webIcon(Specs.MoreVertical) }
    val Attachment: ImageVector by lazy { webIcon(Specs.Attachment) }
    val Settings: ImageVector by lazy { webIcon(Specs.Settings) }
    val ComposerCollapse: ImageVector by lazy { webIcon(Specs.ComposerCollapse) }
    val ComposerExpand: ImageVector by lazy { webIcon(Specs.ComposerExpand) }
    val AbortSpinner: ImageVector by lazy { webIcon(Specs.AbortSpinner) }
    val Spinner: ImageVector by lazy { webIcon(Specs.Spinner) }
    val QuestionCheck: ImageVector by lazy { webIcon(Specs.QuestionCheck) }
    val Abort: ImageVector by lazy { webIcon(Specs.Abort) }
    val Send: ImageVector by lazy { webIcon(Specs.Send) }
    val Stop: ImageVector by lazy { webIcon(Specs.Stop) }
    val ScratchlistToggle: ImageVector by lazy { webIcon(Specs.ScratchlistToggle) }
    val VoiceAssistant: ImageVector by lazy { webIcon(Specs.VoiceAssistant) }
    val ComposerChevron: ImageVector by lazy { webIcon(Specs.ComposerChevron) }
    val Paperclip: ImageVector by lazy { webIcon(Specs.Paperclip) }
    val Photo: ImageVector by lazy { webIcon(Specs.Photo) }
    val Camera: ImageVector by lazy { webIcon(Specs.Camera) }
    val File: ImageVector by lazy { webIcon(Specs.File) }
    val Folder: ImageVector by lazy { webIcon(Specs.Folder) }
    val AttachmentRemove: ImageVector by lazy { webIcon(Specs.AttachmentRemove) }
    val AttachmentError: ImageVector by lazy { webIcon(Specs.AttachmentError) }
    val AttachmentDrag: ImageVector by lazy { webIcon(Specs.AttachmentDrag) }
    val ShareTurn: ImageVector by lazy { webIcon(Specs.ShareTurn) }
    val Pin: ImageVector by lazy { webIcon(Specs.Pin) }
    val PinFilled: ImageVector by lazy { webIcon(Specs.PinFilled) }
    val Trash: ImageVector by lazy { webIcon(Specs.Trash) }
    val Edit: ImageVector by lazy { webIcon(Specs.Edit) }
    val Unread: ImageVector by lazy { webIcon(Specs.Unread) }
    val Download: ImageVector by lazy { webIcon(Specs.Download) }
    val Reopen: ImageVector by lazy { webIcon(Specs.Reopen) }
    val Sync: ImageVector by lazy { webIcon(Specs.Sync) }
    val Translate: ImageVector by lazy { webIcon(Specs.Translate) }
    val QueueClock: ImageVector by lazy { webIcon(Specs.QueueClock) }
    val QueueSteer: ImageVector by lazy { webIcon(Specs.QueueSteer) }
    val QueueEdit: ImageVector by lazy { webIcon(Specs.QueueEdit) }
    val ToolTerminal: ImageVector by lazy { webIcon(Specs.ToolTerminal) }
    val ToolSearch: ImageVector by lazy { webIcon(Specs.ToolSearch) }
    val ToolEye: ImageVector by lazy { webIcon(Specs.ToolEye) }
    val ToolFileDiff: ImageVector by lazy { webIcon(Specs.ToolFileDiff) }
    val ToolGlobe: ImageVector by lazy { webIcon(Specs.ToolGlobe) }
    val ToolClipboard: ImageVector by lazy { webIcon(Specs.ToolClipboard) }
    val ToolBulb: ImageVector by lazy { webIcon(Specs.ToolBulb) }
    val ToolPuzzle: ImageVector by lazy { webIcon(Specs.ToolPuzzle) }
    val ToolRocket: ImageVector by lazy { webIcon(Specs.ToolRocket) }
    val ToolSparkles: ImageVector by lazy { webIcon(Specs.ToolSparkles) }
    val ToolWrench: ImageVector by lazy { webIcon(Specs.ToolWrench) }
    val ToolQuestion: ImageVector by lazy { webIcon(Specs.ToolQuestion) }
    val ToolUsers: ImageVector by lazy { webIcon(Specs.ToolUsers) }
    val ToolMessageSquare: ImageVector by lazy { webIcon(Specs.ToolMessageSquare) }
    val ToolAlertTriangle: ImageVector by lazy { webIcon(Specs.ToolAlertTriangle) }
    val ToolStatusDone: ImageVector by lazy { webIcon(Specs.ToolStatusDone) }
    val ToolStatusError: ImageVector by lazy { webIcon(Specs.ToolStatusError) }
    val ToolStatusPending: ImageVector by lazy { webIcon(Specs.ToolStatusPending) }
    val ToolStatusRunning: ImageVector by lazy { webIcon(Specs.ToolStatusRunning) }
    val ToolDetails: ImageVector by lazy { webIcon(Specs.ToolDetails) }
    val CliOutput: ImageVector by lazy { webIcon(Specs.CliOutput) }
    val ReasoningChevron: ImageVector by lazy { webIcon(Specs.ReasoningChevron) }

    /** Every spec by the icon's name in `shared/icons/hapi-icons.json`; `HapiIconsParityTest` reads it. */
    internal val specs: Map<String, WebIconSpec> = mapOf(
        "close" to Specs.Close,
        "arrow-left" to Specs.ArrowLeft,
        "arrow-right" to Specs.ArrowRight,
        "minus" to Specs.Minus,
        "plus" to Specs.Plus,
        "share" to Specs.Share,
        "plus-circle" to Specs.PlusCircle,
        "copy" to Specs.Copy,
        "check" to Specs.Check,
        "mark-all-read" to Specs.MarkAllRead,
        "info" to Specs.Info,
        "archive" to Specs.Archive,
        "pin-off" to Specs.PinOff,
        "fork" to Specs.Fork,
        "rewind" to Specs.Rewind,
        "refresh" to Specs.Refresh,
        "schedule" to Specs.Schedule,
        "stopped-badge" to Specs.StoppedBadge,
        "hand" to Specs.Hand,
        "message" to Specs.Message,
        "loader" to Specs.Loader,
        "wrap" to Specs.Wrap,
        "search" to Specs.Search,
        "sort-filter" to Specs.SortFilter,
        "group-more" to Specs.GroupMore,
        "more-horizontal" to Specs.MoreHorizontal,
        "chevron-down" to Specs.ChevronDown,
        "date-chevron" to Specs.DateChevron,
        "chevron" to Specs.Chevron,
        "x" to Specs.X,
        "pinned-section" to Specs.PinnedSection,
        "scope-metadata" to Specs.ScopeMetadata,
        "scope-content" to Specs.ScopeContent,
        "bulb" to Specs.Bulb,
        "preview-arrow-up" to Specs.PreviewArrowUp,
        "preview-arrow-down" to Specs.PreviewArrowDown,
        "session-back" to Specs.SessionBack,
        "files" to Specs.Files,
        "concise-view" to Specs.ConciseView,
        "outline" to Specs.Outline,
        "terminal" to Specs.Terminal,
        "more-vertical" to Specs.MoreVertical,
        "attachment" to Specs.Attachment,
        "settings" to Specs.Settings,
        "composer-collapse" to Specs.ComposerCollapse,
        "composer-expand" to Specs.ComposerExpand,
        "abort-spinner" to Specs.AbortSpinner,
        "spinner" to Specs.Spinner,
        "question-check" to Specs.QuestionCheck,
        "abort" to Specs.Abort,
        "send" to Specs.Send,
        "stop" to Specs.Stop,
        "scratchlist-toggle" to Specs.ScratchlistToggle,
        "voice-assistant" to Specs.VoiceAssistant,
        "composer-chevron" to Specs.ComposerChevron,
        "paperclip" to Specs.Paperclip,
        "photo" to Specs.Photo,
        "camera" to Specs.Camera,
        "file" to Specs.File,
        "folder" to Specs.Folder,
        "attachment-remove" to Specs.AttachmentRemove,
        "attachment-error" to Specs.AttachmentError,
        "attachment-drag" to Specs.AttachmentDrag,
        "share-turn" to Specs.ShareTurn,
        "pin" to Specs.Pin,
        "pin-filled" to Specs.PinFilled,
        "trash" to Specs.Trash,
        "edit" to Specs.Edit,
        "unread" to Specs.Unread,
        "download" to Specs.Download,
        "reopen" to Specs.Reopen,
        "sync" to Specs.Sync,
        "translate" to Specs.Translate,
        "queue-clock" to Specs.QueueClock,
        "queue-steer" to Specs.QueueSteer,
        "queue-edit" to Specs.QueueEdit,
        "tool-terminal" to Specs.ToolTerminal,
        "tool-search" to Specs.ToolSearch,
        "tool-eye" to Specs.ToolEye,
        "tool-file-diff" to Specs.ToolFileDiff,
        "tool-globe" to Specs.ToolGlobe,
        "tool-clipboard" to Specs.ToolClipboard,
        "tool-bulb" to Specs.ToolBulb,
        "tool-puzzle" to Specs.ToolPuzzle,
        "tool-rocket" to Specs.ToolRocket,
        "tool-sparkles" to Specs.ToolSparkles,
        "tool-wrench" to Specs.ToolWrench,
        "tool-question" to Specs.ToolQuestion,
        "tool-users" to Specs.ToolUsers,
        "tool-message-square" to Specs.ToolMessageSquare,
        "tool-alert-triangle" to Specs.ToolAlertTriangle,
        "tool-status-done" to Specs.ToolStatusDone,
        "tool-status-error" to Specs.ToolStatusError,
        "tool-status-pending" to Specs.ToolStatusPending,
        "tool-status-running" to Specs.ToolStatusRunning,
        "tool-details" to Specs.ToolDetails,
        "cli-output" to Specs.CliOutput,
        "reasoning-chevron" to Specs.ReasoningChevron,
    )

    private object Specs {
        /** `CloseIcon` — `components/icons.tsx`. */
        val Close = spec("Close", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round, shapes = arrayOf(shape("M6 18 18 6M6 6l12 12")))

        /** `ArrowLeftIcon` — `components/icons.tsx`. */
        val ArrowLeft = spec("ArrowLeft", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round, shapes = arrayOf(shape("M19 12H5m7-7-7 7 7 7")))

        /** `ArrowRightIcon` — `components/icons.tsx`. */
        val ArrowRight = spec("ArrowRight", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round, shapes = arrayOf(shape("M5 12h14m-7-7 7 7-7 7")))

        /** `MinusIcon` — `components/icons.tsx`. */
        val Minus = spec("Minus", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round, shapes = arrayOf(shape("M5 12h14")))

        /** `PlusIcon` — `components/icons.tsx`. */
        val Plus = spec("Plus", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round, shapes = arrayOf(shape("M12 5v14M5 12h14")))

        /** `ShareIcon` — `components/icons.tsx`. */
        val Share = spec("Share", stroke = 1.5f, cap = StrokeCap.Round, join = StrokeJoin.Round, shapes = arrayOf(shape("M9 8.25H7.5a2.25 2.25 0 0 0-2.25 2.25v9a2.25 2.25 0 0 0 2.25 2.25h9a2.25 2.25 0 0 0 2.25-2.25v-9a2.25 2.25 0 0 0-2.25-2.25H15m0-3-3-3m0 0-3 3m3-3v12")))

        /** `PlusCircleIcon` — `components/icons.tsx`. */
        val PlusCircle = spec("PlusCircle", stroke = 1.5f, cap = StrokeCap.Round, join = StrokeJoin.Round, shapes = arrayOf(shape("M12 9v6m3-3H9m12 0a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z")))

        /** `CopyIcon` — `components/icons.tsx`. */
        val Copy = spec(
            "Copy", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M11 9h9a2 2 0 0 1 2 2v9a2 2 0 0 1 -2 2h-9a2 2 0 0 1 -2 -2v-9a2 2 0 0 1 2 -2z"),
                shape("M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"),
            ),
        )

        /** `CheckIcon` — `components/icons.tsx`. */
        val Check = spec("Check", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round, shapes = arrayOf(shape("M20 6 L9 17 L4 12")))

        /** `MarkAllReadIcon` — `components/icons.tsx`. */
        val MarkAllRead = spec(
            "MarkAllRead", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("m3 5 2 2 4-4"),
                shape("M13 5h8"),
                shape("m3 12 2 2 4-4"),
                shape("M13 12h8"),
                shape("m3 19 2 2 4-4"),
                shape("M13 19h8"),
            ),
        )

        /** `InfoIcon` — `components/icons.tsx`. */
        val Info = spec(
            "Info", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M3 12a9 9 0 1 0 18 0a9 9 0 1 0 -18 0z"),
                shape("M12 11v5"),
                shape("M12 8h.01"),
            ),
        )

        /** `ArchiveIcon` — `components/icons.tsx`. */
        val Archive = spec(
            "Archive", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M3 3h18a1 1 0 0 1 1 1v3a1 1 0 0 1 -1 1h-18a1 1 0 0 1 -1 -1v-3a1 1 0 0 1 1 -1z"),
                shape("M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"),
                shape("M10 12h4"),
            ),
        )

        /** `PinOffIcon` — `components/icons.tsx`. */
        val PinOff = spec(
            "PinOff", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M12 17v5"),
                shape("M15 9.34V4h2V2H7.66"),
                shape("M9 9v4l-2 2h8"),
                shape("M5 17h12"),
                shape("m2 2 20 20"),
            ),
        )

        /** `ForkIcon` — `components/icons.tsx`. */
        val Fork = spec(
            "Fork", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M4.5 4a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0 -3 0z"),
                shape("M16.5 4a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0 -3 0z"),
                shape("M16.5 20a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0 -3 0z"),
                shape("M6 5.5v4.75A5.75 5.75 0 0 0 11.75 16H16.5"),
                shape("M12 16a5.75 5.75 0 0 0 5.75-5.75V5.5"),
            ),
        )

        /** `RewindIcon` — `components/icons.tsx`. */
        val Rewind = spec(
            "Rewind", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M3 12a9 9 0 1 0 3-6.7"),
                shape("M3 4 L3 10 L9 10"),
            ),
        )

        /** `RefreshIcon` — `components/icons.tsx`. */
        val Refresh = spec(
            "Refresh", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M21 12a9 9 0 1 1-3-6.7"),
                shape("M21 3 L21 9 L15 9"),
            ),
        )

        /** `ScheduleIcon` — `components/icons.tsx`. */
        val Schedule = spec(
            "Schedule", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M3 12a9 9 0 1 0 18 0a9 9 0 1 0 -18 0z"),
                shape("M12 7 L12 12 L15.5 14"),
            ),
        )

        /** `StoppedBadgeIcon` — `components/icons.tsx`. */
        val StoppedBadge = spec(
            "StoppedBadge", stroke = 3.6f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M7.2 6.2a8.6 8.6 0 1 0 9.6 0"),
                shape("M12 2v8.4"),
            ),
        )

        /** `HandIcon` — `components/icons.tsx`. */
        val Hand = spec(
            "Hand", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M18 11V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2"),
                shape("M14 10V4a2 2 0 0 0-2-2a2 2 0 0 0-2 2v2"),
                shape("M10 10.5V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2v8"),
                shape("M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15"),
            ),
        )

        /** `MessageIcon` — `components/icons.tsx`. */
        val Message = spec("Message", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round, shapes = arrayOf(shape("M7.9 20A9 9 0 1 0 4 16.1L2 22Z")))

        /** `LoaderIcon` — `components/icons.tsx`. */
        val Loader = spec(
            "Loader", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M12 2L12 6"),
                shape("M12 18L12 22"),
                shape("M4.93 4.93L7.76 7.76"),
                shape("M16.24 16.24L19.07 19.07"),
                shape("M2 12L6 12"),
                shape("M18 12L22 12"),
                shape("M4.93 19.07L7.76 16.24"),
                shape("M16.24 7.76L19.07 4.93"),
            ),
        )

        /** `WrapIcon` — `components/icons.tsx`. */
        val Wrap = spec(
            "Wrap", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M3 6h18"),
                shape("M3 12h13a3 3 0 0 1 0 6h-4"),
                shape("M15 15 L12 18 L15 21"),
                shape("M3 18h4"),
            ),
        )

        /** `SearchIcon` — `components/SessionList.tsx`. */
        val Search = spec(
            "Search", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M3 11a8 8 0 1 0 16 0a8 8 0 1 0 -16 0z"),
                shape("m21 21-4.35-4.35"),
            ),
        )

        /** `SortFilterIcon` — `components/SessionListViewMenu.tsx`. */
        val SortFilter = spec(
            "SortFilter", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M3 6h13"),
                shape("M3 12h9"),
                shape("M3 18h5"),
                shape("m17 15 3 3 3-3"),
                shape("M20 18V6"),
            ),
        )

        /** `MoreHorizontalIcon` — `components/SessionList.tsx`. */
        val GroupMore = spec(
            "GroupMore", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M3.5 12a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0 -3 0z", fill = true, stroke = false),
                shape("M10.5 12a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0 -3 0z", fill = true, stroke = false),
                shape("M17.5 12a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0 -3 0z", fill = true, stroke = false),
            ),
        )

        /** `MoreHorizontalIcon` — `components/SessionList.tsx`. */
        val MoreHorizontal = spec(
            "MoreHorizontal", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M3.5 12a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0 -3 0z", fill = true, stroke = false),
                shape("M10.5 12a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0 -3 0z", fill = true, stroke = false),
                shape("M17.5 12a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0 -3 0z", fill = true, stroke = false),
            ),
        )

        /** `ChevronDownIcon` — `components/SessionList.tsx`. */
        val ChevronDown = spec("ChevronDown", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round, shapes = arrayOf(shape("m6 9 6 6 6-6")))

        /** `SessionDateFilterMenuRow` — `components/SessionDateFilter.tsx`. */
        val DateChevron = spec("DateChevron", stroke = 1.5f, cap = StrokeCap.Round, join = StrokeJoin.Round, shapes = arrayOf(shape("m9 6 6 6-6 6")))

        /** `ChevronIcon` — `components/SessionList.tsx`. */
        val Chevron = spec("Chevron", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round, shapes = arrayOf(shape("M9 18 L15 12 L9 6")))

        /** `XIcon` — `components/SessionList.tsx`. */
        val X = spec(
            "X", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M18 6 6 18"),
                shape("m6 6 12 12"),
            ),
        )

        /** `PinnedSectionIcon` — `components/SessionList.tsx`. */
        val PinnedSection = spec(
            "PinnedSection", fill = true,
            shapes = arrayOf(
                shape("M12 17v5", fill = false, stroke = true, strokeWidth = 2f, cap = StrokeCap.Round),
                shape("M5 17h14", fill = false, stroke = true, strokeWidth = 2f, cap = StrokeCap.Round),
                shape("M7 4V2h10v2l-2 5v4l2 2H7l2-2V9Z"),
            ),
        )

        /** `ScopeMetadataIcon` — `components/SessionList.tsx`. */
        val ScopeMetadata = spec(
            "ScopeMetadata", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2v-12a2 2 0 0 1 2 -2z"),
                shape("M6.7 10a1.8 1.8 0 1 0 3.6 0a1.8 1.8 0 1 0 -3.6 0z"),
                shape("M5.5 16.6c.5-1.3 1.6-2 3-2s2.5.7 3 2"),
                shape("M14.5 9.5h4M14.5 13.5h4"),
            ),
        )

        /** `ScopeContentIcon` — `components/SessionList.tsx`. */
        val ScopeContent = spec(
            "ScopeContent", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M21 15a2 2 0 0 1-2 2H8l-4 4V5a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2Z"),
                shape("M8 8.5h9M8 12.5h6"),
            ),
        )

        /** `BulbIcon` — `components/SessionRowSummary.tsx`. */
        val Bulb = spec(
            "Bulb", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M9 18h6"),
                shape("M10 22h4"),
                shape("M12 2a7 7 0 0 0-4 12c.6.6 1 1.2 1 2h6c0-.8.4-1.4 1-2a7 7 0 0 0-4-12Z"),
            ),
        )

        /** `SessionPreviewArrowIcon` — `components/SessionList.tsx`. */
        val PreviewArrowUp = spec("PreviewArrowUp", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round, shapes = arrayOf(shape("M12 19V5m-6 6 6-6 6 6")))

        /** `SessionPreviewArrowIcon` — `components/SessionList.tsx`. */
        val PreviewArrowDown = spec("PreviewArrowDown", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round, shapes = arrayOf(shape("M12 5v14m6-6-6 6-6-6")))

        /** `SessionHeader` — `components/SessionHeader.tsx`. */
        val SessionBack = spec("SessionBack", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round, shapes = arrayOf(shape("M15 18 L9 12 L15 6")))

        /** `FilesIcon` — `components/SessionHeader.tsx`. */
        val Files = spec(
            "Files", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M14 2H7a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"),
                shape("M14 2v6h6"),
            ),
        )

        /** `ConciseViewIcon` — `components/SessionHeader.tsx`. */
        val ConciseView = spec(
            "ConciseView", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"),
                shape("M8 9h8"),
                shape("M8 13h5"),
            ),
        )

        /** `OutlineIcon` — `components/SessionHeader.tsx`. */
        val Outline = spec(
            "Outline", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M8 6h13"),
                shape("M8 12h13"),
                shape("M8 18h13"),
                shape("M3 6h.01"),
                shape("M3 12h.01"),
                shape("M3 18h.01"),
            ),
        )

        /** `TerminalIcon` — `components/SessionHeader.tsx`. */
        val Terminal = spec(
            "Terminal", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M4 17 L10 11 L4 5"),
                shape("M12 19L20 19"),
            ),
        )

        /** `MoreVerticalIcon` — `components/SessionHeader.tsx`. */
        val MoreVertical = spec(
            "MoreVertical", fill = true,
            shapes = arrayOf(
                shape("M10 5a2 2 0 1 0 4 0a2 2 0 1 0 -4 0z"),
                shape("M10 12a2 2 0 1 0 4 0a2 2 0 1 0 -4 0z"),
                shape("M10 19a2 2 0 1 0 4 0a2 2 0 1 0 -4 0z"),
            ),
        )

        /** `AttachmentIcon` — `components/AssistantChat/ComposerButtons.tsx`. */
        val Attachment = spec("Attachment", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round, shapes = arrayOf(shape("M21.44 11.05l-8.49 8.49a5.5 5.5 0 0 1-7.78-7.78l8.49-8.49a3.5 3.5 0 0 1 4.95 4.95l-8.49 8.49a1.5 1.5 0 0 1-2.12-2.12l7.78-7.78")))

        /** `SettingsIcon` — `components/AssistantChat/ComposerButtons.tsx`. */
        val Settings = spec(
            "Settings", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M9 12a3 3 0 1 0 6 0a3 3 0 1 0 -6 0z"),
                shape("M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"),
            ),
        )

        /** `ComposerExpandIcon` — `components/AssistantChat/ComposerButtons.tsx`. */
        val ComposerCollapse = spec(
            "ComposerCollapse", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M8 3v5H3"),
                shape("m3 3 5 5"),
                shape("M16 3v5h5"),
                shape("m21 3-5 5"),
                shape("M8 21v-5H3"),
                shape("m3 21 5-5"),
                shape("M16 21v-5h5"),
                shape("m21 21-5-5"),
            ),
        )

        /** `ComposerExpandIcon` — `components/AssistantChat/ComposerButtons.tsx`. */
        val ComposerExpand = spec(
            "ComposerExpand", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M8 3H3v5"),
                shape("m3 3 5 5"),
                shape("M16 3h5v5"),
                shape("m21 3-5 5"),
                shape("M8 21H3v-5"),
                shape("m3 21 5-5"),
                shape("M16 21h5v-5"),
                shape("m21 21-5-5"),
            ),
        )

        /** `AbortIcon` — `components/AssistantChat/ComposerButtons.tsx`. */
        val AbortSpinner = spec(
            "AbortSpinner", stroke = 2f,
            shapes = arrayOf(
                shape("M2 12a10 10 0 1 0 20 0a10 10 0 1 0 -20 0z", strokeAlpha = 0.25f),
                shape("M12 2a10 10 0 0 1 10 10", strokeAlpha = 0.75f),
            ),
        )

        /** `Spinner` — `components/Spinner.tsx`. */
        val Spinner = spec(
            "Spinner",
            shapes = arrayOf(
                shape("M3 12a9 9 0 1 0 18 0a9 9 0 1 0 -18 0z", stroke = true, strokeWidth = 2.5f, alpha = 0.25f),
                shape("M21 12a9 9 0 0 0-9-9", stroke = true, strokeWidth = 2.5f, cap = StrokeCap.Round, alpha = 0.75f),
            ),
        )

        /** `AskUserQuestionSelectionControl` — `components/ToolCard/askUserQuestionOptionCard.tsx`. */
        val QuestionCheck = spec("QuestionCheck", viewport = 16f, shapes = arrayOf(shape("M3.5 8.2l2.8 2.8 6.2-6", stroke = true, strokeWidth = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round)))

        /** `AbortIcon` — `components/AssistantChat/ComposerButtons.tsx`. */
        val Abort = spec("Abort", viewport = 16f, fill = true, shapes = arrayOf(shape("M8 0a8 8 0 1 1 0 16A8 8 0 0 1 8 0ZM1.5 8a6.5 6.5 0 1 0 13 0 6.5 6.5 0 0 0-13 0Zm4-2.5a.5.5 0 0 1 .5-.5h4a.5.5 0 0 1 .5.5v4a.5.5 0 0 1-.5.5h-4a.5.5 0 0 1-.5-.5v-4Z")))

        /** `SendIcon` — `components/AssistantChat/ComposerButtons.tsx`. */
        val Send = spec(
            "Send", stroke = 2.5f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M12 19L12 5"),
                shape("M5 12 L12 5 L19 12"),
            ),
        )

        /** `StopIcon` — `components/AssistantChat/ComposerButtons.tsx`. */
        val Stop = spec("Stop", fill = true, shapes = arrayOf(shape("M8 6h8a2 2 0 0 1 2 2v8a2 2 0 0 1 -2 2h-8a2 2 0 0 1 -2 -2v-8a2 2 0 0 1 2 -2z")))

        /** `ScratchlistToggleIcon` — `components/AssistantChat/ComposerButtons.tsx`. */
        val ScratchlistToggle = spec(
            "ScratchlistToggle", viewport = 16f, stroke = 1.5f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M3.5 2.5h6L12.5 5.5v8a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z"),
                shape("M9.5 2.5v3h3M5 8.5h6M5 11h4"),
            ),
        )

        /** `VoiceAssistantIcon` — `components/AssistantChat/ComposerButtons.tsx`. */
        val VoiceAssistant = spec(
            "VoiceAssistant", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M12 6v12"),
                shape("M8 9v6"),
                shape("M16 9v6"),
                shape("M4 11v2"),
                shape("M20 11v2"),
            ),
        )

        /** `ChevronIcon` — `components/AssistantChat/ComposerButtons.tsx`. */
        val ComposerChevron = spec("ComposerChevron", viewport = 10f, stroke = 1.5f, cap = StrokeCap.Round, shapes = arrayOf(shape("M2.5 3.75L5 6.25L7.5 3.75")))

        /** `PaperclipIcon` — `components/AssistantChat/AttachmentPicker.tsx`. */
        val Paperclip = spec("Paperclip", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round, shapes = arrayOf(shape("M21.44 11.05l-8.49 8.49a5.5 5.5 0 0 1-7.78-7.78l8.49-8.49a3.5 3.5 0 0 1 4.95 4.95l-8.49 8.49a1.5 1.5 0 0 1-2.12-2.12l7.78-7.78")))

        /** `PhotoIcon` — `components/AssistantChat/AttachmentPicker.tsx`. */
        val Photo = spec(
            "Photo", stroke = 1.8f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M6 4h12a3 3 0 0 1 3 3v10a3 3 0 0 1 -3 3h-12a3 3 0 0 1 -3 -3v-10a3 3 0 0 1 3 -3z"),
                shape("M7 9.5a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0 -3 0z"),
                shape("m3 16 4.5-4.5a2 2 0 0 1 2.8 0l2.2 2.2 1.2-1.2a2 2 0 0 1 2.8 0L21 15.9"),
            ),
        )

        /** `CameraIcon` — `components/AssistantChat/AttachmentPicker.tsx`. */
        val Camera = spec(
            "Camera", stroke = 1.8f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M4 8.5A2.5 2.5 0 0 1 6.5 6H8l1.2-2h5.6L16 6h1.5A2.5 2.5 0 0 1 20 8.5v8A2.5 2.5 0 0 1 17.5 19h-11A2.5 2.5 0 0 1 4 16.5Z"),
                shape("M8.75 12.5a3.25 3.25 0 1 0 6.5 0a3.25 3.25 0 1 0 -6.5 0z"),
            ),
        )

        /** `FileIcon` — `components/AssistantChat/AttachmentPicker.tsx`. */
        val File = spec(
            "File", stroke = 1.8f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M6 3h8l4 4v14H6z"),
                shape("M14 3v5h5M9 13h6M9 17h6"),
            ),
        )

        /** `FolderIcon` — `components/NewSession/DirectorySection.tsx`. */
        val Folder = spec("Folder", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round, shapes = arrayOf(shape("M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z")))

        /** `RemoveIcon` — `components/AssistantChat/AttachmentItem.tsx`. */
        val AttachmentRemove = spec(
            "AttachmentRemove", viewport = 12f, stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M3 3L9 9"),
                shape("M9 3L3 9"),
            ),
        )

        /** `ErrorIcon` — `components/AssistantChat/AttachmentItem.tsx`. */
        val AttachmentError = spec(
            "AttachmentError", viewport = 16f,
            shapes = arrayOf(
                shape("M2 8a6 6 0 1 0 12 0a6 6 0 1 0 -12 0z", stroke = true, strokeWidth = 1.5f),
                shape("M8 5v4", stroke = true, strokeWidth = 1.5f, cap = StrokeCap.Round),
                shape("M7.25 11a0.75 0.75 0 1 0 1.5 0a0.75 0.75 0 1 0 -1.5 0z", fill = true),
            ),
        )

        /** `DragHandleIcon` — `components/AssistantChat/AttachmentItem.tsx`. */
        val AttachmentDrag = spec(
            "AttachmentDrag", viewport = 14f, fill = true,
            shapes = arrayOf(
                shape("M3 3a1 1 0 1 0 2 0a1 1 0 1 0 -2 0z"),
                shape("M9 3a1 1 0 1 0 2 0a1 1 0 1 0 -2 0z"),
                shape("M3 7a1 1 0 1 0 2 0a1 1 0 1 0 -2 0z"),
                shape("M9 7a1 1 0 1 0 2 0a1 1 0 1 0 -2 0z"),
                shape("M3 11a1 1 0 1 0 2 0a1 1 0 1 0 -2 0z"),
                shape("M9 11a1 1 0 1 0 2 0a1 1 0 1 0 -2 0z"),
            ),
        )

        /** `ShareIcon` — `components/AssistantChat/messages/ShareTurnButton.tsx`. */
        val ShareTurn = spec(
            "ShareTurn", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M15 5a3 3 0 1 0 6 0a3 3 0 1 0 -6 0z"),
                shape("M3 12a3 3 0 1 0 6 0a3 3 0 1 0 -6 0z"),
                shape("M15 19a3 3 0 1 0 6 0a3 3 0 1 0 -6 0z"),
                shape("M8.6 10.7 15.4 6.3"),
                shape("M8.6 13.3 15.4 17.7"),
            ),
        )

        /** `PinIcon` — `components/SessionActionMenu.tsx`. */
        val Pin = spec(
            "Pin", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M12 17v5"),
                shape("M5 17h14"),
                shape("M7 4V2h10v2l-2 5v4l2 2H7l2-2V9Z"),
            ),
        )

        /** `PinIcon` — `components/SessionActionMenu.tsx`. */
        val PinFilled = spec(
            "PinFilled", fill = true, stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M12 17v5"),
                shape("M5 17h14"),
                shape("M7 4V2h10v2l-2 5v4l2 2H7l2-2V9Z"),
            ),
        )

        /** `TrashIcon` — `components/SessionActionMenu.tsx`. */
        val Trash = spec(
            "Trash", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M3 6h18"),
                shape("M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"),
                shape("M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"),
                shape("M10 11L10 17"),
                shape("M14 11L14 17"),
            ),
        )

        /** `EditIcon` — `components/SessionActionMenu.tsx`. */
        val Edit = spec(
            "Edit", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"),
                shape("m15 5 4 4"),
            ),
        )

        /** `UnreadIcon` — `components/SessionActionMenu.tsx`. */
        val Unread = spec("Unread", shapes = arrayOf(shape("M8 12a4 4 0 1 0 8 0a4 4 0 1 0 -8 0z", fill = true)))

        /** `DownloadIcon` — `components/SessionActionMenu.tsx`. */
        val Download = spec(
            "Download", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"),
                shape("M7 10 L12 15 L17 10"),
                shape("M12 15L12 3"),
            ),
        )

        /** `ReopenIcon` — `components/SessionActionMenu.tsx`. */
        val Reopen = spec(
            "Reopen", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"),
                shape("M3 3v5h5"),
            ),
        )

        /** `SyncIcon` — `components/SessionActionMenu.tsx`. */
        val Sync = spec(
            "Sync", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M3 12a9 9 0 0 1 15-6.7L21 8"),
                shape("M21 3v5h-5"),
                shape("M21 12a9 9 0 0 1-15 6.7L3 16"),
                shape("M3 21v-5h5"),
            ),
        )

        /** `TranslateIcon` — `components/SessionActionMenu.tsx`. */
        val Translate = spec(
            "Translate", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("m5 8 6 6"),
                shape("m4 14 6-6 2-3"),
                shape("M2 5h12"),
                shape("M7 2h1"),
                shape("m22 22-5-10-5 10"),
                shape("M14 18h6"),
            ),
        )

        /** `ClockIcon` — `components/AssistantChat/QueuedMessagesBar.tsx`. */
        val QueueClock = spec(
            "QueueClock", viewport = 16f,
            shapes = arrayOf(
                shape("M2 8a6 6 0 1 0 12 0a6 6 0 1 0 -12 0z", stroke = true, strokeWidth = 1.5f),
                shape("M8 5v3.5l2.5 1.5", stroke = true, strokeWidth = 1.5f, cap = StrokeCap.Round, join = StrokeJoin.Round),
            ),
        )

        /** `SteerIcon` — `components/AssistantChat/QueuedMessagesBar.tsx`. */
        val QueueSteer = spec("QueueSteer", viewport = 16f, shapes = arrayOf(shape("M9.5 1 3 9h3.8L6 15l6.5-8H8.7L9.5 1Z", stroke = true, strokeWidth = 1.2f, join = StrokeJoin.Round)))

        /** `PencilIcon` — `components/AssistantChat/ScratchlistPanel.tsx`. */
        val QueueEdit = spec("QueueEdit", viewport = 16f, shapes = arrayOf(shape("M11.5 2.5a1.414 1.414 0 0 1 2 2L5 13H3v-2L11.5 2.5Z", stroke = true, strokeWidth = 1.4f, cap = StrokeCap.Round, join = StrokeJoin.Round)))

        /** `TerminalIcon` — `components/ToolCard/icons.tsx`. */
        val ToolTerminal = spec(
            "ToolTerminal", stroke = 1.8f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2v-12a2 2 0 0 1 2 -2z"),
                shape("M7 9l3 3-3 3"),
                shape("M11 15h6"),
            ),
        )

        /** `SearchIcon` — `components/ToolCard/icons.tsx`. */
        val ToolSearch = spec(
            "ToolSearch", stroke = 1.8f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M5 11a6 6 0 1 0 12 0a6 6 0 1 0 -12 0z"),
                shape("M20 20l-3.5-3.5"),
            ),
        )

        /** `EyeIcon` — `components/ToolCard/icons.tsx`. */
        val ToolEye = spec(
            "ToolEye", stroke = 1.8f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M2.5 12s3.5-7 9.5-7 9.5 7 9.5 7-3.5 7-9.5 7-9.5-7-9.5-7z"),
                shape("M9.5 12a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0 -5 0z"),
            ),
        )

        /** `FileDiffIcon` — `components/ToolCard/icons.tsx`. */
        val ToolFileDiff = spec(
            "ToolFileDiff", stroke = 1.8f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M14 2H7a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7z"),
                shape("M14 2v5h5"),
                shape("M9 12h2"),
                shape("M9 16h6"),
                shape("M13 12h2"),
            ),
        )

        /** `GlobeIcon` — `components/ToolCard/icons.tsx`. */
        val ToolGlobe = spec(
            "ToolGlobe", stroke = 1.8f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M3 12a9 9 0 1 0 18 0a9 9 0 1 0 -18 0z"),
                shape("M3 12h18"),
                shape("M12 3a12 12 0 0 1 0 18"),
                shape("M12 3a12 12 0 0 0 0 18"),
            ),
        )

        /** `ClipboardIcon` — `components/ToolCard/icons.tsx`. */
        val ToolClipboard = spec(
            "ToolClipboard", stroke = 1.8f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M9 3h6a1 1 0 0 1 1 1v2a1 1 0 0 1 -1 1h-6a1 1 0 0 1 -1 -1v-2a1 1 0 0 1 1 -1z"),
                shape("M9 7H7a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-2"),
            ),
        )

        /** `BulbIcon` — `components/ToolCard/icons.tsx`. */
        val ToolBulb = spec(
            "ToolBulb", stroke = 1.8f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M9 18h6"),
                shape("M10 22h4"),
                shape("M8 10a4 4 0 1 1 8 0c0 1.6-.8 2.4-1.7 3.4-.6.7-1.3 1.4-1.3 2.6h-2c0-1.2-.7-1.9-1.3-2.6C8.8 12.4 8 11.6 8 10z"),
            ),
        )

        /** `PuzzleIcon` — `components/ToolCard/icons.tsx`. */
        val ToolPuzzle = spec("ToolPuzzle", stroke = 1.8f, cap = StrokeCap.Round, join = StrokeJoin.Round, shapes = arrayOf(shape("M9 3a2 2 0 0 1 2 2v1h2V5a2 2 0 1 1 4 0v3h-3v2h1a2 2 0 1 1 0 4h-1v2h3v3H6a2 2 0 0 1-2-2v-3h3v-2H6a2 2 0 1 1 0-4h1V8H4V5a2 2 0 0 1 2-2h3z")))

        /** `RocketIcon` — `components/ToolCard/icons.tsx`. */
        val ToolRocket = spec(
            "ToolRocket", stroke = 1.8f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M12 2c4 1 6 4 7 8-2 1-4 2-7 2s-5-1-7-2c1-4 3-7 7-8z"),
                shape("M9 14l-2 6 5-3"),
                shape("M15 14l2 6-5-3"),
                shape("M10.8 8.5a1.2 1.2 0 1 0 2.4 0a1.2 1.2 0 1 0 -2.4 0z"),
            ),
        )

        /** `SparklesIcon` — `components/ToolCard/icons.tsx`. */
        val ToolSparkles = spec(
            "ToolSparkles", stroke = 1.8f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M12 3l1.1 3.2L16 7.3l-2.9 1.1L12 11.6l-1.1-3.2L8 7.3l2.9-1.1L12 3z"),
                shape("M18.5 11.5l.6 1.8 1.8.6-1.8.6-.6 1.8-.6-1.8-1.8-.6 1.8-.6.6-1.8z"),
                shape("M6 13l.9 2.6 2.6.9-2.6.9L6 20l-.9-2.6-2.6-.9 2.6-.9L6 13z"),
            ),
        )

        /** `WrenchIcon` — `components/ToolCard/icons.tsx`. */
        val ToolWrench = spec("ToolWrench", stroke = 1.8f, cap = StrokeCap.Round, join = StrokeJoin.Round, shapes = arrayOf(shape("M21 7a5 5 0 0 1-7 4L7 18a2 2 0 0 1-3-3l7-7a5 5 0 0 1 6-6l-3 3 4 4 3-3z")))

        /** `QuestionIcon` — `components/ToolCard/icons.tsx`. */
        val ToolQuestion = spec(
            "ToolQuestion", stroke = 1.8f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M3 12a9 9 0 1 0 18 0a9 9 0 1 0 -18 0z"),
                shape("M9.5 9a2.5 2.5 0 1 1 4.1 1.9c-.9.7-1.6 1.3-1.6 2.6"),
                shape("M12 17h.01"),
            ),
        )

        /** `UsersIcon` — `components/ToolCard/icons.tsx`. */
        val ToolUsers = spec(
            "ToolUsers", stroke = 1.8f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"),
                shape("M5 7a4 4 0 1 0 8 0a4 4 0 1 0 -8 0z"),
                shape("M22 21v-2a4 4 0 0 0-3-3.87"),
                shape("M16 3.13a4 4 0 0 1 0 7.75"),
            ),
        )

        /** `MessageSquareIcon` — `components/ToolCard/icons.tsx`. */
        val ToolMessageSquare = spec("ToolMessageSquare", stroke = 1.8f, cap = StrokeCap.Round, join = StrokeJoin.Round, shapes = arrayOf(shape("M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z")))

        /** `AlertTriangleIcon` — `components/ToolCard/icons.tsx`. */
        val ToolAlertTriangle = spec(
            "ToolAlertTriangle", stroke = 1.8f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"),
                shape("M12 9v4"),
                shape("M12 17h.01"),
            ),
        )

        /** `ToolStatusIcon` — `components/ToolCard/ToolCard.tsx`. */
        val ToolStatusDone = spec(
            "ToolStatusDone", viewport = 16f,
            shapes = arrayOf(
                shape("M2 8a6 6 0 1 0 12 0a6 6 0 1 0 -12 0z", stroke = true, strokeWidth = 1.5f),
                shape("M5.2 8.3l1.8 1.8 3.8-4", stroke = true, strokeWidth = 1.5f, cap = StrokeCap.Round, join = StrokeJoin.Round),
            ),
        )

        /** `ToolStatusIcon` — `components/ToolCard/ToolCard.tsx`. */
        val ToolStatusError = spec(
            "ToolStatusError", viewport = 16f,
            shapes = arrayOf(
                shape("M2 8a6 6 0 1 0 12 0a6 6 0 1 0 -12 0z", stroke = true, strokeWidth = 1.5f),
                shape("M5.6 5.6l4.8 4.8M10.4 5.6l-4.8 4.8", stroke = true, strokeWidth = 1.5f, cap = StrokeCap.Round),
            ),
        )

        /** `ToolStatusIcon` — `components/ToolCard/ToolCard.tsx`. */
        val ToolStatusPending = spec(
            "ToolStatusPending", viewport = 16f,
            shapes = arrayOf(
                shape("M6 7h4a1.5 1.5 0 0 1 1.5 1.5v3a1.5 1.5 0 0 1 -1.5 1.5h-4a1.5 1.5 0 0 1 -1.5 -1.5v-3a1.5 1.5 0 0 1 1.5 -1.5z", stroke = true, strokeWidth = 1.5f),
                shape("M6 7V5.8a2 2 0 0 1 4 0V7", stroke = true, strokeWidth = 1.5f, cap = StrokeCap.Round),
            ),
        )

        /** `ToolStatusIcon` — `components/ToolCard/ToolCard.tsx`. */
        val ToolStatusRunning = spec(
            "ToolStatusRunning",
            shapes = arrayOf(
                shape("M3 12a9 9 0 1 0 18 0a9 9 0 1 0 -18 0z", stroke = true, strokeWidth = 2.5f, alpha = 0.25f),
                shape("M21 12a9 9 0 0 0-9-9", stroke = true, strokeWidth = 2.5f, cap = StrokeCap.Round, alpha = 0.75f),
            ),
        )

        /** `DetailsIcon` — `components/ToolCard/ToolCard.tsx`. */
        val ToolDetails = spec("ToolDetails", viewport = 16f, shapes = arrayOf(shape("M6 3l5 5-5 5", stroke = true, strokeWidth = 1.5f, cap = StrokeCap.Round, join = StrokeJoin.Round)))

        /** `CliIcon` — `components/CliOutputBlock.tsx`. */
        val CliOutput = spec(
            "CliOutput", viewport = 16f,
            shapes = arrayOf(
                shape("M3 4.5l3 3-3 3", stroke = true, strokeWidth = 1.5f, cap = StrokeCap.Round, join = StrokeJoin.Round),
                shape("M8.5 10.5h4", stroke = true, strokeWidth = 1.5f, cap = StrokeCap.Round),
            ),
        )

        /** `ChevronIcon` — `components/assistant-ui/reasoning.tsx`. */
        val ReasoningChevron = spec("ReasoningChevron", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round, shapes = arrayOf(shape("M9 18 L15 12 L9 6")))

    }
}
