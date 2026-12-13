package app.hapi.companion.specimens

import android.view.View
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpRect
import androidx.compose.ui.unit.dp
import app.hapi.companion.feature.home.HomeTopBar
import app.hapi.companion.feature.sessions.MachineFilterUi
import app.hapi.companion.feature.sessions.RunningBucket
import app.hapi.companion.feature.sessions.SessionBucketUi
import app.hapi.companion.feature.sessions.SessionBuckets
import app.hapi.companion.feature.sessions.SessionListViewModel
import app.hapi.companion.feature.sessions.SessionRowUi
import app.hapi.companion.feature.sessions.SessionRows
import app.hapi.companion.feature.sessions.SessionSectionKind
import app.hapi.companion.feature.sessions.SessionSectionUi
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.protocol.wire.AttachedJob
import app.hapi.protocol.wire.LastModelError
import app.hapi.protocol.wire.PendingRequest
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SessionSummaryMetadata
import app.hapi.protocol.wire.TodoProgress
import app.hapi.protocol.wire.WorktreeMetadata
import com.github.takahirom.roborazzi.ExperimentalRoborazziApi
import com.github.takahirom.roborazzi.captureScreenRoboImage
import java.time.ZoneId
import java.time.ZonedDateTime
import java.util.TimeZone
import kotlin.math.abs
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import org.junit.After
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The web client's session rows in every state the row has, measured and
 * looked at against `_style-parity/web-ref/rows/` (`rows-shoot.cjs` over a
 * hub seeded with `REF_ROW_STATES=1`): the section of sessions pinned
 * everywhere, the "in progress" section, a directory of seventeen rows —
 * unread, working, waiting, todos, a scheduled message, a repeat task,
 * attached jobs, a model error, an archived session, an old one, a worktree,
 * a title too long — and its fold. The data is the seed's, the clock its
 * shooting hour.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "zh-rCN-w412dp-h915dp-xxhdpi")
@OptIn(ExperimentalRoborazziApi::class)
class SessionRowsSpecimenTest {
    @get:Rule val compose = createComposeRule()

    private lateinit var view: View
    private lateinit var zoneBefore: TimeZone

    /** The shooting hour: 09:35 on 2026-11-30, in Shanghai. */
    private val zone: ZoneId = ZoneId.of("Asia/Shanghai")
    private val now = ZonedDateTime.of(2026, 11, 30, 9, 35, 0, 0, zone).toInstant().toEpochMilli()
    private val minute = 60_000L
    private fun ago(minutes: Long) = now - minutes * minute

    private val machine = MachineFilterUi(id = "ref-machine", label = "ref-mach", sessionCount = 31)

    /** The directory of the seed's state rows, with every state the web's row has; the seed's order. */
    private val directory = "/Users/me/code/row-states"
    private val HEADER = "directory-header-ref-machine::$directory"
    private val rows: List<SessionRowUi> by lazy {
        listOf(
            row("rs-project-pin", "Row: pinned in this project", "claude", 200) { it.copy(pinned = true, active = false) },
            row("rs-unread", "Row: unread", "codex", 6, unread = true),
            row("rs-working", "Row: working", "pi", 7) { it.copy(thinking = true) },
            row("rs-working-unread", "Row: working and unread", "claude", 8, unread = true) { it.copy(thinking = true) },
            row("rs-approval", "Row: waiting for approval", "opencode", 4) { it.pending("Bash", "permission", 4) },
            row("rs-answer", "Row: waiting for your answer", "claude", 4) { it.pending("AskUserQuestion", "input", 4) },
            row("rs-error", "Row: model error", "claude", 19) {
                it.copy(
                    metadata = it.metadata?.copy(
                        lastModelError = LastModelError(
                            eventId = "err-ref-1", kind = "rate_limit", transient = true, rawSnippet = "429 Too Many Requests",
                            atTs = ago(19), priorAssistantClaimsDone = false,
                        ),
                    ),
                )
            },
            row("rs-todo", "Row: todos 2 of 5", "codex", 29) { it.copy(todoProgress = TodoProgress(2, 5)) },
            row("rs-task", "Row: repeat task", "pi", 44) { it.copy(activeTaskCount = 1) },
            row("rs-scheduled", "Row: scheduled message", "claude", 54) { it.copy(futureScheduledMessageCount = 1) },
            row("rs-import", "Row: importing files", "claude", 189) {
                it.copy(attachedJob = job(startedAgo = 189, heartbeatAgo = 0) { copy(done = 12.0, total = 30.0, unit = "files") })
            },
            row("rs-old", "Row: two weeks ago", "claude", updatedAt = ZonedDateTime.of(2026, 11, 16, 14, 0, 0, 0, zone).toInstant().toEpochMilli()),
            row("rs-plain", "Row: plain", "claude", 14) { it.copy(active = false) },
            row("rs-archived", "Row: archived", "opencode", 39) { it.copy(active = false) },
            row("rs-worktree", "Row: in a worktree", "pi", 62, path = "/Users/me/code/.worktrees/rows") {
                it.copy(
                    active = false,
                    metadata = it.metadata?.copy(
                        worktree = WorktreeMetadata(basePath = directory, branch = "feat/rows", name = "feat/rows", worktreePath = "/Users/me/code/.worktrees/rows"),
                    ),
                )
            },
            row("rs-stale-job", "Row: stale job", "codex", 304) {
                it.copy(active = false, attachedJob = job(startedAgo = 304, heartbeatAgo = 26) { copy(remaining = 18.0, total = 30.0, unit = "files") })
            },
            row("rs-long", "Row: a title long enough that the list has to cut it off with an ellipsis", "codex", 26 * 60) { it.copy(active = false) },
        )
    }

    /** Pinned everywhere: its own section, named by its project. */
    private val pinned: SessionRowUi by lazy {
        row("rs-global-pin", "Pinned: release checklist", "claude", 19, path = "/Users/me/code/release-check") {
            it.copy(active = false, globalPinned = true, todoProgress = TodoProgress(1, 3))
        }
    }

    /** The directories after it, each folded up. */
    private val others: List<SessionSectionUi> by lazy {
        listOf(
            "speedcat/fx-event-compact-summary" to "claude",
            "notes/fx-agy-tool-action-run-command" to "codex",
            "speedcat/fx-agy-message" to "claude",
            "hapi/fx-codex-shared-plan-available" to "codex",
            "notes/fx-codex-review-verdict" to "codex",
        ).mapIndexed { index, (name, flavor) ->
            val path = "/Users/me/code/$name"
            SessionSectionUi(
                SessionSectionKind.DIRECTORY,
                listOf(row("other-$index", "fx: ${name.substringAfter('/')}", flavor, 12L + index) { it.copy(active = false) }),
                title = if (index == 2) "$name · ref-mach" else name,
                key = "ref-machine::$path",
                collapsed = true,
            )
        }
    }

    @Before
    fun fixTheZone() {
        zoneBefore = TimeZone.getDefault()
        TimeZone.setDefault(TimeZone.getTimeZone(zone))
    }

    @After
    fun restoreTheZone() {
        TimeZone.setDefault(zoneBefore)
    }

    // ------------------------------------------------------------ measured --

    /**
     * The tall shot's geometry (the web's `home-rows-tall.styles.json`, its
     * header 48 tall): the pinned section is a 32px header and, 4px under it,
     * its rows; the directory a 36px header, 4px, its rows 2px apart — 40
     * tall with one line, 49 with a job line, 54 with a line under the
     * title — and a hairline between its pinned session and the rest.
     */
    @Test
    @Config(qualifiers = "zh-rCN-w412dp-h2200dp-xxhdpi")
    fun theRowsSitWhereTheWebPutsThem() {
        show(SpecimenTheme.Light, tall = true, unfold = true)
        assertBox("section-header-pinned", 6, 48, 398, 32, "the pinned section's header")
        assertBox("session-row-rs-global-pin", 22, 84, 382, 54, "the pinned row: two lines")
        assertBox(HEADER, 6, 146, 398, 36, "the directory's header, 4px under the pinned section")
        // 4px under the header; 40px a row, 2px between two.
        assertBox("session-row-rs-project-pin", 22, 186, 382, 40, "the first row")
        assertBox("session-row-rs-unread", 22, 239, 382, 40, "after the hairline (4 above it, 6 under)")
        assertBox("session-row-rs-working", 22, 281, 382, 40, "the next row")
        assertBox("session-row-rs-import", 22, 617, 382, 49, "a row with a job line: 11px and 2px more")
        assertBox("session-row-rs-worktree", 22, 794, 382, 54, "a row with a line under the title: 16px and 2px more")
        assertBox("session-row-rs-long", 22, 901, 382, 40, "the last row")

        assertBox("session-row-rs-plain", 22, 710, 382, 40, "a one-line row")
        // The web's time label (`formatRelativeTime`), read off the rows.
        assertEquals("14分钟前", text("session-time", "session-row-rs-plain"))
        assertEquals("2026/11/16", text("session-time", "session-row-rs-old"), "past a week: the date")
        assertEquals("3小时前", text("session-time", "session-row-rs-import"))
        assertEquals("1天前", text("session-time", "session-row-rs-long"))

        // The first line's middle is 20px under the row's top: every mark sits on it —
        // the 8px dot of unread and of a model error, the 14px icons, the time —
        // and what trails ends 8px in from the row's right edge (web `pr-2`).
        assertPart("session-time", "session-row-rs-plain", right = 396)
        assertPart("session-unread", "session-row-rs-unread", width = 8)
        assertPart("session-model-error", "session-row-rs-error", width = 8)
        assertPart("session-request-permission", "session-row-rs-approval", width = 14)
        assertPart("session-request-input", "session-row-rs-answer", width = 14)
        assertPart("session-activity", "session-row-rs-working", width = 14)
        assertEquals("2/5", text("session-todo", "session-row-rs-todo"), "todos still to do")
        assertNull(text("session-todo", "session-row-rs-plain"), "no todos, nothing to count")
    }

    // ------------------------------------------------------------ specimens --

    /** The phone: the directory shows eight rows, then "Expand 8". */
    @Test
    fun foldedLight() = folded(SpecimenTheme.Light)
    @Test
    fun foldedDark() = folded(SpecimenTheme.Dark)
    @Test
    fun foldedOled() = folded(SpecimenTheme.Oled)

    /** The directory unfolded: two presses of "Expand", as the web's shot was taken. */
    @Test
    @Config(qualifiers = "zh-rCN-w412dp-h2200dp-xxhdpi")
    fun tallLight() = tall(SpecimenTheme.Light)
    @Test
    @Config(qualifiers = "zh-rCN-w412dp-h2200dp-xxhdpi")
    fun tallDark() = tall(SpecimenTheme.Dark)
    @Test
    @Config(qualifiers = "zh-rCN-w412dp-h2200dp-xxhdpi")
    fun tallOled() = tall(SpecimenTheme.Oled)

    private fun folded(theme: SpecimenTheme) {
        show(theme)
        assertEquals(1, count("session-row-rs-todo"), "the eighth row is the last one shown")
        assertEquals(0, count("session-row-rs-task"), "the ninth is folded away")
        assertEquals("展开 8 个", text("session-fold-more"), "eight are hidden: the button offers as many")
        assertEquals(0, count("session-fold-fewer"), "nothing to fold back yet")
        // The standard status mode: the word after the request mark, and the count at the end of the line.
        assertEquals(2, count("session-pending-word"))
        assertEquals(2, count("session-pending-count"))
        assertEquals("待处理 1", text("session-pending-count"), "the count reads: the word, the number")
        // The button: 10 in from the rows' edge, 26 tall, 4px under the last
        // row (web `home-rows.styles.json`: 32,537 364×26); the arrow and the
        // words together sit in its middle.
        assertBox("session-fold-more", 32, 537, 364, 26, "the fold's button")
        val button = compose.onNodeWithTag("session-fold-more", useUnmergedTree = true).fetchSemanticsNode().rect()
        val words = compose.onNodeWithTag("session-fold-more-text", useUnmergedTree = true).fetchSemanticsNode().rect()
        // The arrow (12px) and its 4px gap come before the words: the cluster's middle is 8px left of the words'.
        val cluster = (words.left.value + words.right.value) / 2 - 8
        val middle = (button.left.value + button.right.value) / 2
        assertTrue(abs(cluster - middle) <= 1.5f, "the arrow and the words together in the button's middle: $cluster vs $middle")
        capture("rows-folded", theme)
    }

    private fun tall(theme: SpecimenTheme) {
        show(theme, tall = true)
        compose.onNodeWithTag("session-fold-more").performClick()
        compose.waitForIdle()
        assertEquals("展开 1 个", text("session-fold-more"))
        assertEquals("收起 8 个", text("session-fold-fewer"))
        compose.onNodeWithTag("session-fold-more").performClick()
        compose.waitForIdle()
        // Whole: only the way back is offered.
        assertEquals(0, count("session-fold-more"))
        assertEquals("收起 8 个", text("session-fold-fewer"))
        assertEquals(1, count("session-row-rs-long"))
        capture("rows-tall", theme)

        // And it folds again, a step at a time.
        compose.onNodeWithTag("session-fold-fewer").performClick()
        compose.waitForIdle()
        assertEquals("展开 8 个", text("session-fold-more"))
        assertEquals("收起 1 个", text("session-fold-fewer"))
        assertEquals(1, count("session-row-rs-task"), "nine rows are shown")
        assertEquals(0, count("session-row-rs-scheduled"))
    }

    @Test
    @Config(qualifiers = "zh-rCN-w412dp-h2200dp-xxhdpi")
    fun detailedLight() {
        show(SpecimenTheme.Light, tall = true, unfold = true, detailed = true)
        // The detailed status mode explains every mark: no "pending" word, no
        // count — and the clock and the repeat mark join.
        assertEquals(0, count("session-pending-word"))
        assertEquals(0, count("session-pending-count"))
        assertEquals(1, count("session-scheduled"))
        assertEquals(1, count("session-tasks"))
        assertEquals(1, count("session-request-permission"))
        assertEquals(1, count("session-request-input"))
        // P7a: the mark speaks its queue — its label, what the request asks for,
        // and the tool waiting — so a screen reader needs no long press to reach
        // any of it. One request, so nothing is counted after the tool.
        assertEquals(
            "需要审批 · 批准： Bash",
            description("session-pending-request"),
            "the mark says what it is and what is behind it",
        )
        assertEquals("有待发送的定时消息", description("session-scheduled"))
        assertEquals("1 个任务", description("session-tasks"))
        capture("rows-tall-detailed", SpecimenTheme.Light)
    }

    @Test
    @Config(qualifiers = "zh-rCN-w412dp-h2200dp-xxhdpi")
    fun sectionsLight() {
        val buckets = SessionBuckets.bucketSessionRows(rows) { now }
        val floated = buckets.jobs + buckets.working + buckets.pending
        val parts = listOf(
            SessionBucketUi(RunningBucket.JOBS, buckets.jobs),
            SessionBucketUi(RunningBucket.WORKING, buckets.working),
            SessionBucketUi(RunningBucket.PENDING, buckets.pending),
        ).filter { it.rows.isNotEmpty() }
        assertEquals(listOf("rs-import"), buckets.jobs.map { it.id }, "a job with a live heartbeat")
        assertEquals(listOf("rs-working", "rs-working-unread"), buckets.working.map { it.id })
        assertEquals(listOf("rs-approval", "rs-answer"), buckets.pending.map { it.id })
        assertEquals(12, rows.size - floated.size, "the rest stays in the directory")

        show(
            SpecimenTheme.Light, tall = true, unfold = true,
            sections = listOf(
                SessionSectionUi(SessionSectionKind.PINNED, listOf(pinned)),
                SessionSectionUi(SessionSectionKind.IN_PROGRESS, floated, buckets = parts),
                directorySection(rows - floated.toSet()),
            ) + others,
        )
        // The web's `home-rows-tall-sections.styles.json`: the section's
        // header; 4px; a 22.5px bucket label; its rows touching, 2px between two buckets.
        assertBox("section-header-in-progress", 6, 146, 398, 32, "the in-progress header")
        assertBox("session-row-rs-import", 22, 205, 382, 67, "the job row: three lines")
        assertBox("session-row-rs-working", 22, 296, 382, 54, "the first working row, under a label and 2px")
        assertBox("session-row-rs-working-unread", 22, 350, 382, 54, "the rows of one bucket touch")
        assertBox("session-row-rs-approval", 22, 429, 382, 54, "the pending bucket, 2px under the last working row")
        // Inside the section no row repeats "pending": its bucket's label says it. The count stays.
        assertEquals(0, count("session-pending-word"))
        assertEquals(2, count("session-pending-count"))
        assertEquals("code/row-states · ref-mach", text("session-meta", "session-row-rs-working"), "a row above the directories is named by its project")
        assertEquals("feat/rows", text("session-meta", "session-row-rs-worktree"), "one in a directory, by its worktree")
        capture("rows-tall-sections", SpecimenTheme.Light)
    }

    /**
     * The open session's row (web `SessionList.tsx`'s `selected` →
     * `aria-current="page"`, painted by `index.css`'s current-row rule): a 16%
     * wash of the foreground over the canvas and its hint text lifted to 75%
     * of it, so the row the reader has open reads as one piece while the rows
     * around it stay quiet.
     */
    @Test
    @Config(qualifiers = "zh-rCN-w412dp-h915dp-xxhdpi")
    fun selectedRowLight() {
        show(SpecimenTheme.Light, selectedSessionId = "rs-unread")
        // The open row says so to assistive technology — and only it does.
        assertEquals(
            true,
            compose.onNodeWithTag("session-row-rs-unread", useUnmergedTree = true)
                .fetchSemanticsNode().config.getOrNull(SemanticsProperties.Selected),
            "the open row is the selected one",
        )
        assertNull(
            compose.onNodeWithTag("session-row-rs-working", useUnmergedTree = true)
                .fetchSemanticsNode().config.getOrNull(SemanticsProperties.Selected),
            "a row that is not open carries no selected state at all",
        )
        // The wash is the row's own: a pixel of its left padding is darker than
        // the same pixel of a plain row, which is the canvas.
        val open = rowFill("session-row-rs-unread")
        val plain = rowFill("session-row-rs-working")
        assertTrue(
            open.luminance() < plain.luminance(),
            "the open row is washed 16% toward the foreground: ${open.luminance()} vs ${plain.luminance()}",
        )
        capture("rows-selected", SpecimenTheme.Light)
    }

    // ------------------------------------------------------------- fixture --

    /** A pixel of a row's own padding: inside its wash, clear of the glyph and of the text. */
    private fun rowFill(tag: String): Color {
        val pixels = compose.pixelsOf(view, tag)
        return Color(pixels.getPixel(2, pixels.height / 2))
    }

    private fun job(startedAgo: Long, heartbeatAgo: Long, edit: AttachedJob.() -> AttachedJob = { this }) = edit(
        AttachedJob(
            key = "import", label = "Import", status = AttachedJob.STATUS_RUNNING,
            heartbeatAt = ago(heartbeatAgo), startedAt = ago(startedAgo), updatedAt = ago(heartbeatAgo),
        ),
    )

    private fun SessionSummary.pending(tool: String, kind: String, minutesAgo: Long) = copy(
        pendingRequestsCount = 1,
        pendingRequestKinds = listOf(kind),
        pendingRequests = listOf(PendingRequest(id = "req-1", kind = kind, tool = tool, since = ago(minutesAgo))),
    )

    private fun row(
        tag: String,
        title: String,
        flavor: String,
        minutesAgo: Long = 5,
        path: String = directory,
        unread: Boolean = false,
        updatedAt: Long = ago(minutesAgo),
        edit: (SessionSummary) -> SessionSummary = { it },
    ): SessionRowUi {
        val base = edit(
            SessionSummary(
                id = tag,
                active = true,
                activeAt = updatedAt - 30_000,
                updatedAt = updatedAt,
                metadata = SessionSummaryMetadata(path = path, flavor = flavor, name = title),
            ),
        )
        return SessionRowUi(
            summary = base,
            title = title,
            projectLabel = SessionListViewModel.projectLabel(base),
            worktreeLabel = SessionListViewModel.worktreeLabel(base),
            flavor = flavor,
            unread = unread,
            machine = machine,
        )
    }

    private fun directorySection(rows: List<SessionRowUi>) = SessionSectionUi(
        SessionSectionKind.DIRECTORY,
        rows,
        title = "code/row-states · ref-mach",
        key = "ref-machine::$directory",
        collapsed = false,
    )

    private fun defaultSections() = listOf(
        SessionSectionUi(SessionSectionKind.PINNED, listOf(pinned)),
        directorySection(rows),
    ) + others

    /**
     * The web's page under its 48px toolbar. [unfold] opens the directory
     * whole before anything is measured.
     */
    private fun show(
        theme: SpecimenTheme,
        tall: Boolean = false,
        unfold: Boolean = false,
        detailed: Boolean = false,
        sections: List<SessionSectionUi> = defaultSections(),
        selectedSessionId: String? = null,
    ) {
        compose.setContent {
            view = LocalView.current
            HapiTheme(darkTheme = theme.dark, dynamicColor = false, oled = theme.oled) {
                Surface(Modifier.fillMaxSize(), color = MaterialTheme.hapiTokens.bg) {
                    Column(Modifier.fillMaxSize()) {
                        HomeTopBar(
                            activeHubUrl = "https://hub.example",
                            pairedHubs = listOf("https://hub.example"),
                            hasActiveFilters = false,
                            searchExpanded = false,
                            searchQuery = "",
                            onOpenSearch = {},
                            onSearchQueryChange = {},
                            onCloseSearch = {},
                            onOpenFilters = {},
                            onSwitchHub = {},
                            onPairAnotherHub = {},
                            onOpenSettings = {},
                            onSignOut = {},
                            onNewSession = {},
                            // Two machines and no filter: the web names none of them under its toolbar.
                            machine = null,
                            // Something is unread in the reference: the web's last header button is there.
                            markAllRead = 20 to {},
                        )
                        SessionRows(
                            sections = sections,
                            previewLimit = 8,
                            detailedStatus = detailed,
                            selectedSessionId = selectedSessionId,
                            nowMs = now,
                            onOpen = { _, _ -> },
                            onLongPress = { _, _ -> },
                            onToggleGroup = {},
                        )
                    }
                }
            }
        }
        compose.waitForIdle()
        if (unfold) {
            repeat(3) {
                if (compose.onAllNodesWithTag("session-fold-more").fetchSemanticsNodes().isEmpty()) return
                compose.onNodeWithTag("session-fold-more").performClick()
                compose.waitForIdle()
            }
        }
    }

    private fun capture(name: String, theme: SpecimenTheme) {
        compose.waitForIdle()
        captureScreenRoboImage("build/outputs/roborazzi/specimens/$name-${theme.name.lowercase()}.png")
    }

    // -------------------------------------------------------------- checks --

    /** How many nodes carry [tag] (a row merges what is under it, so the tree is read unmerged). */
    private fun count(tag: String): Int = compose.onAllNodesWithTag(tag, useUnmergedTree = true).fetchSemanticsNodes().size

    /** What the first node tagged [tag] is called for assistive technology. */
    private fun description(tag: String): String? =
        compose.onAllNodesWithTag(tag, useUnmergedTree = true).fetchSemanticsNodes().firstOrNull()
            ?.config?.getOrNull(SemanticsProperties.ContentDescription)?.firstOrNull()

    /** What the first node tagged [tag] says: its own text, or else what is under it. */
    private fun text(tag: String): String? =
        compose.onAllNodesWithTag(tag, useUnmergedTree = true).fetchSemanticsNodes().firstOrNull()?.firstText()

    /** What the part tagged [part] of the row tagged [rowTag] says (a row merges what is under it). */
    /** What the part tagged [part] of the row tagged [rowTag] says; null when the row has no such part. */
    private fun text(part: String, rowTag: String): String? {
        val row = compose.onNodeWithTag(rowTag, useUnmergedTree = true).fetchSemanticsNode()
        fun find(node: SemanticsNode): SemanticsNode? {
            if (node !== row && node.config.getOrNull(SemanticsProperties.TestTag) == part) return node
            return node.children.firstNotNullOfOrNull(::find)
        }
        return find(row)?.firstText()
    }

    private fun SemanticsNode.firstText(): String? {
        config.getOrNull(SemanticsProperties.Text)?.firstOrNull()?.text?.let { return it }
        return children.firstNotNullOfOrNull { it.firstText() }
    }

    private fun androidx.compose.ui.semantics.SemanticsNode.rect(): DpRect {
        val px = compose.density.density
        fun dp(v: Float) = Dp(v / px)
        val origin = positionInRoot
        return DpRect(dp(origin.x), dp(origin.y), dp(origin.x + size.width), dp(origin.y + size.height))
    }

    /**
     * A part of a row against the web's numbers: it is centered on the row's
     * first line (its middle, 20px under the row's top — the time half a pixel
     * lower), and, when given, its right edge is [right] dp from the screen's
     * left and it is [width] dp wide.
     */
    private fun assertPart(part: String, rowTag: String, right: Int? = null, width: Int? = null) {
        val row = compose.onNodeWithTag(rowTag, useUnmergedTree = true).fetchSemanticsNode().rect()
        val rect = part(part, rowTag).rect()
        val middle = (rect.top.value + rect.bottom.value) / 2 - row.top.value
        assertTrue(abs(middle - 20f) <= 1.3f, "$part of $rowTag: expected its middle 20dp under the row's top, is $middle")
        if (right != null) {
            val edge = row.right.value - rect.right.value
            // Measured from the row's right edge, where the fonts of two systems cannot differ.
            assertTrue(abs(edge - (row.right.value - right)) <= 1.3f, "$part of $rowTag: expected its right edge $right dp from the screen's left, is ${rect.right.value}")
        }
        if (width != null) {
            val wide = rect.right.value - rect.left.value
            assertTrue(abs(wide - width) <= 1.3f, "$part of $rowTag: expected it $width dp wide, is $wide")
        }
    }

    private fun part(part: String, rowTag: String): androidx.compose.ui.semantics.SemanticsNode {
        val row = compose.onNodeWithTag(rowTag, useUnmergedTree = true).fetchSemanticsNode()
        fun find(node: androidx.compose.ui.semantics.SemanticsNode): androidx.compose.ui.semantics.SemanticsNode? {
            if (node !== row && node.config.getOrNull(SemanticsProperties.TestTag) == part) return node
            return node.children.firstNotNullOfOrNull(::find)
        }
        return find(row) ?: error("no $part in $rowTag")
    }

    private fun assertBox(tag: String, x: Int, y: Int, width: Int, height: Int, message: String) {
        val rect = compose.onNodeWithTag(tag, useUnmergedTree = true).fetchSemanticsNode().rect()
        val actual = listOf(rect.left, rect.top, rect.right - rect.left, rect.bottom - rect.top)
        val expected = listOf(x, y, width, height).map { it.dp }
        assertTrue(
            actual.zip(expected).all { (a, e) -> abs(a.value - e.value) <= 1.2f },
            "$message: expected x ${expected.joinToString(" ")} (x y w h), was ${actual.joinToString(" ")}",
        )
    }
}
