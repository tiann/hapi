import HapiClient
import HapiProtocol
import SwiftUI

/// Single-row horizontal pill rail floating directly above the chat composer:
/// consolidates Todo progress (`2/7 tasks`), spawned peer group members
/// (`2 members · 1 waiting`), and uncommitted Git diff stats (`+42 -18`)
/// without consuming vertical transcript space. Collapses to empty when none apply.
struct ComposerTrackBarView: View {
    let todos: [TodoItem]
    let groupMembers: [SessionSummary]
    let groupStatus: SessionGroupStatus
    let diffStats: SessionGitDiffStats?
    var primaryPr: PrChipDisplay? = nil
    let onOpenTodos: () -> Void
    let onOpenGroupMembers: () -> Void
    let onOpenDiff: () -> Void
    var onOpenPr: ((URL) -> Void)? = nil

    private var hasAnyPill: Bool {
        !todos.isEmpty || !groupMembers.isEmpty || (diffStats?.hasChanges == true) || primaryPr != nil
    }

    var body: some View {
        if hasAnyPill {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    if !todos.isEmpty {
                        todoPill
                    }
                    if !groupMembers.isEmpty {
                        groupMembersPill
                    }
                    if let diffStats, diffStats.hasChanges {
                        diffPill(diffStats)
                    }
                    if let primaryPr {
                        prPill(primaryPr)
                    }
                }
                .padding(.vertical, 2)
            }
            .hapiReadingColumn()
            .padding(.top, 4)
            .accessibilityIdentifier("composer.track-bar")
        }
    }

    private var todoPill: some View {
        let completed = todos.filter { $0.status == .completed }.count
        let inProgress = todos.contains { $0.status == .inProgress }
        let allDone = completed == todos.count
        let tint: Color = allDone ? .green : (inProgress ? .accentColor : .secondary)
        return Button(action: onOpenTodos) {
            HStack(spacing: 5) {
                Image(systemName: allDone ? "checkmark.circle.fill" : "checklist")
                    .foregroundStyle(tint)
                Text(String(format: String(localized: "%lld/%lld tasks"), Int64(completed), Int64(todos.count)))
                    .monospacedDigit()
                    .foregroundStyle(.primary)
            }
            .font(.caption.weight(.medium))
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .modifier(TrackPillSurface())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("composer.track.todos")
    }

    private var groupMembersPill: some View {
        let tint: Color = groupStatus.waiting > 0
            ? .orange
            : (groupStatus.working > 0 ? .accentColor : .secondary)
        var parts = [
            groupMembers.count == 1
                ? String(localized: "1 member")
                : String(format: String(localized: "%lld members"), Int64(groupMembers.count))
        ]
        if groupStatus.waiting > 0 {
            parts.append(String(format: String(localized: "%lld waiting"), Int64(groupStatus.waiting)))
        }
        if groupStatus.working > 0 {
            parts.append(String(format: String(localized: "%lld working"), Int64(groupStatus.working)))
        }
        return Button(action: onOpenGroupMembers) {
            HStack(spacing: 5) {
                Image(systemName: "person.2")
                    .foregroundStyle(tint)
                Text(verbatim: parts.joined(separator: " · "))
                    .monospacedDigit()
                    .foregroundStyle(.primary)
            }
            .font(.caption.weight(.medium))
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .modifier(TrackPillSurface())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("composer.track.members")
    }

    private func diffPill(_ stats: SessionGitDiffStats) -> some View {
        Button(action: onOpenDiff) {
            HStack(spacing: 4) {
                Image(systemName: "plus.forwardslash.minus")
                    .foregroundStyle(.secondary)
                if stats.insertions > 0 || stats.deletions > 0 {
                    if stats.insertions > 0 {
                        Text(verbatim: "+\(stats.insertions)")
                            .foregroundStyle(.green)
                    }
                    if stats.deletions > 0 {
                        Text(verbatim: "-\(stats.deletions)")
                            .foregroundStyle(.red)
                    }
                } else {
                    Text(
                        stats.changedFiles == 1
                            ? String(localized: "1 file")
                            : String(format: String(localized: "%lld files"), Int64(stats.changedFiles))
                    )
                    .foregroundStyle(.primary)
                }
            }
            .font(.caption.weight(.medium).monospacedDigit())
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .modifier(TrackPillSurface())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(
            String(
                format: String(localized: "Uncommitted changes: +%lld -%lld across %lld files"),
                Int64(stats.insertions),
                Int64(stats.deletions),
                Int64(stats.changedFiles)
            )
        )
        .accessibilityIdentifier("composer.track.diff")
    }

    private func prPill(_ pr: PrChipDisplay) -> some View {
        let tint: Color = switch pr.tone {
        case .ok: .green
        case .pending: .orange
        case .needsWork: .red
        case .merged: .purple
        case .muted, .unknown: .secondary
        }
        let symbol: String = switch pr.tone {
        case .ok: "checkmark.circle.fill"
        case .pending: "clock.fill"
        case .needsWork: "exclamationmark.circle.fill"
        case .merged: "arrow.triangle.merge"
        case .muted, .unknown: "arrow.triangle.pull"
        }
        return Button {
            if let url = URL(string: pr.url) {
                onOpenPr?(url)
            }
        } label: {
            HStack(spacing: 5) {
                Image(systemName: symbol)
                    .foregroundStyle(tint)
                Text(verbatim: "PR #\(pr.number)")
                    .monospacedDigit()
                    .foregroundStyle(.primary)
                if let label = pr.label, !label.isEmpty {
                    Text(verbatim: pr.stale ? "\(label) ?" : label)
                        .foregroundStyle(tint)
                }
            }
            .font(.caption.weight(.medium))
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .modifier(TrackPillSurface())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("composer.track.pr")
    }
}

private struct TrackPillSurface: ViewModifier {
    func body(content: Content) -> some View {
        let shape = Capsule()
        if #available(iOS 26.0, *) {
            content
                .glassEffect(.regular, in: shape)
        } else {
            content
                .background(.regularMaterial, in: shape)
                .overlay(shape.strokeBorder(Color(uiColor: .separator), lineWidth: 0.5))
        }
    }
}

// MARK: - Todo detail sheet

struct SessionTodosSheet: View {
    let todos: [TodoItem]
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                ForEach(Array(todos.enumerated()), id: \.offset) { _, item in
                    HStack(alignment: .top, spacing: 10) {
                        statusIcon(for: item.status)
                            .padding(.top, 2)
                        VStack(alignment: .leading, spacing: 3) {
                            let label = (item.status == .inProgress ? item.activeForm : nil) ?? item.content
                            Text(verbatim: label)
                                .font(.body)
                                .strikethrough(item.status == .completed)
                                .foregroundStyle(item.status == .completed ? .secondary : .primary)
                            if item.status == .inProgress, let active = item.activeForm,
                               !active.isEmpty, active != item.content {
                                Text(verbatim: item.content)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }
                        Spacer(minLength: 0)
                        if item.priority == .high && item.status != .completed {
                            Text("High")
                                .font(.caption2.weight(.semibold))
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(Color.orange.opacity(0.16), in: Capsule())
                                .foregroundStyle(.orange)
                        }
                    }
                }
            }
            .navigationTitle("Tasks")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }

    @ViewBuilder
    private func statusIcon(for status: TodoItem.Status) -> some View {
        switch status {
        case .completed:
            Image(systemName: "checkmark.circle.fill")
                .foregroundStyle(.green)
        case .inProgress:
            Image(systemName: "circle.dotted.circle")
                .foregroundStyle(Color.accentColor)
        case .pending:
            Image(systemName: "circle")
                .foregroundStyle(.secondary)
        }
    }
}

// MARK: - Group members sheet

struct SessionGroupMembersSheet: View {
    let members: [SessionSummary]
    let onSelect: (String) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                ForEach(members, id: \.id) { member in
                    Button {
                        dismiss()
                        onSelect(member.id)
                    } label: {
                        HStack(spacing: 10) {
                            VStack(alignment: .leading, spacing: 3) {
                                Text(verbatim: SessionListModel.sessionTitle(member))
                                    .font(.body)
                                    .foregroundStyle(.primary)
                                    .lineLimit(1)
                                HStack(spacing: 6) {
                                    if let flavor = member.metadata?.flavor {
                                        Text(verbatim: flavorLabel(forFlavor: flavor))
                                    }
                                    statusBadge(for: member)
                                }
                                .font(.caption)
                                .foregroundStyle(.secondary)
                            }
                            Spacer(minLength: 0)
                            Image(systemName: "chevron.right")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(.tertiary)
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }
            .navigationTitle("Group Members")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }

    @ViewBuilder
    private func statusBadge(for member: SessionSummary) -> some View {
        if member.active && member.pendingRequestsCount > 0 {
            Text("Waiting")
                .foregroundStyle(.orange)
        } else if member.active && (member.thinking || member.backgroundTaskCount > 0) {
            Text("Working")
                .foregroundStyle(Color.accentColor)
        } else if member.active {
            Text("Online")
                .foregroundStyle(.green)
        } else {
            Text("Inactive")
                .foregroundStyle(.secondary)
        }
    }
}
