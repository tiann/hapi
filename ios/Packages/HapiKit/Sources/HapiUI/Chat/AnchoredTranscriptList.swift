#if os(iOS)
import Observation
import SwiftUI
import UIKit
import os

public struct TranscriptViewport: Equatable {
    public let followsTail: Bool
    public let needsOlder: Bool
    public let isAtBottom: Bool
    /// Hysteretic button affordance, not a tail-following threshold.
    public let isAwayFromBottom: Bool
}

/// SwiftUI owns message content; UIKit owns scrolling, recycling and layout
/// transactions. In particular, a prepend never issues scrollToItem.
public struct AnchoredTranscriptList<Item: Identifiable & Equatable>: UIViewControllerRepresentable where Item.ID == String {
    public var items: [Item]
    public var historyVersion: Int
    public var jumpToken: Int
    public var historyControlID: String
    public var isInspectionPresented: Bool
    public var onViewport: (TranscriptViewport) -> Void
    public var onLayout: (Int, Bool) -> Void
    public var onTailDisplayed: () -> Void
    public var spacingBefore: (Item?, Item) -> CGFloat
    public var reuseIdentifier: (Item) -> String
    public var content: (Item) -> AnyView
    fileprivate var environment = EnvironmentValues()

    public init(items: [Item], historyVersion: Int, jumpToken: Int, historyControlID: String,
                isInspectionPresented: Bool = false,
                onViewport: @escaping (TranscriptViewport) -> Void,
                onLayout: @escaping (Int, Bool) -> Void,
                onTailDisplayed: @escaping () -> Void = {},
                spacingBefore: @escaping (Item?, Item) -> CGFloat = { _, _ in 12 },
                reuseIdentifier: @escaping (Item) -> String = { _ in "message" },
                content: @escaping (Item) -> AnyView) {
        self.items = items
        self.historyVersion = historyVersion
        self.jumpToken = jumpToken
        self.historyControlID = historyControlID
        self.isInspectionPresented = isInspectionPresented
        self.onViewport = onViewport
        self.onLayout = onLayout
        self.onTailDisplayed = onTailDisplayed
        self.spacingBefore = spacingBefore
        self.reuseIdentifier = reuseIdentifier
        self.content = content
    }

    public func makeUIViewController(context: Context) -> TranscriptCollectionController<Item> {
        TranscriptCollectionController()
    }

    public func updateUIViewController(_ controller: TranscriptCollectionController<Item>, context: Context) {
        var next = self
        next.environment = context.environment
        // SwiftUI re-runs this update only when an environment value read here
        // changes (strictly so on iOS 27; even `@Environment(\.self)` is tracked
        // per key). Hosted rows render from the copied snapshot in their own
        // hosting roots, so read every value they follow at runtime.
        _ = context.environment.dynamicTypeSize
        _ = context.environment.legibilityWeight
        _ = context.environment.hapiTypography
        _ = context.environment.locale
        _ = context.environment.layoutDirection
        _ = context.environment.colorScheme
        _ = context.environment.hapiTheme
        _ = context.environment.hapiOpenURL
        _ = context.environment.isEnabled
        controller.update(next)
    }
}

struct ReadingAnchor {
    let id: String
    let offset: CGFloat
}

/// Stable-ID height estimates survive prepends and cell recycling. Unlike a
/// flow layout, offscreen measurements are not discarded on every snapshot.
/// Offset deltas participate in UIKit's layout, preserving an active pan/fling.
final class TranscriptLayout: UICollectionViewLayout {
    var anchorForUpdate: ReadingAnchor?
    var followsTail = true
    private var ids: [String] = []
    private var indicesByID: [String: Int] = [:]
    private var heights: [String: CGFloat] = [:]
    // Preserve enough estimated space for the current partial row to remain
    // visible while invalidated measurements are replaced. This is not a
    // cached measurement and must never be used to clamp a reading offset.
    private var anchorHeightEstimate: (id: String, height: CGFloat)?
    private var frames: [CGRect] = []
    private var attributes: [UICollectionViewLayoutAttributes?] = []
    private var width: CGFloat = 0
    private var spacingBefore: [CGFloat] = []
    private var contentHeight: CGFloat = 0
    private var dirtyFromIndex: Int? = 0
    #if DEBUG
    private(set) var attributeCreationCount = 0
    private(set) var visibleQueryProbeCount = 0
    #endif

    func setItems(_ ids: [String], width: CGFloat, spacingBefore: [CGFloat]? = nil,
                  invalidateMeasurements: Bool = false) {
        let spacing = spacingBefore ?? Array(repeating: CGFloat(12), count: ids.count)
        precondition(spacing.count == ids.count)
        let structureChanged = self.ids != ids
        let widthChanged = self.width != width
        let spacingChanged = self.spacingBefore != spacing
        guard structureChanged || widthChanged || spacingChanged || invalidateMeasurements else { return }
        let contentWidthChanged = abs(HapiReadingLayout.contentWidth(in: self.width) - HapiReadingLayout.contentWidth(in: width)) > 0.5
        if invalidateMeasurements || contentWidthChanged {
            anchorHeightEstimate = anchorForUpdate.flatMap { anchor in
                guard let index = indicesByID[anchor.id], frames.indices.contains(index) else { return nil }
                return (anchor.id, max(frames[index].height, 1 - anchor.offset))
            }
            heights.removeAll()
        }
        // Preserve already-computed frames and cached attributes for an unchanged
        // leading prefix (the common case when streaming appends rows at the tail).
        var preservedPrefix = 0
        if !invalidateMeasurements && !widthChanged {
            let limit = min(self.ids.count, ids.count)
            while preservedPrefix < limit
                && self.ids[preservedPrefix] == ids[preservedPrefix]
                && self.spacingBefore[preservedPrefix] == spacing[preservedPrefix] {
                preservedPrefix += 1
            }
        }
        self.width = width
        self.spacingBefore = spacing
        if structureChanged {
            self.ids = ids
            indicesByID.removeAll(keepingCapacity: true)
            for (index, id) in ids.enumerated() { indicesByID[id] = index }
            heights = heights.filter { indicesByID[$0.key] != nil }
            if preservedPrefix > 0 {
                if frames.count > ids.count {
                    frames.removeSubrange(ids.count..<frames.count)
                    attributes.removeSubrange(ids.count..<attributes.count)
                } else if frames.count < ids.count {
                    frames.append(contentsOf: repeatElement(.zero, count: ids.count - frames.count))
                    attributes.append(contentsOf: repeatElement(nil, count: ids.count - attributes.count))
                }
                for index in preservedPrefix..<ids.count {
                    frames[index] = .zero
                    attributes[index] = nil
                }
            } else {
                frames = Array(repeating: .zero, count: ids.count)
                attributes = Array(repeating: nil, count: ids.count)
            }
        }
        let nextDirty = preservedPrefix
        dirtyFromIndex = dirtyFromIndex.map { min($0, nextDirty) } ?? nextDirty
        invalidateLayout()
    }

    private func estimatedHeight(for id: String) -> CGFloat {
        if let height = heights[id] { return height }
        if let estimate = anchorHeightEstimate, estimate.id == id { return estimate.height }
        return 100
    }

    override func prepare() {
        super.prepare()
        guard let start = dirtyFromIndex else { return }
        dirtyFromIndex = nil
        let clampedStart = min(start, ids.count)
        var y: CGFloat = clampedStart == 0 ? 0 : frames[clampedStart - 1].maxY
        let contentWidth = HapiReadingLayout.contentWidth(in: width)
        for index in clampedStart..<ids.count {
            y += spacingBefore[index]
            let height = estimatedHeight(for: ids[index])
            let frame = CGRect(x: (width - contentWidth) / 2, y: y, width: contentWidth, height: height)
            if frame != frames[index] {
                frames[index] = frame
                // Never mutate attributes already handed to UIKit. Recreate
                // them lazily only if this row is actually requested again.
                attributes[index] = nil
            }
            y += height
        }
        contentHeight = y + 12
    }

    override var collectionViewContentSize: CGSize { CGSize(width: width, height: contentHeight) }

    override func layoutAttributesForElements(in rect: CGRect) -> [UICollectionViewLayoutAttributes]? {
        guard !rect.isNull, !frames.isEmpty else { return [] }
        // Positive, non-overlapping rows: binary-search the first possible
        // intersection, then inspect only the viewport/prefetch range.
        var lower = 0
        var upper = frames.count
        while lower < upper {
            let middle = (lower + upper) / 2
            #if DEBUG
            visibleQueryProbeCount += 1
            #endif
            if frames[middle].maxY < rect.minY { lower = middle + 1 }
            else { upper = middle }
        }
        var result: [UICollectionViewLayoutAttributes] = []
        var index = lower
        while index < frames.count {
            #if DEBUG
            visibleQueryProbeCount += 1
            #endif
            let frame = frames[index]
            if frame.minY > rect.maxY { break }
            if frame.intersects(rect) { result.append(attributesForItem(at: index)) }
            index += 1
        }
        return result
    }

    override func layoutAttributesForItem(at indexPath: IndexPath) -> UICollectionViewLayoutAttributes? {
        guard indexPath.section == 0, frames.indices.contains(indexPath.item) else { return nil }
        return attributesForItem(at: indexPath.item)
    }

    private func attributesForItem(at index: Int) -> UICollectionViewLayoutAttributes {
        if let cached = attributes[index] { return cached }
        let value = UICollectionViewLayoutAttributes(forCellWith: IndexPath(item: index, section: 0))
        value.frame = frames[index]
        attributes[index] = value
        #if DEBUG
        attributeCreationCount += 1
        #endif
        return value
    }

    override func shouldInvalidateLayout(forPreferredLayoutAttributes preferredAttributes: UICollectionViewLayoutAttributes,
                                         withOriginalAttributes originalAttributes: UICollectionViewLayoutAttributes) -> Bool {
        abs(preferredAttributes.size.height - originalAttributes.size.height) > 0.5
    }

    override func invalidationContext(forPreferredLayoutAttributes preferredAttributes: UICollectionViewLayoutAttributes,
                                      withOriginalAttributes originalAttributes: UICollectionViewLayoutAttributes) -> UICollectionViewLayoutInvalidationContext {
        let context = super.invalidationContext(forPreferredLayoutAttributes: preferredAttributes,
                                               withOriginalAttributes: originalAttributes)
        let index = originalAttributes.indexPath.item
        guard ids.indices.contains(index), let view = collectionView else { return context }
        // UIKit may supply attributes from before width or typography invalidation.
        prepare()
        let currentFrame = frames[index]
        let height = max(1, preferredAttributes.size.height)
        let delta = height - estimatedHeight(for: ids[index])
        heights[ids[index]] = height
        if anchorHeightEstimate?.id == ids[index] { anchorHeightEstimate = nil }
        dirtyFromIndex = min(dirtyFromIndex ?? index, index)
        context.invalidateItems(at: [preferredAttributes.indexPath])
        let viewportTop = view.contentOffset.y + view.adjustedContentInset.top
        if followsTail || currentFrame.maxY <= viewportTop {
            context.contentOffsetAdjustment.y += delta
        } else if currentFrame.minY <= viewportTop,
                  currentFrame.minY + height <= viewportTop {
            // A font reduction can make the first partial row shorter than
            // the reading offset. Keep its last point visible, not a later row.
            context.contentOffsetAdjustment.y += currentFrame.minY + height - 1 - viewportTop
        }
        return context
    }

    override func targetContentOffset(forProposedContentOffset proposedContentOffset: CGPoint) -> CGPoint {
        guard let view = collectionView else { return proposedContentOffset }
        prepare()
        if followsTail { return CGPoint(x: proposedContentOffset.x, y: bottomOffset(view)) }
        if let anchor = anchorForUpdate, let index = indicesByID[anchor.id],
           let frame = layoutAttributesForItem(at: IndexPath(item: index, section: 0))?.frame {
            // Only clamp against a measured height, never the temporary estimate.
            let offset = heights[anchor.id] == nil ? anchor.offset : max(anchor.offset, 1 - frame.height)
            return CGPoint(x: proposedContentOffset.x,
                           y: frame.minY - offset - view.adjustedContentInset.top)
        }
        return proposedContentOffset
    }

    func frame(for id: String) -> CGRect? {
        guard let index = indicesByID[id], frames.indices.contains(index) else { return nil }
        return frames[index]
    }

    func invalidateHeight(for id: String) {
        heights.removeValue(forKey: id)
    }

    func bottomOffset(_ view: UICollectionView) -> CGFloat {
        max(-view.adjustedContentInset.top,
            collectionViewContentSize.height - view.bounds.height + view.adjustedContentInset.bottom)
    }

    func correctOffset(to y: CGFloat) {
        guard let view = collectionView, abs(view.contentOffset.y - y) > 0.5 else { return }
        let context = UICollectionViewLayoutInvalidationContext()
        context.contentOffsetAdjustment.y = y - view.contentOffset.y
        invalidateLayout(with: context)
    }

    #if DEBUG
    /// Read-only state for CI diagnosis; callers must not use this to advance layout.
    func diagnosticSnapshot(anchorID: String, in view: UICollectionView) -> [String: Any] {
        let index = indicesByID[anchorID]
        let frame = index.flatMap { frames.indices.contains($0) ? frames[$0] : nil }
        let updateAnchor: Any = anchorForUpdate.map {
            ["id": $0.id, "offset": Double($0.offset)]
        } ?? NSNull()
        let heightEstimate: Any = anchorHeightEstimate.map {
            ["id": $0.id, "height": Double($0.height)]
        } ?? NSNull()
        let viewportTop = view.contentOffset.y + view.adjustedContentInset.top
        return [
            "anchorItemID": anchorID,
            "anchorIndex": index ?? -1,
            "anchorFrame": (frame.map {
                [Double($0.minX), Double($0.minY), Double($0.width), Double($0.height)]
            } as Any?) ?? NSNull(),
            "anchorOffsetFromViewportTop": (frame.map { Double($0.minY - viewportTop) } as Any?) ?? NSNull(),
            "anchorMeasuredHeight": (heights[anchorID].map { Double($0) } as Any?) ?? NSNull(),
            "anchorEstimatedHeight": Double(estimatedHeight(for: anchorID)),
            "anchorHeightEstimate": heightEstimate,
            "anchorForUpdate": updateAnchor,
            "contentOffset": [Double(view.contentOffset.x), Double(view.contentOffset.y)],
            "contentSize": [Double(collectionViewContentSize.width), Double(collectionViewContentSize.height)],
            "viewportHeight": Double(view.bounds.height),
            "adjustedTopInset": Double(view.adjustedContentInset.top),
            "followsTail": followsTail,
            "dirtyFromIndex": dirtyFromIndex ?? -1,
        ]
    }
    #endif
}

private final class TranscriptCollectionView: UICollectionView {
    var accessibilityIntent: (() -> Void)?
    override func accessibilityScroll(_ direction: UIAccessibilityScrollDirection) -> Bool {
        accessibilityIntent?()
        return super.accessibilityScroll(direction)
    }
}

/// Finds the current first responder to tell an editing keyboard apart
/// from a read-only selection.
@MainActor
private enum KeyboardResponder {
    static weak var found: UIResponder?

    static func isEditingText() -> Bool {
        found = nil
        UIApplication.shared.sendAction(#selector(UIResponder.hapiCaptureFirstResponder(_:)), to: nil, from: nil, for: nil)
        defer { found = nil }
        switch found {
        case let view as UITextView: return view.isEditable
        case is UIKeyInput: return true
        default: return false
        }
    }
}

extension UIResponder {
    @objc fileprivate func hapiCaptureFirstResponder(_ sender: Any?) {
        MainActor.assumeIsolated { KeyboardResponder.found = self }
    }
}

/// Lets the keyboard-dismiss tap run alongside cell gestures instead of
/// waiting for them to fail.
private final class SimultaneousGestureDelegate: NSObject, UIGestureRecognizerDelegate {
    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                           shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }
}

/// Drops lingering text selections when UIKit recycles a hosting cell without
/// forcing SwiftUI to tear down the underlying view subtree.
private final class TranscriptCollectionCell: UICollectionViewCell {
    override func prepareForReuse() {
        super.prepareForReuse()
        Self.clearTextSelection(in: contentView)
    }

    private static func clearTextSelection(in view: UIView) {
        if let textView = view as? UITextView, textView.selectedRange.length > 0 {
            textView.selectedRange = NSRange(location: 0, length: 0)
        }
        for subview in view.subviews {
            clearTextSelection(in: subview)
        }
    }
}

/// Keep hosting roots alive across unrelated transcript updates. The small
/// SwiftUI wrapper reads `revision` only when environment/capture context
/// changes; ordinary offscreen item updates never wake unchanged visible rows.
@MainActor @Observable
private final class TranscriptContent<Item> {
    @ObservationIgnored var render: (Item) -> AnyView = { _ in AnyView(EmptyView()) }
    @ObservationIgnored var environment = EnvironmentValues()
    var revision = 0
}

private struct TranscriptHostedRow<Item>: View {
    let item: Item
    let content: TranscriptContent<Item>

    var body: some View {
        _ = content.revision
        return content.render(item).environment(\.self, content.environment)
    }
}

public final class TranscriptCollectionController<Item: Identifiable & Equatable>: UIViewController, UICollectionViewDelegate where Item.ID == String {
    private let layout = TranscriptLayout()
    private lazy var collection = TranscriptCollectionView(frame: .zero, collectionViewLayout: layout)
    private var source: UICollectionViewDiffableDataSource<Int, String>!
    private var configuration: AnchoredTranscriptList<Item>?
    private var pending: AnchoredTranscriptList<Item>?
    private var items: [Item] = []
    private var values: [String: Item] = [:]
    private var applying = false
    private var configuredWidth: CGFloat = 0
    private var configuredSpacing: [CGFloat] = []
    private var renderedHistoryVersion = -1
    private var lastJumpToken = 0
    private var reportScheduled = false
    private var contentBumpScheduled = false
    private var lastViewport: TranscriptViewport?
    private var bottomProximity = TranscriptBottomProximity()
    private let content = TranscriptContent<Item>()
    private var registeredReuseIdentifiers: Set<String> = ["message"]
    /// Reuse identifier last dequeued for each live item ID. UIKit forbids
    /// `reconfigureItems` when an item's reuse identifier changes — `drain()`
    /// routes those IDs through `reloadItems` instead.
    private var cellReuseIdentifiersByItemID: [String: String] = [:]
    /// Far-offscreen items whose value changed while skipped from `source.apply`;
    /// cleared on dequeue or applied on `willDisplay` if UIKit retained a cell.
    private var pendingOffscreenReconfigureIDs: Set<String> = []
    #if DEBUG
    private(set) var cellConfigurationCount = 0
    #endif
    private let logger = Logger(subsystem: "run.hapi", category: "Transcript")
    /// Downward finger travel that dismisses the keyboard. `.interactive`
    /// alone only reacts once the finger reaches the keyboard's top edge,
    /// which sits below the (non-accessory) composer: a long drag.
    private let keyboardDismissDistance: CGFloat = 32
    private var dismissedKeyboardThisDrag = false
    private let keyboardTapDelegate = SimultaneousGestureDelegate()

    public override func loadView() { view = collection }

    public override func viewDidLoad() {
        super.viewDidLoad()
        collection.backgroundColor = .clear
        collection.keyboardDismissMode = .interactive
        // Tap anywhere in the transcript to dismiss the keyboard. The tap
        // still reaches links, buttons and cards; long presses and text
        // selection are separate gestures and are unaffected.
        let dismissTap = UITapGestureRecognizer(target: self, action: #selector(dismissKeyboardOnTap))
        dismissTap.cancelsTouchesInView = false
        dismissTap.delegate = keyboardTapDelegate
        collection.addGestureRecognizer(dismissTap)
        collection.contentInsetAdjustmentBehavior = .never
        collection.alwaysBounceVertical = true
        collection.delegate = self
        collection.accessibilityIdentifier = "chat-transcript"
        collection.register(TranscriptCollectionCell.self, forCellWithReuseIdentifier: "message")
        collection.accessibilityIntent = { [weak self] in
            self?.layout.followsTail = false
            self?.reportViewport(deferred: false)
        }
        source = UICollectionViewDiffableDataSource<Int, String>(collectionView: collection) { [weak self] view, index, id in
            guard let self, let item = self.values[id] else {
                return view.dequeueReusableCell(withReuseIdentifier: "message", for: index)
            }
            let reuseID = self.configuration?.reuseIdentifier(item) ?? "message"
            if self.registeredReuseIdentifiers.insert(reuseID).inserted {
                view.register(TranscriptCollectionCell.self, forCellWithReuseIdentifier: reuseID)
            }
            let cell = view.dequeueReusableCell(withReuseIdentifier: reuseID, for: index)
            self.cellReuseIdentifiersByItemID[id] = cell.reuseIdentifier ?? reuseID
            self.pendingOffscreenReconfigureIDs.remove(id)
            #if DEBUG
            self.cellConfigurationCount += 1
            #endif
            let width = HapiReadingLayout.contentWidth(in: view.bounds.width)
            cell.contentConfiguration = UIHostingConfiguration {
                TranscriptHostedRow(item: item, content: self.content)
                    .frame(width: width, alignment: .leading)
            }.margins(.all, 0)
            cell.backgroundColor = .clear
            cell.accessibilityIdentifier = "chat-row-\(id)"
            return cell
        }
    }

    public override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        guard collection.bounds.width > 24 else { return }
        if abs(configuredWidth - collection.bounds.width) > 0.5, !applying {
            if pending == nil { pending = configuration }
            drain()
        } else if layout.followsTail, !applying, !collection.isDragging {
            layout.correctOffset(to: layout.bottomOffset(collection))
        }
        reportViewport()
    }

    func update(_ configuration: AnchoredTranscriptList<Item>) {
        loadViewIfNeeded()
        pending = configuration
        // The first SwiftUI update may arrive before UIKit supplies bounds.
        guard collection.bounds.width > 24 else { return }
        drain()
    }

    private func captureAnchor() -> ReadingAnchor? {
        let top = collection.contentOffset.y + collection.adjustedContentInset.top
        let bottom = collection.contentOffset.y + collection.bounds.height - collection.adjustedContentInset.bottom
        for index in collection.indexPathsForVisibleItems.sorted() {
            guard let id = source.itemIdentifier(for: index), id != configuration?.historyControlID,
                  let frame = layout.layoutAttributesForItem(at: index)?.frame,
                  frame.maxY > top, frame.minY < bottom else { continue }
            return ReadingAnchor(id: id, offset: frame.minY - top)
        }
        return nil
    }

    private func drain() {
        guard !applying, var next = pending else { return }
        pending = nil
        // The producer must give distinct logical rows distinct IDs. As a
        // final guard against repeated deliveries, retain the latest value
        // at the first occurrence's position. Normalize ALL consumers, not
        // only the dictionary: diffable snapshots also reject duplicate IDs.
        var order: [String] = []
        order.reserveCapacity(next.items.count)
        var nextValues: [String: Item] = [:]
        nextValues.reserveCapacity(next.items.count)
        for item in next.items {
            if nextValues[item.id] == nil { order.append(item.id) }
            nextValues[item.id] = item
        }
        let duplicates = next.items.count - order.count
        if duplicates > 0 {
            logger.error("Coalesced \(duplicates) duplicate transcript row IDs")
            next.items = order.compactMap { nextValues[$0] }
        }
        let previousValues = values
        let oldHeight = layout.collectionViewContentSize.height
        let widthChanged = abs(configuredWidth - collection.bounds.width) > 0.5
        let contentWidthChanged = abs(HapiReadingLayout.contentWidth(in: configuredWidth)
            - HapiReadingLayout.contentWidth(in: collection.bounds.width)) > 0.5
        let metricsChanged = configuration.map {
            $0.environment.dynamicTypeSize != next.environment.dynamicTypeSize
                || $0.environment.legibilityWeight != next.environment.legibilityWeight
                || $0.environment.hapiTypography != next.environment.hapiTypography
                || $0.environment.locale != next.environment.locale
                || $0.environment.layoutDirection != next.environment.layoutDirection
        } ?? true
        let environmentChanged = configuration.map {
            metricsChanged
                || $0.environment.colorScheme != next.environment.colorScheme
                || $0.environment.hapiTheme != next.environment.hapiTheme
                || $0.environment.isEnabled != next.environment.isEnabled
        } ?? false
        var spacing: [CGFloat] = []
        spacing.reserveCapacity(next.items.count)
        for index in next.items.indices {
            let previous = index > 0 ? next.items[index - 1] : nil
            spacing.append(max(0, next.spacingBefore(previous, next.items[index])))
        }
        let spacingChanged = configuredSpacing != spacing
        let structureChanged = items.count != next.items.count
            || zip(items, next.items).contains { $0.id != $1.id }
        var changedExisting: [String] = []
        var anyItemChanged = false
        for item in next.items {
            if contentWidthChanged || metricsChanged || previousValues[item.id] != item {
                anyItemChanged = true
                if previousValues[item.id] != nil {
                    changedExisting.append(item.id)
                }
            }
        }
        let jump = next.jumpToken != lastJumpToken
        lastJumpToken = next.jumpToken
        if jump { layout.followsTail = true }
        // Opening an inspector expresses reading intent, even at the tail.
        // Closing it does not silently opt back into following new messages.
        if next.isInspectionPresented { layout.followsTail = false }
        // Capture at COMMIT, after any reader motion during the request.
        layout.anchorForUpdate = layout.followsTail ? nil : captureAnchor()
        let previousConfig = configuration
        configuration = next
        // Always refresh the backing render closure and environment snapshot,
        // but only wake existing visible hosting rows when environment/context
        // changed (not on offscreen-only item streaming updates).
        content.render = next.content
        content.environment = next.environment
        let contextOnlyUpdate = previousConfig != nil
            && !structureChanged && !widthChanged && !spacingChanged && !anyItemChanged
            && !jump
            && previousConfig?.isInspectionPresented == next.isInspectionPresented
            && previousConfig?.historyVersion == next.historyVersion
        if environmentChanged || contextOnlyUpdate {
            scheduleContentRevisionBump()
        }
        items = next.items
        values = nextValues
        configuredWidth = collection.bounds.width
        configuredSpacing = spacing
        guard structureChanged || widthChanged || metricsChanged || spacingChanged || anyItemChanged else {
            if jump { layout.correctOffset(to: layout.bottomOffset(collection)) }
            layout.anchorForUpdate = nil
            acknowledgeLayout(version: next.historyVersion, madeProgress: false)
            reportViewport()
            return
        }
        // When only far-offscreen items changed (e.g. live streaming at the tail
        // while reading history), skip `NSDiffableDataSourceSnapshot` / `source.apply`
        // and `layoutIfNeeded()`. `values` already holds the latest items, and
        // `willDisplay` guarantees any prefetched cell is reconfigured if shown.
        if !structureChanged && !widthChanged && !metricsChanged && !spacingChanged && !layout.followsTail {
            let activeBounds = collection.bounds.insetBy(dx: 0, dy: -max(400, collection.bounds.height * 2))
            var nearChanged: [String] = []
            for id in changedExisting {
                let isMounted = source.indexPath(for: id).flatMap { collection.cellForItem(at: $0) } != nil
                let isNear = layout.frame(for: id).map { $0.intersects(activeBounds) } ?? true
                if isMounted || isNear {
                    nearChanged.append(id)
                } else {
                    pendingOffscreenReconfigureIDs.insert(id)
                    layout.invalidateHeight(for: id)
                }
            }
            if nearChanged.isEmpty {
                if jump { layout.correctOffset(to: layout.bottomOffset(collection)) }
                layout.anchorForUpdate = nil
                acknowledgeLayout(version: next.historyVersion, madeProgress: false)
                reportViewport()
                return
            }
            changedExisting = nearChanged
        } else {
            // Structural/layout changes apply a fresh snapshot; prune stale IDs.
            pendingOffscreenReconfigureIDs = pendingOffscreenReconfigureIDs.filter { nextValues[$0] != nil }
            if structureChanged {
                cellReuseIdentifiersByItemID = cellReuseIdentifiersByItemID.filter { nextValues[$0.key] != nil }
            }
        }
        applying = true
        layout.setItems(order, width: configuredWidth, spacingBefore: spacing,
                        invalidateMeasurements: metricsChanged)
        var snapshot = NSDiffableDataSourceSnapshot<Int, String>()
        snapshot.appendSections([0])
        snapshot.appendItems(order)
        if !changedExisting.isEmpty {
            var reconfigureIDs: [String] = []
            var reloadIDs: [String] = []
            reconfigureIDs.reserveCapacity(changedExisting.count)
            for id in changedExisting {
                if let existingReuseID = cellReuseIdentifiersByItemID[id],
                   let item = nextValues[id],
                   next.reuseIdentifier(item) != existingReuseID {
                    reloadIDs.append(id)
                } else {
                    reconfigureIDs.append(id)
                }
            }
            if !reconfigureIDs.isEmpty {
                snapshot.reconfigureItems(reconfigureIDs)
            }
            if !reloadIDs.isEmpty {
                snapshot.reloadItems(reloadIDs)
            }
        }
        source.apply(snapshot, animatingDifferences: false) { [weak self] in
            guard let self else { return }
            self.collection.layoutIfNeeded()
            let target = self.layout.targetContentOffset(forProposedContentOffset: self.collection.contentOffset)
            self.layout.correctOffset(to: target.y)
            self.layout.anchorForUpdate = nil
            self.applying = false
            let addedRows = self.items.contains { $0.id != next.historyControlID && previousValues[$0.id] == nil }
            let grew = self.layout.collectionViewContentSize.height > oldHeight + 1
            self.acknowledgeLayout(version: next.historyVersion, madeProgress: addedRows || grew)
            self.reportViewport()
            self.drain()
        }
    }

    private func scheduleContentRevisionBump() {
        guard !contentBumpScheduled else { return }
        contentBumpScheduled = true
        // Mutate `@Observable` outside SwiftUI's `updateUIViewController` pass
        // to avoid re-entering SwiftUI's graph lock on iOS 27+.
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.contentBumpScheduled = false
            self.content.revision += 1
        }
    }

    private func acknowledgeLayout(version: Int, madeProgress: Bool) {
        guard version != renderedHistoryVersion else { return }
        renderedHistoryVersion = version
        let callback = configuration?.onLayout
        DispatchQueue.main.async { [weak self] in
            self?.reportViewport(deferred: false)
            callback?(version, madeProgress)
        }
    }

    private func reportViewport(deferred: Bool = true) {
        if deferred {
            guard !reportScheduled else { return }
            reportScheduled = true
            DispatchQueue.main.async { [weak self] in
                self?.reportScheduled = false
                self?.reportViewport(deferred: false)
            }
            return
        }
        guard !applying, collection.bounds.height > 0, configuration != nil else { return }
        let height = collection.bounds.height - collection.adjustedContentInset.top - collection.adjustedContentInset.bottom
        let top = max(0, collection.contentOffset.y + collection.adjustedContentInset.top)
        let bottomDistance = layout.bottomOffset(collection) - collection.contentOffset.y
        let short = layout.collectionViewContentSize.height <= height + 1
        bottomProximity.update(bottomDistance: Double(bottomDistance), followsTail: layout.followsTail)
        let viewport = TranscriptViewport(
            followsTail: layout.followsTail,
            needsOlder: configuration?.isInspectionPresented != true && (short || (!layout.followsTail && top <= height)),
            isAtBottom: bottomDistance <= 1,
            isAwayFromBottom: bottomProximity.isAwayFromBottom
        )
        if viewport.isAtBottom && viewport.followsTail && configuration?.isInspectionPresented != true
            && !collection.isDragging && !collection.isDecelerating {
            configuration?.onTailDisplayed()
        }
        guard viewport != lastViewport else { return }
        lastViewport = viewport
        configuration?.onViewport(viewport)
    }

    public func collectionView(_ collectionView: UICollectionView,
                               willDisplay cell: UICollectionViewCell,
                               forItemAt indexPath: IndexPath) {
        guard let id = source.itemIdentifier(for: indexPath),
              pendingOffscreenReconfigureIDs.remove(id) != nil,
              let item = values[id] else { return }
        #if DEBUG
        cellConfigurationCount += 1
        #endif
        let width = HapiReadingLayout.contentWidth(in: collectionView.bounds.width)
        cell.contentConfiguration = UIHostingConfiguration {
            TranscriptHostedRow(item: item, content: self.content)
                .frame(width: width, alignment: .leading)
        }.margins(.all, 0)
        if let reuseID = cell.reuseIdentifier {
            cellReuseIdentifiersByItemID[id] = reuseID
        }
        cell.backgroundColor = .clear
        cell.accessibilityIdentifier = "chat-row-\(id)"
    }

    public func scrollViewWillBeginDragging(_ scrollView: UIScrollView) {
        dismissedKeyboardThisDrag = false
        layout.followsTail = false
        layout.anchorForUpdate = nil
        reportViewport(deferred: false)
    }

    public func scrollViewDidScroll(_ scrollView: UIScrollView) {
        if configuration?.isInspectionPresented != true, !applying, (collection.isDragging || collection.isDecelerating) {
            layout.followsTail = layout.bottomOffset(collection) - collection.contentOffset.y <= 1
        }
        dismissKeyboardOnDownwardDrag()
        reportViewport(deferred: !(collection.isDragging || collection.isDecelerating))
    }

    public func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) {
        if !decelerate { finishGesture() }
    }

    public func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) { finishGesture() }

    @objc private func dismissKeyboardOnTap() {
        // Only dismiss a real keyboard. A read-only text selection is also a
        // first responder; ending editing for it would drop the selection
        // whenever the reader taps a handle or the edit menu.
        guard let window = collection.window, KeyboardResponder.isEditingText() else { return }
        window.endEditing(false)
    }

    private func dismissKeyboardOnDownwardDrag() {
        guard collection.isDragging, !dismissedKeyboardThisDrag,
              collection.panGestureRecognizer.translation(in: collection).y >= keyboardDismissDistance,
              let window = collection.window else { return }
        dismissedKeyboardThisDrag = true
        window.endEditing(false)
    }

    private func finishGesture() {
        layout.followsTail = configuration?.isInspectionPresented != true && layout.bottomOffset(collection) - collection.contentOffset.y <= 1
        reportViewport(deferred: false)
    }
}
#endif
