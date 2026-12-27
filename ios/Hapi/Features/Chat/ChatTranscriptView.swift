import HapiClient
import HapiProtocol
import HapiUI
import SwiftUI

/// Tool groups contribute only their displayed summary to transcript diffs.
enum TranscriptRow: Identifiable, Equatable {
    case history(ChatHistoryPagingState.Phase, Bool)
    case message(VisibleChatBlock, isStreaming: Bool = false)
    case group(ToolGroupPresentation)
    /// Live working indicator & elapsed wall-clock timer pinned at the end of
    /// the transcript while a turn is running.
    case thinking(startedAtMs: Int?)
    /// A message or group row closed by its copy / share / details / time
    /// actions. Same identity and rhythm as the wrapped row, so the action
    /// row never changes the transcript's item count or anchors.
    indirect case withActions(TranscriptRow, MessageFooter)
    /// A stored message in the place of the live text it replaced. It keeps
    /// the live row's identity, so the list neither jumps nor re-estimates.
    indirect case replacingLiveText(TranscriptRow, liveID: String)

    static let historyID = "chat-history-control"
    static let thinkingID = "chat-thinking-footer"
    var role: TranscriptRowRole {
        switch self {
        case .history: .history
        case .thinking: .content
        case .withActions(let row, _): row.role
        case .replacingLiveText(let row, _): row.role
        case .group: .tool
        case .message(.toolGroup, _): .tool
        case .message(.block(.userText), _): .user
        case .message(.block(.toolCall), _): .tool
        default: .content
        }
    }
    var id: String {
        switch self {
        case .history: Self.historyID
        case .thinking: Self.thinkingID
        case .message(let block, _): block.stableId
        case .group(let group): group.id
        case .withActions(let row, _): row.id
        case .replacingLiveText(_, let liveID): liveID
        }
    }

    func spacing(after previous: TranscriptRow?) -> CGFloat {
        return role.spacing(after: previous?.role)
    }

    /// Structural cell-recycling bucket so cells with matching SwiftUI view
    /// graphs (`ProseTextView`, `CodeBlockView`, `NativeMarkdownTableView`,
    /// `UserTextBlockView`, `ToolGroupBlockView`, …) reuse their underlying
    /// UIKit/SwiftUI views instead of rebuilding them.
    func reuseIdentifier(markdownCache: MarkdownRenderCache) -> String {
        switch self {
        case .history: return "history"
        case .thinking: return "thinking"
        case .group: return "tool-group"
        case .withActions(let inner, _), .replacingLiveText(let inner, _):
            return inner.reuseIdentifier(markdownCache: markdownCache)
        case .message(.toolGroup, _): return "tool-group"
        case .message(.block(let block), _):
            switch block {
            case .userText(let text): return text.sessionReceipt == nil ? "user" : "receipt"
            case .agentText(let text):
                if let kind = markdownCache.cachedReuseKind(text.text) {
                    return "agent-\(kind)"
                }
                return "agent-text"
            case .agentReasoning: return "reasoning"
            case .agentEvent: return "event"
            case .cliOutput: return "cli"
            case .generatedImage: return "media"
            case .displayLinks: return "display-links"
            case .codexReview: return "review"
            case .toolCall: return "tool"
            }
        }
    }
}

struct ChatTranscriptView: View {
    @Environment(\.scenePhase) private var scenePhase
    let model: ChatModel

    private var rows: [TranscriptRow] {
        let bodyRows = model.transcriptMessageRows
        var rows: [TranscriptRow] = []
        rows.reserveCapacity(bodyRows.count + (model.header.thinking ? 2 : 1))
        rows.append(.history(model.historyPaging.phase, model.hasMore))
        rows.append(contentsOf: bodyRows)
        if model.header.thinking {
            rows.append(.thinking(startedAtMs: model.activeTurnStartedAtMs))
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
            spacingBefore: { previous, row in row.spacing(after: previous) },
            reuseIdentifier: { row in row.reuseIdentifier(markdownCache: model.markdownCache) }
        ) { row in
            // The list bridges the current environment into its hosting roots.
            rowView(row)
        }
        .overlay(alignment: .bottomTrailing) {
            JumpToLatestButtonOverlay(model: model)
        }
    }

    private func rowView(_ row: TranscriptRow) -> AnyView {
        if case .replacingLiveText(let message, _) = row { return rowView(message) }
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
        case .message(let block, let isStreaming):
            ChatBlockCard(block: block, basePath: model.basePath, isStreaming: isStreaming)
        case .group(let presentation):
            ToolGroupBlockView(presentation: presentation)
        case .thinking(let startedAtMs):
            ActiveTurnFooterView(startedAtMs: startedAtMs)
        case .withActions, .replacingLiveText:
            // Unwrapped by `rowView`; rows are never nested twice.
            EmptyView()
        }
    }
}

/// Isolated floating button so crossing the 80pt/24pt bottom-distance
/// threshold while scrolling does not invalidate `ChatTranscriptView.body`
/// or call into `AnchoredTranscriptList.updateUIViewController`.
private struct JumpToLatestButtonOverlay: View {
    let model: ChatModel

    var body: some View {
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

/// Fixed-height active-turn indicator with live elapsed wall-clock duration.
private struct ActiveTurnFooterView: View {
    let startedAtMs: Int?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        HStack(spacing: 8) {
            if reduceMotion {
                Image(systemName: "ellipsis.circle")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            } else {
                ProgressView()
                    .controlSize(.mini)
            }
            Text("Working")
                .font(.caption.weight(.medium))
                .foregroundStyle(.secondary)
            if let startedAtMs {
                TimelineView(.periodic(from: .now, by: 1.0)) { context in
                    let nowMs = Int(context.date.timeIntervalSince1970 * 1000)
                    Text(verbatim: ContextWindowMetrics.formatElapsed(sinceMs: startedAtMs, nowMs: nowMs))
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(.tertiary)
                }
            }
            Spacer(minLength: 0)
        }
        .frame(minHeight: 24, alignment: .leading)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("chat-thinking-footer")
    }
}
