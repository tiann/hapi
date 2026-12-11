import Foundation
#if canImport(OSLog)
import OSLog
#endif
import SwiftUI

/// Per-chat bounded cache. Synchronous lookup avoids an actor-hop placeholder
/// when a cell is recycled; preparation runs off the main thread.
///
/// Streaming replies use a separate per-block slot (`prepare(settled:streaming:)`)
/// that seals closed top-level blocks once and only re-parses the active tail,
/// without polluting the shared LRU cache with intermediate streaming prefixes.
public final class MarkdownRenderCache: @unchecked Sendable {
    public struct StreamingEntry: Equatable, Sendable {
        public let id: String
        public let text: String

        public init(id: String, text: String) {
            self.id = id
            self.text = text
        }
    }

    private struct Entry {
        let blocks: [MarkdownBlockNode]
        let segments: [MarkdownSegment]
        let reuseKind: String
        let cost: Int
        var accessed: Int
    }

    private struct StreamingSlot {
        var source: String
        var sealedByteOffset: Int
        var sealedBlocks: [MarkdownBlockNode]
        var blocks: [MarkdownBlockNode]
        var segments: [MarkdownSegment]
        var reuseKind: String
        var hasOpenCodeFence: Bool
    }

    private static func classifyReuseKind(_ segments: [MarkdownSegment]) -> String {
        if segments.count == 1 {
            switch segments[0] {
            case .text: return "prose"
            case .block(.table): return "table"
            case .block(.codeBlock): return "code"
            default: return "rich"
            }
        }
        var hasTable = false
        var hasCode = false
        for segment in segments {
            if case .block(.table) = segment { hasTable = true }
            if case .block(.codeBlock) = segment { hasCode = true }
        }
        if hasTable { return "table" }
        if hasCode { return "code" }
        return "rich"
    }

    private let lock = NSLock()
    private var entries: [String: Entry] = [:]
    private var streamingSlots: [String: StreamingSlot] = [:]
    private var clock = 0
    private var totalCost = 0
    private let maxCost: Int

    public let workspacePath: String?

    public init(maxCost: Int = 8 * 1024 * 1024, workspacePath: String? = nil) {
        self.maxCost = maxCost
        self.workspacePath = workspacePath
    }

    /// Count of settled entries retained in the shared LRU cache (for diagnostics / tests).
    public var settledEntryCount: Int {
        lock.withLock { entries.count }
    }

    public func cached(_ text: String) -> [MarkdownBlockNode]? {
        lock.withLock {
            if var entry = entries[text] {
                clock += 1
                entry.accessed = clock
                entries[text] = entry
                return entry.blocks
            }
            for slot in streamingSlots.values where slot.source == text {
                return slot.blocks
            }
            return nil
        }
    }

    /// Precomputed structural bucket (`"prose"`, `"code"`, `"table"`, `"rich"`)
    /// so `UICollectionView` recycles cells with matching view trees together.
    public func cachedReuseKind(_ text: String) -> String? {
        lock.withLock {
            if let entry = entries[text] {
                return entry.reuseKind
            }
            for slot in streamingSlots.values where slot.source == text {
                return slot.reuseKind
            }
            return nil
        }
    }

    /// Pre-segmented blocks for `MarkdownView`, computed off the main thread
    /// during `prepare` so scrolling cells skip re-segmenting prose runs.
    func cachedSegments(_ text: String) -> [MarkdownSegment]? {
        lock.withLock {
            if var entry = entries[text] {
                clock += 1
                entry.accessed = clock
                entries[text] = entry
                return entry.segments
            }
            for slot in streamingSlots.values where slot.source == text {
                return slot.segments
            }
            return nil
        }
    }

    /// True when `text` is currently tracked as an active streaming slot ending
    /// inside an unclosed fenced code block.
    public func hasOpenCodeFence(for text: String) -> Bool {
        lock.withLock {
            for slot in streamingSlots.values where slot.source == text {
                return slot.hasOpenCodeFence
            }
            return false
        }
    }

    public func prepare(_ sources: [String]) async {
        await prepare(settled: sources, streaming: [])
    }

    /// Prepares settled messages into the shared LRU cache and incrementally
    /// parses active streaming messages inside dedicated per-block slots.
    public func prepare(settled: [String], streaming: [StreamingEntry]) async {
        let task = Task.detached(priority: .userInitiated) { [self] in
            #if canImport(OSLog)
            let signposter = OSSignposter(subsystem: "run.hapi.companion", category: "perf")
            let signpostState = signposter.beginInterval("MarkdownPrepare", id: signposter.makeSignpostID())
            defer { signposter.endInterval("MarkdownPrepare", signpostState) }
            #endif
            // 1. Update streaming slots incrementally (never writes into `entries`).
            let activeIds = Set(streaming.map(\.id))
            for item in streaming {
                guard !Task.isCancelled else { return }
                updateStreamingSlot(id: item.id, text: item.text)
            }

            // 2. Promote any settled messages (reusing a matching streaming slot's
            //    already-parsed blocks when a turn just completed).
            for text in Set(settled) {
                guard !Task.isCancelled else { return }
                let alreadyCached = lock.withLock { entries[text] != nil }
                if alreadyCached { continue }
                guard text.utf8.count * 4 <= maxCost else { continue }

                let promoted: ([MarkdownBlockNode], [MarkdownSegment])? = lock.withLock {
                    for slot in streamingSlots.values where slot.source == text {
                        return (slot.blocks, slot.segments)
                    }
                    return nil
                }
                let blocks: [MarkdownBlockNode]
                let segments: [MarkdownSegment]
                if let promoted {
                    blocks = promoted.0
                    segments = promoted.1
                } else {
                    blocks = MarkdownBlockTree.build(from: text, workspacePath: workspacePath)
                    segments = MarkdownSegment.segments(of: blocks)
                }
                storeSettled(text: text, blocks: blocks, segments: segments)
            }

            // 3. Evict streaming slots that are no longer actively streaming.
            lock.withLock {
                streamingSlots = streamingSlots.filter { activeIds.contains($0.key) }
            }
        }
        await withTaskCancellationHandler {
            await task.value
        } onCancel: {
            task.cancel()
        }
    }

    private func storeSettled(text: String, blocks: [MarkdownBlockNode], segments: [MarkdownSegment]) {
        lock.withLock {
            guard entries[text] == nil else { return }
            clock += 1
            let cost = max(1, text.utf8.count * 4)
            guard cost <= maxCost else { return }
            entries[text] = Entry(
                blocks: blocks,
                segments: segments,
                reuseKind: Self.classifyReuseKind(segments),
                cost: cost,
                accessed: clock
            )
            totalCost += cost
            while totalCost > maxCost || entries.count > 800 {
                guard let oldest = entries.min(by: { $0.value.accessed < $1.value.accessed }) else { break }
                totalCost -= oldest.value.cost
                entries.removeValue(forKey: oldest.key)
            }
        }
    }

    private func updateStreamingSlot(id: String, text: String) {
        let existing: StreamingSlot? = lock.withLock { streamingSlots[id] }
        if let existing, existing.source == text { return }

        var sealedOffset = 0
        var sealedBlocks: [MarkdownBlockNode] = []

        if let existing,
           text.hasPrefix(existing.source),
           existing.sealedByteOffset > 0,
           existing.sealedByteOffset <= text.utf8.count,
           StreamingMarkdownSplitter.canSplitIncrementally(text) {
            sealedOffset = existing.sealedByteOffset
            sealedBlocks = existing.sealedBlocks
        }

        let utf8 = text.utf8
        if let nextSeal = StreamingMarkdownSplitter.safeSealOffset(in: text, from: sealedOffset),
           nextSeal > sealedOffset,
           nextSeal <= utf8.count {
            let fromIdx = utf8.index(utf8.startIndex, offsetBy: sealedOffset)
            let toIdx = utf8.index(utf8.startIndex, offsetBy: nextSeal)
            let newlyClosed = String(text[fromIdx..<toIdx])
            sealedBlocks.append(contentsOf: MarkdownBlockTree.build(from: newlyClosed, workspacePath: workspacePath))
            sealedOffset = nextSeal
        }

        let tailStart = utf8.index(utf8.startIndex, offsetBy: sealedOffset)
        let tailSource = String(text[tailStart...])
        let tailBlocks = tailSource.isEmpty ? [] : MarkdownBlockTree.build(from: tailSource, workspacePath: workspacePath)
        let combined = sealedBlocks + tailBlocks
        let combinedSegments = MarkdownSegment.segments(of: combined)
        let openFence = StreamingMarkdownSplitter.hasUnclosedCodeFence(tailSource)

        lock.withLock {
            streamingSlots[id] = StreamingSlot(
                source: text,
                sealedByteOffset: sealedOffset,
                sealedBlocks: sealedBlocks,
                blocks: combined,
                segments: combinedSegments,
                reuseKind: Self.classifyReuseKind(combinedSegments),
                hasOpenCodeFence: openFence
            )
            // Defensive cap so forgotten IDs can never accumulate unboundedly.
            if streamingSlots.count > 8 {
                let overflow = streamingSlots.keys.filter { $0 != id }.prefix(streamingSlots.count - 8)
                for key in overflow {
                    streamingSlots.removeValue(forKey: key)
                }
            }
        }
    }
}

private struct MarkdownRenderCacheKey: EnvironmentKey {
    static let defaultValue: MarkdownRenderCache? = nil
}

public extension EnvironmentValues {
    var hapiMarkdownCache: MarkdownRenderCache? {
        get { self[MarkdownRenderCacheKey.self] }
        set { self[MarkdownRenderCacheKey.self] = newValue }
    }
}

/// Normally prewarmed before publishing the chat snapshot. An on-demand
/// miss keeps previous content until the new revision has been parsed.
public struct CachedMarkdownView: View {
    public let markdown: String
    public let isStreaming: Bool
    @Environment(\.hapiMarkdownCache) private var cache
    /// Keyed by source text so a recycled hosting cell never displays another
    /// message's fallback blocks.
    @State private var prepared: (source: String, workspacePath: String?, segments: [MarkdownSegment])?

    public init(markdown: String, isStreaming: Bool = false) {
        self.markdown = markdown
        self.isStreaming = isStreaming
    }

    private var deferTrailingCodeHighlight: Bool {
        guard isStreaming else { return false }
        return cache?.hasOpenCodeFence(for: markdown)
            ?? StreamingMarkdownSplitter.hasUnclosedCodeFence(markdown)
    }

    public var body: some View {
        let cachedSegments = cache?.cachedSegments(markdown)
        let workspacePath = cache?.workspacePath
        let resolvedSegments = cachedSegments ?? (
            prepared?.source == markdown && prepared?.workspacePath == workspacePath ? prepared?.segments : nil
        )
        Group {
            if cache != nil {
                if let resolvedSegments {
                    MarkdownView(segments: resolvedSegments, deferTrailingCodeHighlight: deferTrailingCodeHighlight)
                } else {
                    Text(markdown).textSelection(.enabled)
                }
            } else {
                MarkdownView(markdown: markdown, deferTrailingCodeHighlight: deferTrailingCodeHighlight)
            }
        }
        .task(id: [markdown, workspacePath]) {
            guard let cache else { return }
            // Cache hit: skip mutating `@State` so scrolling cells do not pay
            // a redundant second SwiftUI/UIKit layout pass after dequeue.
            if cache.cachedSegments(markdown) != nil {
                if prepared != nil { prepared = nil }
                return
            }
            if isStreaming {
                let source = markdown
                let workspacePath = cache.workspacePath
                let segments = await Task.detached {
                    MarkdownSegment.segments(of: MarkdownBlockTree.build(from: source, workspacePath: workspacePath))
                }.value
                if !Task.isCancelled { prepared = (source, workspacePath, segments) }
            } else {
                await cache.prepare([markdown])
                guard !Task.isCancelled else { return }
                if let segments = cache.cachedSegments(markdown) {
                    prepared = (markdown, cache.workspacePath, segments)
                } else {
                    let source = markdown
                    let workspacePath = cache.workspacePath
                    let segments = await Task.detached {
                        MarkdownSegment.segments(of: MarkdownBlockTree.build(from: source, workspacePath: workspacePath))
                    }.value
                    if !Task.isCancelled { prepared = (source, workspacePath, segments) }
                }
            }
        }
    }
}
