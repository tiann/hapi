import HapiClient
import HapiProtocol
import HapiUI
import SwiftUI

/// Tool groups contribute only their displayed summary to transcript diffs.
enum TranscriptRow: Identifiable, Equatable {
    case history(ChatHistoryPagingState.Phase, Bool)
    case message(VisibleChatBlock)
    case group(ToolGroupPresentation)
    /// A message or group row closed by its copy / share / details / time
    /// actions. Same identity and rhythm as the wrapped row, so the action
    /// row never changes the transcript's item count or anchors.
    indirect case withActions(TranscriptRow, MessageFooter)

    static let historyID = "chat-history-control"
    var role: TranscriptRowRole {
        switch self {
        case .history: .history
        case .withActions(let row, _): row.role
        case .group: .tool
        case .message(.toolGroup): .tool
        case .message(.block(.userText)): .user
        case .message(.block(.toolCall)): .tool
        default: .content
        }
    }
    var id: String {
        switch self {
        case .history: Self.historyID
        case .message(let block): block.stableId
        case .group(let group): group.id
        case .withActions(let row, _): row.id
        }
    }

    func spacing(after previous: TranscriptRow?) -> CGFloat {
        return role.spacing(after: previous?.role)
    }
}

struct ChatTranscriptView: View {
    @Environment(\.scenePhase) private var scenePhase
    @State private var appearanceVersion = 0
    let model: ChatModel

    private var rows: [TranscriptRow] {
        var rows: [TranscriptRow] = [.history(model.historyPaging.phase, model.hasMore)]
        // One action row closes each agent response, under its last block
        // (web card join).
        let footers = buildMessageFooters(model.blocks)
        for block in model.blocks {
            let row: TranscriptRow = if case .toolGroup(let group) = block {
                .group(ToolGroupPresentation(group))
            } else {
                .message(block)
            }
            rows.append(footers[block.stableId].map { TranscriptRow.withActions(row, $0) } ?? row)
        }
        return rows
    }

    var body: some View {
        let revision = model.readThroughRevision
        let readState = model.renderedReadState
        AnchoredTranscriptList(
            items: rows,
            historyVersion: model.historyVersion,
            jumpToken: model.jumpToLatestToken,
            historyControlID: TranscriptRow.historyID,
            appearanceVersion: appearanceVersion,
            isInspectionPresented: model.isInspectingContent,
            onViewport: { viewport in
                model.readingViewportChanged(
                    followsTail: viewport.followsTail, needsOlder: viewport.needsOlder,
                    isAwayFromBottom: viewport.isAwayFromBottom
                )
            },
            onLayout: { version, progress in model.historyLaidOut(version: version, madeProgress: progress) },
            onTailDisplayed: {
                if scenePhase == .active { model.markDisplayed(revision: revision, serverState: readState) }
            },
            spacingBefore: { previous, row in row.spacing(after: previous) }
        ) { row in
            // The list bridges the current environment into its hosting roots.
            rowView(row)
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { appearanceVersion &+= 1 }
        }
        .overlay(alignment: .bottomTrailing) {
            if model.showsJumpToLatest {
                Button(action: model.jumpToLatest) {
                    HStack(spacing: 6) {
                        if model.isJumpingToLatest { ProgressView().controlSize(.small) }
                        Text("Back to latest")
                        Image(systemName: "arrow.down")
                    }
                    .font(.footnote.weight(.medium))
                    .padding(.horizontal, 14)
                    .padding(.vertical, 9)
                    .background(.regularMaterial, in: Capsule())
                }
                .disabled(model.isJumpingToLatest)
                .accessibilityIdentifier("chat-latest")
                .padding(12)
            }
        }
    }

    private func rowView(_ row: TranscriptRow) -> AnyView {
        guard case .withActions(let content, let footer) = row else { return AnyView(plainRowView(row)) }
        return AnyView(VStack(alignment: .leading, spacing: 2) {
            plainRowView(content)
            MessageActionsView(anchorID: content.id, footer: footer)
        })
    }

    @ViewBuilder
    private func plainRowView(_ row: TranscriptRow) -> some View {
        switch row {
        case .history(let phase, let hasMore):
            Button(action: model.retryHistory) {
                HStack(spacing: 8) {
                    if !hasMore {
                        Text("Beginning of conversation")
                    } else {
                        switch phase {
                        case .loading, .retrying, .awaitingLayout:
                            ProgressView().controlSize(.small)
                            Text("Loading older messages…")
                        case .failed: Text("Couldn't load history. Tap to retry.")
                        case .paused: Text("Continue loading history")
                        default: Text("Load older messages")
                        }
                    }
                }
                .font(.caption)
                .foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(!hasMore || model.isLoadingOlder || model.isSyncingTail)
            .accessibilityIdentifier("chat-history")
        case .message(let block):
            ChatBlockCard(block: block, basePath: model.basePath)
        case .group(let presentation):
            ToolGroupBlockView(presentation: presentation)
        case .withActions:
            // Unwrapped by `rowView`; rows are never nested twice.
            EmptyView()
        }
    }
}
