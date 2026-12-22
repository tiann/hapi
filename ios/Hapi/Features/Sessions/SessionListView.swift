import HapiClient
import HapiProtocol
import HapiUI
import Observation
import SwiftUI

/// The session list (A-M2a) — standalone screen: navigation and hub chrome
/// stay outside; taps surface through `onOpenSession`.
///
/// Inventory (mirrors the web sidebar semantics via the Android port):
/// - an active-filter summary, pull-to-refresh, empty/loading states;
///   home owns the filter menu and connection notice;
/// - pinned section first (the sort already puts globalPinned/pinned rows on
///   top; a header makes the boundary visible);
/// - rows follow the persisted order (Active first and the sort key, within
///   the pin tiers), except while searching;
/// - per row: a two-line-tall flavor icon whose presence badge gives every
///   state its own mark (working / background / waiting / stopped); title with trailing
///   relative `updatedAt` (unread: semibold title + accent time, no dot so
///   the badge stays the only dot); a quiet second line has project left and an attention symbol right
///   (a running attached job takes the project's place; under a project header the project
///   gives way to a worktree or group summary). No preview, todo progress,
///   machine/path details or spinners. Disconnected rows are not dimmed;
/// - swipe actions: leading pin/mark-read, trailing archive or delete/reopen;
/// - long-press context menu → rename, pin (none/project/global), then
///   archive for active sessions or reopen/delete for inactive ones (web
///   `SessionActionMenu`), with optimistic store updates; failures land in
///   an alert.
struct SessionListView: View {
    @Environment(\.hapiTheme) private var theme
    @Environment(\.scenePhase) private var scenePhase
    @ScaledMetric(relativeTo: .body) private var iconSize: CGFloat = 30
    @ScaledMetric(relativeTo: .footnote) private var statusSlotSize: CGFloat = 16
    let model: SessionListModel
    var selection: Binding<String?>? = nil
    let onOpenSession: (String) -> Void

    @State private var renameTarget: SessionRowUI?
    @State private var renameText = ""
    @State private var deleteTarget: SessionRowUI?
    @State private var dissolveTarget: GroupDissolvePrompt?
    /// Snapshot kept while a pushed chat covers the list (see `sessionList`).
    @State private var frozenSnapshot: SessionListSnapshot?
    /// Snapshot held while the user is actively dragging/decelerating the list,
    /// so background SSE churn never triggers mid-scroll diffing/hitches.
    @State private var scrollFrozenSnapshot: SessionListSnapshot?
    /// Single minute-granular clock shared by all visible row timestamps and
    /// attached-job labels, replacing per-row `TimelineView` timers.
    @State private var timeClock = RelativeTimeClock()

    var body: some View {
        // Leaf timestamp labels own their minute-tick reads; the list itself
        // only changes with the data.
        Group {
            sessionList
        }
        .safeAreaInset(edge: .top, spacing: 0) {
            SessionFilterBar(model: model, isFrozen: frozenSnapshot != nil)
        }
        .task {
            // Explicit fetch on entry: the snapshot may be stale and a
            // `resume: ok` handshake deliberately skips the REST resync.
            if selection != nil {
                await model.refreshOnFirstAppearance()
            } else {
                await model.refresh()
            }
        }
        .task {
            await timeClock.run()
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { timeClock.refreshNow() }
        }
        .onChange(of: model.interactionVersion) { _, _ in
            scrollFrozenSnapshot = nil
        }
        .onChange(of: model.isRefreshing) { _, _ in
            scrollFrozenSnapshot = nil
        }
        .task(id: model.searchQuery) {
            await model.runContentSearch()
        }
        .refreshable {
            await model.refresh()
        }
        .alert(
            model.actionErrorTitle ?? String(localized: "Action failed"),
            isPresented: Binding(
                get: { model.actionError != nil },
                set: { presented in
                    if !presented {
                        model.actionError = nil
                        model.actionErrorTitle = nil
                    }
                }
            )
        ) {
            Button("OK") {
                model.actionError = nil
                model.actionErrorTitle = nil
            }
        } message: {
            Text(model.actionError ?? "")
        }
        .alert(
            "Rename Session",
            isPresented: Binding(
                get: { renameTarget != nil },
                set: { if !$0 { renameTarget = nil } }
            ),
            presenting: renameTarget
        ) { row in
            TextField("Session name", text: $renameText)
            Button("Cancel", role: .cancel) {}
            Button("Save") {
                let name = renameText.trimmingCharacters(in: .whitespacesAndNewlines)
                // An untouched title must not freeze an agent-generated one.
                if name != row.title {
                    model.renameSession(sessionId: row.id, name: name)
                }
            }
            .disabled(!SessionNameRules.isValid(renameText))
        }
        .alert(
            "Delete Session",
            isPresented: Binding(
                get: { deleteTarget != nil },
                set: { if !$0 { deleteTarget = nil } }
            ),
            presenting: deleteTarget
        ) { row in
            Button("Delete", role: .destructive) {
                model.deleteSession(sessionId: row.id)
            }
            Button("Cancel", role: .cancel) {}
        } message: { row in
            Text(SessionNameRules.deleteMessage(title: row.title))
        }
        .alert(
            "Dissolve group",
            isPresented: Binding(
                get: { dissolveTarget != nil },
                set: { if !$0 { dissolveTarget = nil } }
            ),
            presenting: dissolveTarget
        ) { prompt in
            Button("Archive", role: .destructive) {
                model.dissolveGroup(
                    leaderId: prompt.leaderId,
                    cleanupOnlySessionIds: prompt.cleanupOnlySessionIds
                )
            }
            Button("Cancel", role: .cancel) {}
        } message: { prompt in
            Text(prompt.description)
        }
    }

    // MARK: - List

    /// Covered by a pushed chat, the list keeps its last snapshot: on a large
    /// hub every streaming session would otherwise rebuild and diff
    /// thousands of rows nobody sees (~80 ms main-thread stalls while
    /// scrolling the chat). A side-by-side split never disappears and
    /// stays live; returning refreshes once.
    private var sessionList: some View {
        let snapshot = frozenSnapshot ?? scrollFrozenSnapshot ?? model.listSnapshot
        return KeyedContent(key: ListRenderKey(snapshot: snapshot, selectable: selection != nil,
                                               theme: theme, iconSize: iconSize,
                                               statusSlotSize: statusSlotSize,
                                               filters: model.filters, order: model.order,
                                               collapsedProjectIds: model.collapsedProjectIds,
                                               contentHits: model.contentSearchResults,
                                               isSearchingContent: model.isSearchingContent)) {
            list(snapshot)
        }
        .equatable()
        .onAppear {
            frozenSnapshot = nil
            scrollFrozenSnapshot = nil
            timeClock.refreshNow()
        }
        .onDisappear {
            frozenSnapshot = model.listSnapshot
            scrollFrozenSnapshot = nil
        }
    }

    private func list(_ snapshot: SessionListSnapshot) -> some View {
        let hasPinned = !snapshot.pinnedItems.isEmpty
        return List(selection: selection) {
            if hasPinned {
                Section {
                    ForEach(snapshot.pinnedItems) { item in
                        equatableItem(item)
                    }
                } header: {
                    sectionHeader("Pinned")
                }
                .listSectionSeparator(.hidden, edges: .top)
            }
            if !snapshot.projectSections.isEmpty {
                ForEach(snapshot.projectSections) { section in
                    Section {
                        if !section.isCollapsed {
                            ForEach(section.items) { item in
                                equatableItem(item)
                            }
                        }
                    } header: {
                        projectSectionHeader(section)
                    }
                    .listSectionSeparator(.hidden, edges: .top)
                }
            } else if !snapshot.recentItems.isEmpty {
                // Searching renders flat relevance-ranked results.
                Section {
                    ForEach(snapshot.recentItems) { item in
                        equatableItem(item)
                    }
                }
                .listSectionSeparator(.hidden, edges: .top)
            }
            if !model.contentSearchResults.isEmpty {
                Section {
                    ForEach(model.contentSearchResults) { hit in
                        contentSearchRow(hit)
                            .listRowInsets(EdgeInsets(top: 8, leading: 16, bottom: 8, trailing: 16))
                            .listRowSeparatorTint(theme.divider)
                    }
                } header: {
                    sectionHeader("Matching Messages")
                }
                .listSectionSeparator(.hidden, edges: .top)
            } else if model.isSearchingContent && snapshot.isEmpty {
                Section {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small)
                        Text("Searching messages…")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }
                    .padding(.vertical, 8)
                }
                .listSectionSeparator(.hidden, edges: .top)
            }
        }
        .modifier(PlatformSessionListStyle())
        .modifier(ScrollPhaseFreezeModifier { scrolling in
            if scrolling {
                if scrollFrozenSnapshot == nil && frozenSnapshot == nil {
                    scrollFrozenSnapshot = model.listSnapshot
                }
            } else if scrollFrozenSnapshot != nil {
                scrollFrozenSnapshot = nil
            }
        })
        // The default plain header height leaves a blank band between
        // Pinned and Recent; headers size to their compact text instead.
        .environment(\.defaultMinListHeaderHeight, 0)
        // An explicit filter or order change starts at the top. SSE/count/name
        // changes keep this identity (and the reading position), as does chat
        // return.
        .id(ListIdentity(filters: model.filters, order: model.order))
        .accessibilityIdentifier("home.sessions")
        .overlay {
            if snapshot.isEmpty && model.contentSearchResults.isEmpty && !model.isSearchingContent {
                emptyState
                    .allowsHitTesting(false) // keep the pull-to-refresh gesture
            }
        }
    }

    private func projectSectionHeader(_ section: SessionProjectSection) -> some View {
        ProjectSectionHeaderView(
            section: section,
            theme: theme,
            onToggle: {
                withAnimation(.snappy(duration: 0.2)) {
                    model.toggleProjectSection(section.id)
                }
            }
        )
        .equatable()
        .textCase(nil)
        .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 4, trailing: 16))
    }

    private func contentSearchRow(_ hit: SessionContentSearchHit) -> some View {
        Button {
            onOpenSession(hit.session.id)
        } label: {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Text(verbatim: SessionListModel.sessionTitle(hit.session))
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    Text(hit.match.role == "user" ? String(localized: "You") : String(localized: "Agent"))
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(.secondary)
                }
                Text(hit.match.snippet)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    /// The List evaluates every row's content (offscreen ones included) on
    /// each list change, so one streaming session cost O(all rows) per
    /// update. Items compare only what they draw and skip unchanged content.
    ///
    /// List container traits (`listRowInsets`, `listRowSeparator`, `tag`,
    /// `swipeActions`, `contextMenu`) stay outside `KeyedContent` so SwiftUI
    /// reads them directly on each `ForEach` element.
    @ViewBuilder
    private func equatableItem(_ item: SessionListItem) -> some View {
        switch item {
        case .session(let row, let group, let canDissolve):
            let membersBelow = group?.isExpanded == true
            KeyedContent(key: ItemRenderKey(
                row: row,
                group: group,
                memberIsLast: nil,
                selectable: selection != nil,
                theme: theme,
                iconSize: iconSize,
                statusSlotSize: statusSlotSize
            )) {
                rowContent(row, group: group)
            }
            .equatable()
            .tag(row.id)
            .listRowInsets(EdgeInsets(
                top: Self.rowVerticalInset,
                leading: 16,
                bottom: membersBelow ? Self.attachedLeaderBottomInset : Self.rowVerticalInset,
                trailing: 16
            ))
            .listRowSeparator(membersBelow ? .hidden : .automatic, edges: .bottom)
            // Default separator color reads heavy against these rows; the theme
            // divider is the WeChat-style faint hairline.
            .listRowSeparatorTint(theme.divider)
            .swipeActions(edge: .leading) {
                leadingSwipeActions(row)
            }
            .swipeActions(edge: .trailing) {
                trailingSwipeActions(row)
            }
            // SwiftUI builds menu content eagerly for every row, so it reads the
            // snapshot's precomputed flag instead of scanning all sessions.
            .contextMenu {
                contextMenuActions(row, allowDissolveGroup: canDissolve)
            }

        case .groupMember(let member):
            // A compact session row indented under its leader's title. Only the
            // last member draws a separator, at the top-level inset, so the
            // group reads as one block that ends there.
            KeyedContent(key: ItemRenderKey(
                row: member.row,
                group: nil,
                memberIsLast: member.isLast,
                selectable: selection != nil,
                theme: theme,
                iconSize: iconSize,
                statusSlotSize: statusSlotSize
            )) {
                rowContent(member.row, group: nil, member: member)
            }
            .equatable()
            .tag(member.id)
            .listRowInsets(EdgeInsets(
                top: Self.memberVerticalInset,
                leading: SessionRowView.memberLeading,
                bottom: member.isLast ? Self.rowVerticalInset : Self.memberVerticalInset,
                trailing: 16
            ))
            .listRowSeparator(member.isLast ? .automatic : .hidden, edges: .bottom)
            .listRowSeparatorTint(theme.divider)
            .swipeActions(edge: .leading) {
                leadingSwipeActions(member.row)
            }
            .swipeActions(edge: .trailing) {
                trailingSwipeActions(member.row)
            }
            .contextMenu {
                contextMenuActions(member.row, allowDissolveGroup: false)
            }
        }
    }

    @ViewBuilder
    private func rowContent(
        _ row: SessionRowUI,
        group: SessionGroupSummaryUI?,
        member: SessionMemberRowUI? = nil
    ) -> some View {
        if selection != nil {
            NavigationLink(value: row.id) {
                rowLabel(row, group: group, member: member)
            }
        } else {
            Button {
                onOpenSession(row.id)
            } label: {
                rowLabel(row, group: group, member: member)
            }
            .buttonStyle(.plain)
        }
    }

    /// Member rows are compact, so their insets are tighter too.
    private static var memberVerticalInset: CGFloat {
        #if targetEnvironment(macCatalyst)
        4
        #else
        8
        #endif
    }

    /// Pointer rows on a Mac sidebar are denser than touch rows.
    private static var rowVerticalInset: CGFloat {
        #if targetEnvironment(macCatalyst)
        6
        #else
        12
        #endif
    }

    private static var attachedLeaderBottomInset: CGFloat {
        #if targetEnvironment(macCatalyst)
        2
        #else
        4
        #endif
    }

    /// Compact header (Mail-style) instead of the large plain-list default.
    private func sectionHeader(_ title: LocalizedStringKey) -> some View {
        Text(title)
            .font(.footnote.weight(.semibold))
            .foregroundStyle(theme.textSecondary)
            .textCase(nil)
            .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 4, trailing: 16))
    }

    /// Leading swipe: the quick toggles (pin, read), as in Mail.
    @ViewBuilder
    private func leadingSwipeActions(_ row: SessionRowUI) -> some View {
        let isPinned = row.summary.pinned == true || row.summary.globalPinned == true
        Button {
            model.setPinMode(sessionId: row.id, mode: isPinned ? .none : .project)
        } label: {
            Label(isPinned ? "Unpin" : "Pin to Project",
                  systemImage: isPinned ? "pin.slash.fill" : "pin.fill")
        }
        .tint(.orange)
        if row.unread {
            Button {
                model.markRead(sessionId: row.id)
            } label: {
                Label("Mark as Read", systemImage: "envelope.open.fill")
            }
            .tint(theme.accent)
        }
    }

    /// Trailing swipe mirrors the context menu's lifecycle actions: the hub
    /// archives live sessions only; inactive ones are deleted or reopened.
    @ViewBuilder
    private func trailingSwipeActions(_ row: SessionRowUI) -> some View {
        if row.summary.active {
            Button {
                model.archiveSession(sessionId: row.id)
            } label: {
                Label("Archive", systemImage: "archivebox.fill")
            }
            .tint(.indigo)
        } else {
            // Not role: .destructive — that removes the row before the
            // confirmation alert has a chance to cancel.
            Button {
                deleteTarget = row
            } label: {
                Label("Delete…", systemImage: "trash.fill")
            }
            .tint(.red)
            Button {
                model.reopenSession(sessionId: row.id) { sessionId in
                    onOpenSession(sessionId)
                }
            } label: {
                Label("Reopen", systemImage: "arrow.clockwise")
            }
            .tint(.gray)
        }
    }

    private func rowLabel(
        _ row: SessionRowUI,
        group: SessionGroupSummaryUI?,
        member: SessionMemberRowUI?
    ) -> some View {
        SessionRowView(
            row: row,
            theme: theme,
            iconSize: iconSize,
            statusSlotSize: statusSlotSize,
            timeClock: timeClock,
            group: group,
            onToggleGroup: group.map { group in
                { model.toggleMemberList(leaderId: row.id, currentlyOpen: group.isExpanded) }
            },
            member: member.map { $0.isLast ? .last : .inner }
        )
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
    }

    @ViewBuilder
    private func contextMenuActions(_ row: SessionRowUI, allowDissolveGroup: Bool) -> some View {
        let summary = row.summary
        Button {
            renameText = row.title
            renameTarget = row
        } label: {
            Label("Rename…", systemImage: "pencil")
        }
        if summary.pinned == true || summary.globalPinned == true {
            Button {
                model.setPinMode(sessionId: row.id, mode: .none)
            } label: {
                Label("Unpin", systemImage: "pin.slash")
            }
        }
        if summary.pinned != true {
            Button {
                model.setPinMode(sessionId: row.id, mode: .project)
            } label: {
                Label("Pin to Project", systemImage: "pin")
            }
        }
        if summary.globalPinned != true {
            Button {
                model.setPinMode(sessionId: row.id, mode: .global)
            } label: {
                Label("Pin Globally", systemImage: "pin.circle")
            }
        }
        // The hub archives live sessions and runner-owned rows with unconfirmed
        // cleanup; inactive history can still be reopened or deleted.
        if summary.isArchivable || model.hasUnconfirmedArchive(sessionId: row.id) {
            let cleanupOnly = !summary.active && !SessionLifecycle.isLive(summary.metadata?.lifecycleState)
            Button(role: .destructive) {
                model.archiveSession(sessionId: row.id, cleanupOnly: cleanupOnly)
            } label: {
                Label("Archive", systemImage: "archivebox")
            }
        }
        if !summary.active {
            Button {
                model.reopenSession(sessionId: row.id) { sessionId in
                    onOpenSession(sessionId)
                }
            } label: {
                Label("Reopen", systemImage: "arrow.clockwise")
            }
            Button(role: .destructive) {
                deleteTarget = row
            } label: {
                Label("Delete…", systemImage: "trash")
            }
        }
        if allowDissolveGroup {
            Divider()
            Button(role: .destructive) {
                dissolveTarget = model.dissolvePrompt(forLeaderId: row.id)
            } label: {
                Label("Dissolve group", systemImage: "archivebox.circle")
            }
            .disabled(model.dissolvingLeaderIds.contains(row.id))
        }
    }

    // MARK: - Chrome

    @ViewBuilder
    private var emptyState: some View {
        if !model.hasLoaded && !model.isOffline {
            ContentUnavailableView {
                Label("Loading sessions…", systemImage: "arrow.triangle.2.circlepath")
            } description: {
                Text("Fetching the session list from the hub.")
            }
        } else if model.isOffline {
            ContentUnavailableView {
                Label("Hub unreachable", systemImage: "wifi.slash")
            } description: {
                Text("Pull to retry once you are back online.")
            }
        } else if model.isSearching {
            ContentUnavailableView.search(text: model.searchQuery)
        } else if model.hasActiveFilters {
            ContentUnavailableView {
                Label("No matching sessions", systemImage: "line.3.horizontal.decrease.circle")
            } description: {
                Text("Clear the filters to see every session.")
            }
        } else {
            ContentUnavailableView {
                Label("No sessions yet", systemImage: "tray")
            } description: {
                Text("Start an agent with the hapi CLI and it will appear here.")
            }
        }
    }
}

// MARK: - Row

/// Re-renders `content` only when `key` changes. List and row content
/// capture only stable references (the model, state setters, the open
/// callback), so an equal key can keep the previous content.
private struct KeyedContent<Key: Equatable, Content: View>: View, Equatable {
    let key: Key
    @ViewBuilder let content: () -> Content

    var body: some View { content() }

    static func == (lhs: Self, rhs: Self) -> Bool { lhs.key == rhs.key }
}

/// Single minute-granular wall clock shared by all visible session rows so
/// cell reuse never instantiates/tears down per-row `TimelineView` timers.
@MainActor @Observable
final class RelativeTimeClock {
    private(set) var nowMs: Int = Int(Date().timeIntervalSince1970 * 1000)

    func refreshNow() {
        let current = Int(Date().timeIntervalSince1970 * 1000)
        if current / 60_000 != nowMs / 60_000 || abs(current - nowMs) >= 60_000 {
            nowMs = current
        }
    }

    func run() async {
        while !Task.isCancelled {
            let now = Date().timeIntervalSince1970
            let nextMinuteDelay = max(1, 60 - now.truncatingRemainder(dividingBy: 60))
            try? await Task.sleep(for: .seconds(nextMinuteDelay))
            guard !Task.isCancelled else { return }
            nowMs = Int(Date().timeIntervalSince1970 * 1000)
        }
    }
}

/// Isolated filter summary & reconciliation view so `SessionListView.body`
/// does not observe `machineFilterIds` or `filterSummary` while covered.
private struct SessionFilterBar: View {
    let model: SessionListModel
    let isFrozen: Bool

    var body: some View {
        if !isFrozen {
            Group {
                if let summary = model.filterSummary {
                    SessionFilterSummary(summary: summary, onClear: model.clearFilters)
                }
            }
            .onChange(of: model.machineFilterIds, initial: true) { _, _ in
                model.reconcileFilters()
            }
        }
    }
}

private struct ScrollPhaseFreezeModifier: ViewModifier {
    let onScrollActiveChanged: (Bool) -> Void

    func body(content: Content) -> some View {
        if #available(iOS 18.0, *) {
            content.onScrollPhaseChange { _, newPhase in
                onScrollActiveChanged(newPhase == .interacting || newPhase == .decelerating)
            }
        } else {
            content
        }
    }
}

private struct ProjectSectionHeaderView: View, Equatable {
    let section: SessionProjectSection
    let theme: HapiTheme
    let onToggle: () -> Void

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.section.id == rhs.section.id
            && lhs.section.title == rhs.section.title
            && lhs.section.machineLabel == rhs.section.machineLabel
            && lhs.section.isCollapsed == rhs.section.isCollapsed
            && lhs.section.sessionCount == rhs.section.sessionCount
            && lhs.section.hasAttention == rhs.section.hasAttention
            && lhs.section.hasUnread == rhs.section.hasUnread
            && lhs.theme == rhs.theme
    }

    var body: some View {
        Button(action: onToggle) {
            HStack(spacing: 6) {
                Image(systemName: section.isCollapsed ? "chevron.right" : "chevron.down")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(.tertiary)
                    .frame(width: 10)
                Image(systemName: "folder")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                Text(verbatim: section.title)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                    .truncationMode(.middle)
                if let machine = section.machineLabel {
                    Text(verbatim: "·")
                        .font(.caption2)
                        .foregroundStyle(.tertiary)
                    Text(verbatim: machine)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }
                Spacer(minLength: 6)
                if section.isCollapsed {
                    if section.hasAttention {
                        Circle()
                            .fill(theme.warning)
                            .frame(width: 6, height: 6)
                    } else if section.hasUnread {
                        Circle()
                            .fill(theme.accent)
                            .frame(width: 6, height: 6)
                    }
                }
                Text(verbatim: "\(section.sessionCount)")
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(.tertiary)
            }
            .frame(maxWidth: .infinity, minHeight: 32, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(
            section.machineLabel.map { "\(section.title), \($0), \(section.sessionCount)" }
                ?? "\(section.title), \(section.sessionCount)"
        )
        .accessibilityValue(section.isCollapsed ? String(localized: "Collapsed") : String(localized: "Expanded"))
    }
}

/// Visual-only equality key for a row: non-visual `SessionSummary` metadata
/// churn (`activeAt`, `todoProgress`, `model`, watermarks, etc.) never
/// invalidates the rendered row.
private struct ItemRenderKey: Equatable {
    let id: String
    let title: String
    let detailSubtitle: String?
    let flavorAssetName: String?
    let presence: SessionPresence
    let status: SessionRowStatus?
    let unread: Bool
    let updatedAt: Int
    let runningJob: AttachedJob?
    let group: SessionGroupSummaryUI?
    let memberIsLast: Bool?
    let selectable: Bool
    let theme: HapiTheme
    let iconSize: CGFloat
    let statusSlotSize: CGFloat

    init(
        row: SessionRowUI,
        group: SessionGroupSummaryUI?,
        memberIsLast: Bool?,
        selectable: Bool,
        theme: HapiTheme,
        iconSize: CGFloat,
        statusSlotSize: CGFloat
    ) {
        self.id = row.id
        self.title = row.title
        self.detailSubtitle = row.detailSubtitle(hasGroup: group != nil)
        self.flavorAssetName = row.flavorAssetName
        self.presence = row.presence
        self.status = row.status
        self.unread = row.unread
        self.updatedAt = row.summary.updatedAt
        self.runningJob = row.runningJob
        self.group = group
        self.memberIsLast = memberIsLast
        self.selectable = selectable
        self.theme = theme
        self.iconSize = iconSize
        self.statusSlotSize = statusSlotSize
    }
}

private struct ListRenderKey: Equatable {
    let snapshot: SessionListSnapshot
    let selectable: Bool
    let theme: HapiTheme
    let iconSize: CGFloat
    let statusSlotSize: CGFloat
    let filters: SessionListFilters
    let order: SessionListOrder
    let collapsedProjectIds: Set<String>
    let contentHits: [SessionContentSearchHit]
    let isSearchingContent: Bool
}

private struct ListIdentity: Hashable {
    let filters: SessionListFilters
    let order: SessionListOrder
}

struct SessionRowView: View {
    let row: SessionRowUI
    let theme: HapiTheme
    let iconSize: CGFloat
    let statusSlotSize: CGFloat
    let timeClock: RelativeTimeClock?
    /// Set on a group leader: its member summary joins the detail line.
    var group: SessionGroupSummaryUI? = nil
    var onToggleGroup: (() -> Void)? = nil
    /// Set on a nested group member, which draws as a compact row.
    var member: MemberPosition? = nil

    enum MemberPosition {
        /// Hides its separator, so the members read as one block.
        case inner
        /// Its separator closes the group at the top-level inset.
        case last
    }

    /// Top-level row leading inset, which the member indent builds on.
    static let rowLeading: CGFloat = 16
    private static let iconSpacing: CGFloat = 12
    /// Members start under the leader's title (`16 + 30 icon + 12 spacing`):
    /// the indent marks them as nested.
    static let memberLeading: CGFloat = rowLeading + 30 + iconSpacing
    /// Member icons are 80% of a top-level icon (24pt at the default size).
    private static let memberIconScale: CGFloat = 0.8

    private var iconSpacing: CGFloat { Self.iconSpacing }
    private var rowIconSize: CGFloat { member == nil ? iconSize : iconSize * Self.memberIconScale }

    /// Separators start under the text column, as in Mail and Messages; the
    /// last member's lines up with the top-level rows' to close the group.
    private var separatorLeading: CGFloat {
        switch member {
        case .last: Self.rowLeading + iconSize + iconSpacing - Self.memberLeading
        case .inner, nil: rowIconSize + iconSpacing
        }
    }
    private var subtitleText: String? { row.detailSubtitle(hasGroup: group != nil) }

    /// Unread members of a folded group, rolled up onto the leader as in a
    /// Mail thread; an open group shows them on the member rows instead.
    private var foldedUnreadMembers: Int {
        guard let group, !group.isExpanded else { return 0 }
        return group.status.unread
    }

    private var showsUnread: Bool { row.unread || foldedUnreadMembers > 0 }

    private var unreadAccessibilityValue: Text {
        if row.unread { return Text("Unread") }
        if foldedUnreadMembers > 0 { return Text("\(Int64(foldedUnreadMembers)) unread") }
        return Text(verbatim: "")
    }

    var body: some View {
        HStack(alignment: .center, spacing: iconSpacing) {
            agentIcon
            VStack(alignment: .leading, spacing: 3) {
                titleLine
                detailLine
            }
        }
        .alignmentGuide(.listRowSeparatorLeading) { _ in
            separatorLeading
        }
        .accessibilityElement(children: .combine)
        .accessibilityValue(unreadAccessibilityValue)
        .modifier(GroupToggleAccessibilityAction(group: group, onToggle: onToggleGroup))
        .accessibilityIdentifier("home.session.\(row.id)")
    }

    /// The agent owns the leading column; its presence badge carries the
    /// session state instead of dimming disconnected rows.
    private var agentIcon: some View {
        AgentFlavorIconContent(assetName: row.flavorAssetName, size: rowIconSize * 0.8, isDark: theme.isDark)
            .frame(width: rowIconSize, height: rowIconSize)
            .overlay(alignment: .bottomTrailing) {
                // The badge keeps its full size on a member: it carries state.
                SessionPresenceBadge(presence: row.presence, size: iconSize * 0.3, theme: theme)
                    .offset(x: 2, y: 2)
            }
    }

    private var titleLine: some View {
        HStack(spacing: 8) {
            titleText
            Spacer(minLength: 4)
            // Unread is a semibold title plus an accent timestamp, not a
            // dot: the presence badge is the row's only dot.
            // Minute ticks redraw only this leaf label, not the row or list.
            RelativeAgeLabel(clock: timeClock, updatedAtMs: row.summary.updatedAt)
                .font(.footnote)
                .fontWeight(showsUnread ? .semibold : .regular)
                .foregroundStyle(showsUnread ? theme.accent : theme.textSecondary)
                .monospacedDigit()
                .fixedSize()
        }
    }

    private var titleText: some View {
        Text(verbatim: row.title)
            .font(member == nil ? .body : .subheadline)
            .fontWeight(showsUnread ? .semibold : .regular)
            .foregroundStyle(theme.textPrimary)
            .lineLimit(1)
            .layoutPriority(1)
    }

    /// Project left; only states that need the user (reply/approval) get a
    /// trailing symbol. Routine activity lives on the icon badge. A group
    /// leader adds its member summary after the project.
    private var detailLine: some View {
        HStack(alignment: .center, spacing: 0) {
            HStack(alignment: .center, spacing: 4) {
                if let job = row.runningJob {
                    AttachedJobLine(job: job, theme: theme, clock: timeClock)
                } else if group == nil || subtitleText != nil {
                    // Keep the same text line height when metadata is missing,
                    // so the row height does not jump.
                    Text(verbatim: subtitleText ?? " ")
                        .lineLimit(1)
                        .accessibilityHidden(subtitleText == nil)
                }
                if let group {
                    if row.runningJob != nil || subtitleText != nil {
                        Text(verbatim: "·")
                            .foregroundStyle(theme.textHint)
                    }
                    SessionGroupSummaryView(group: group, theme: theme, onToggle: onToggleGroup)
                        .layoutPriority(1)
                        .accessibilityIdentifier("home.group.members.\(row.id)")
                }
            }
            Spacer(minLength: 12)
            if let status = row.status {
                statusMark(status)
            }
        }
        .font(.footnote)
        .foregroundStyle(theme.textSecondary)
    }

    private func statusMark(_ status: SessionRowStatus) -> some View {
        Image(systemName: status.symbolName)
            .font(.footnote)
            .symbolVariant(.none)
            .symbolRenderingMode(.monochrome)
            .foregroundStyle(attentionColor)
            // One slot keeps every attention symbol aligned.
            .frame(width: statusSlotSize, height: statusSlotSize)
            .fixedSize()
            .layoutPriority(1)
            .accessibilityLabel(statusAccessibilityText(status))
    }

    // Darker amber keeps thin strokes visible on white without a filled
    // symbol, background badge or animation competing with the session title.
    private var attentionColor: Color {
        theme.isDark ? theme.warning : Color(hex: 0x9A6700)
    }

    /// Keep the exact request count available to VoiceOver without adding
    /// another visible number or badge to every waiting conversation.
    private func statusAccessibilityText(_ status: SessionRowStatus) -> Text {
        let title = Text(LocalizedStringKey(status.titleKey))
        if status.count > 1 {
            return Text("\(title) · \(status.count) requests")
        }
        return title
    }
}

/// A group leader's member summary on its detail line: `2 members ·
/// 1 working ›`. Tapping it folds or unfolds the members; the rest of the
/// row still opens the leader. A borderless button keeps its own hit region
/// inside the row's button / navigation link.
///
/// Only `waiting` (needs the user) is coloured; routine activity already
/// shows on each icon badge and unread rolls up onto the leader's title.
/// An open group drops the counts, since its member rows show them.
/// Leaf timestamp view reading the shared `RelativeTimeClock`.
private struct RelativeAgeLabel: View {
    let clock: RelativeTimeClock?
    let updatedAtMs: Int

    var body: some View {
        let nowMs = clock?.nowMs ?? Int(Date().timeIntervalSince1970 * 1000)
        if let units = formatRelativeAgeUnits(deltaMs: nowMs - updatedAtMs) {
            Text(verbatim: units)
        } else {
            Text("now")
        }
    }
}

struct SessionGroupSummaryView: View {
    let group: SessionGroupSummaryUI
    let theme: HapiTheme
    let onToggle: (() -> Void)?

    var body: some View {
        if group.isExpandable, let onToggle {
            Button(action: onToggle) {
                label
                    // A taller hit target than the footnote line, without
                    // growing the row.
                    .padding(.vertical, Self.hitPadding)
                    .padding(.trailing, Self.hitPadding)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.borderless)
            .padding(.vertical, -Self.hitPadding)
            .padding(.trailing, -Self.hitPadding)
            .accessibilityValue(group.isExpanded ? Text("Expanded") : Text("Collapsed"))
        } else {
            label
        }
    }

    private var label: some View {
        HStack(alignment: .center, spacing: 4) {
            summaryText
                .lineLimit(1)
            if group.isDissolving {
                ProgressView()
                    .controlSize(.mini)
            } else if group.isExpandable {
                // Down/up says "fold in place"; a trailing `›` would read as
                // navigation, which the rest of the row already does.
                Image(systemName: group.isExpanded ? "chevron.up" : "chevron.down")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(theme.textHint)
            }
        }
    }

    private var summaryText: Text {
        var text = Text("\(Int64(group.memberCount)) members")
            .foregroundStyle(theme.textSecondary)
        guard !group.isExpanded else { return text }
        let sep = Text(verbatim: " · ").foregroundStyle(theme.textHint)
        if group.status.waiting > 0 {
            let part = Text("\(Int64(group.status.waiting)) waiting").foregroundStyle(attentionColor)
            text = Text("\(text)\(sep)\(part)")
        }
        if group.status.working > 0 {
            let part = Text("\(Int64(group.status.working)) working").foregroundStyle(theme.textSecondary)
            text = Text("\(text)\(sep)\(part)")
        }
        return text
    }

    private var attentionColor: Color {
        theme.isDark ? theme.warning : Color(hex: 0x9A6700)
    }

    private static var hitPadding: CGFloat {
        #if targetEnvironment(macCatalyst)
        4
        #else
        10
        #endif
    }
}

/// The leader row is one combined accessibility element, so the member
/// fold is offered as a named action on it instead of a nested button.
private struct GroupToggleAccessibilityAction: ViewModifier {
    let group: SessionGroupSummaryUI?
    let onToggle: (() -> Void)?

    func body(content: Content) -> some View {
        if let group, group.isExpandable, let onToggle {
            content.accessibilityAction(named: group.isExpanded ? Text("Hide members") : Text("Show members")) {
                onToggle()
            }
        } else {
            content
        }
    }
}

/// A running attached job on the row's second line (web `SessionRowSummary`
/// job line, without the bar): label, then remaining or percent, then
/// elapsed wall time — never an ETA. After 15 minutes without a heartbeat it
/// turns amber and says so instead of passing frozen progress off as live.
struct AttachedJobLine: View {
    let job: AttachedJob
    let theme: HapiTheme
    var clock: RelativeTimeClock? = nil

    var body: some View {
        let nowMs = clock?.nowMs ?? Int(Date().timeIntervalSince1970 * 1000)
        let stale = job.isStale(nowMs: nowMs)
        Text(verbatim: Self.text(job, nowMs: nowMs))
            .lineLimit(1)
            .foregroundStyle(stale ? staleColor : theme.success)
    }

    private var staleColor: Color {
        theme.isDark ? theme.warning : Color(hex: 0x9A6700)
    }

    static func text(_ job: AttachedJob, nowMs: Int) -> String {
        var parts = [job.label]
        let unit = job.unit.map { " \($0)" } ?? ""
        if let remaining = job.remaining {
            parts.append(String(format: String(localized: "%@ left"), formatJobQuantity(remaining) + unit))
        } else if let percent = job.percent, let done = job.done, let total = job.total {
            parts.append("\(percent)%")
            parts.append("\(formatJobQuantity(done))/\(formatJobQuantity(total))\(unit)")
        }
        if job.isStale(nowMs: nowMs) {
            parts.append(String(format: String(localized: "no heartbeat %@"),
                                formatCompactElapsed(ms: max(0, nowMs - job.heartbeatAt))))
        } else {
            parts.append(formatCompactElapsed(ms: max(0, nowMs - job.startedAt)))
        }
        return parts.joined(separator: " · ")
    }
}

/// Web presence badge (#2296) at native size: shape carries the state and
/// colour keeps its old meaning. Solid green = working, solid blue =
/// background tasks only (both pulse), green ring = connected and waiting,
/// power mark = stopped or archived. The background-coloured halo separates
/// it from the agent icon.
struct SessionPresenceBadge: View {
    let presence: SessionPresence
    let size: CGFloat
    let theme: HapiTheme

    /// Tailwind blue-400, web's background-work colour in both themes.
    static let backgroundWorkColor = Color(hex: 0x60A5FA)

    var body: some View {
        mark
            .frame(width: size, height: size)
            .padding(2)
            .background(Circle().fill(theme.background))
            .accessibilityElement()
            .accessibilityLabel(Text(LocalizedStringKey(presence.titleKey)))
    }

    @ViewBuilder
    private var mark: some View {
        switch presence {
        case .working, .background:
            // SF Symbol so the system pulse animates it; the still marks
            // (ring, power) never run an animation.
            Image(systemName: "circle.fill")
                .resizable()
                .foregroundStyle(presence == .working ? theme.success : Self.backgroundWorkColor)
                .symbolEffect(.pulse, options: .repeating, isActive: presence.pulses)
        case .waiting:
            Circle()
                .strokeBorder(theme.success, lineWidth: max(1.5, size * 0.2))
        case .stopped:
            // Drawn heavier than the other symbols: it renders at ~9pt.
            Image(systemName: "power")
                .font(.system(size: size, weight: .heavy))
                .foregroundStyle(theme.textHint)
        }
    }
}

// MARK: - Rename / delete copy (shared by the list and the chat menu)

enum SessionNameRules {
    /// Hub `PATCH /sessions/:id` accepts 1–255 characters.
    static func isValid(_ name: String) -> Bool {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        return !trimmed.isEmpty && trimmed.utf16.count <= 255
    }

    static func deleteMessage(title: String) -> String {
        String(format: String(localized: "Delete “%@”? This can't be undone."), title)
    }
}

// MARK: - Recent-directory chip (used by NewSessionView)

struct FilterChip: View {
    let label: String
    let selected: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Text(label)
                .font(.footnote)
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(
                    selected
                        ? AnyShapeStyle(.tint.opacity(0.18))
                        : AnyShapeStyle(Color.secondary.opacity(0.12)),
                    in: Capsule()
                )
                .foregroundStyle(selected ? AnyShapeStyle(.tint) : AnyShapeStyle(.primary))
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

/// Mac windows get the native sidebar list (vibrant background, rounded
/// accent selection, hover); touch layouts keep the plain list.
private struct PlatformSessionListStyle: ViewModifier {
    func body(content: Content) -> some View {
        #if targetEnvironment(macCatalyst)
        content.listStyle(.sidebar)
        #else
        content.listStyle(.plain)
        #endif
    }
}
