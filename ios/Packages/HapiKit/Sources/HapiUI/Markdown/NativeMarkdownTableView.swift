#if canImport(UIKit)
import SwiftUI
import UIKit

/// Precomputed layout and styled cell strings for a rendered GFM table.
/// Cached in `TableRenderCache` so scrolling over tables avoids rebuilding
/// SwiftUI grids or re-measuring every cell on each dequeue.
@MainActor
final class MarkdownTableLayoutSnapshot {
    struct ThemeKey: Equatable {
        let isDark: Bool
        let textPrimary: Color
        let inlineCodeForeground: Color
        let inlineCodeBackground: Color
        let link: Color
        let tableHeaderBackground: Color
        let quoteBackground: Color
        let divider: Color

        init(_ theme: HapiTheme) {
            isDark = theme.isDark
            textPrimary = theme.textPrimary
            inlineCodeForeground = theme.inlineCodeForeground
            inlineCodeBackground = theme.inlineCodeBackground
            link = theme.link
            tableHeaderBackground = theme.tableHeaderBackground
            quoteBackground = theme.quoteBackground
            divider = theme.divider
        }
    }

    let model: MarkdownTableModel
    let themeKey: ThemeKey
    let typography: HapiTypography
    let displayScale: CGFloat

    let columns: Int
    let rowCount: Int
    let textColumnWidths: [CGFloat]
    let columnOriginsX: [CGFloat]
    let rowHeights: [CGFloat]
    let rowOriginsY: [CGFloat]
    let dividerHeight: CGFloat
    let totalSize: CGSize
    let cells: [NSAttributedString]
    let cellHasLinks: [Bool]
    let headerBackground: UIColor
    let stripeBackground: UIColor
    let dividerColor: UIColor

    static let horizontalPadding: CGFloat = 10
    static let verticalPadding: CGFloat = 6

    init(
        model: MarkdownTableModel,
        theme: HapiTheme,
        typography: HapiTypography,
        displayScale: CGFloat,
        minColumnWidth: CGFloat = MarkdownTableView.minimumColumnWidth,
        maxColumnWidth: CGFloat = MarkdownTableView.maximumColumnWidth
    ) {
        self.model = model
        self.themeKey = ThemeKey(theme)
        self.typography = typography
        self.displayScale = displayScale
        self.headerBackground = UIColor(theme.tableHeaderBackground)
        self.stripeBackground = UIColor(theme.quoteBackground.opacity(0.6))
        self.dividerColor = UIColor(theme.divider)
        self.dividerHeight = 1 / max(1, displayScale)

        let cols = max(model.header.count, model.rows.map(\.count).max() ?? 0)
        let rows = 1 + model.rows.count
        self.columns = cols
        self.rowCount = rows

        guard cols > 0, rows > 0 else {
            self.textColumnWidths = []
            self.columnOriginsX = []
            self.rowHeights = []
            self.rowOriginsY = []
            self.totalSize = .zero
            self.cells = []
            self.cellHasLinks = []
            return
        }

        let regularWeight: UIFont.Weight = typography.boldText ? .semibold : .regular
        let headerWeight: UIFont.Weight = typography.boldText ? .bold : .semibold
        let bodyFont = UIFont.systemFont(ofSize: typography.bodySize, weight: regularWeight)
        let boldBodyFont = Self.resolveFont(base: bodyFont, size: typography.bodySize, weight: regularWeight, bold: true, italic: false)
        let italicBodyFont = Self.resolveFont(base: bodyFont, size: typography.bodySize, weight: regularWeight, bold: false, italic: true)
        let boldItalicBodyFont = Self.resolveFont(base: bodyFont, size: typography.bodySize, weight: regularWeight, bold: true, italic: true)
        let headerFont = UIFont.systemFont(ofSize: typography.bodySize, weight: headerWeight)
        let boldHeaderFont = Self.resolveFont(base: headerFont, size: typography.bodySize, weight: headerWeight, bold: true, italic: false)
        let italicHeaderFont = Self.resolveFont(base: headerFont, size: typography.bodySize, weight: headerWeight, bold: false, italic: true)
        let boldItalicHeaderFont = Self.resolveFont(base: headerFont, size: typography.bodySize, weight: headerWeight, bold: true, italic: true)
        let bodyCodeFont = UIFont.monospacedSystemFont(ofSize: typography.inlineCodeSize, weight: regularWeight)
        let headerCodeFont = UIFont.monospacedSystemFont(ofSize: typography.inlineCodeSize, weight: headerWeight)

        let primaryColor = UIColor(theme.textPrimary)
        let codeFg = UIColor(theme.inlineCodeForeground)
        let codeBg = UIColor(theme.inlineCodeBackground)
        let linkColor = UIColor(theme.link)

        let paragraphStyles: [NSParagraphStyle] = (0..<cols).map { col in
            let style = NSMutableParagraphStyle()
            style.lineBreakMode = .byWordWrapping
            let alignment = col < model.columnAlignments.count ? model.columnAlignments[col] : nil
            switch alignment {
            case .center: style.alignment = .center
            case .right: style.alignment = .right
            case .left, nil: style.alignment = .natural
            }
            return style
        }

        var builtCells: [NSAttributedString] = []
        builtCells.reserveCapacity(rows * cols)
        var builtLinks: [Bool] = []
        builtLinks.reserveCapacity(rows * cols)

        func buildCell(_ source: AttributedString, col: Int, isHeader: Bool) {
            let paragraphStyle = paragraphStyles[col]
            let normalFont = isHeader ? headerFont : bodyFont
            let boldFont = isHeader ? boldHeaderFont : boldBodyFont
            let italicFont = isHeader ? italicHeaderFont : italicBodyFont
            let boldItalicFont = isHeader ? boldItalicHeaderFont : boldItalicBodyFont
            let codeFont = isHeader ? headerCodeFont : bodyCodeFont

            let output = NSMutableAttributedString()
            var hasLink = false
            for run in source.runs {
                let text = String(source[run.range].characters)
                var attrs: [NSAttributedString.Key: Any] = [
                    .foregroundColor: primaryColor,
                    .paragraphStyle: paragraphStyle,
                ]
                let intent = run.inlinePresentationIntent ?? []
                if intent.contains(.code) {
                    attrs[.font] = codeFont
                    attrs[.foregroundColor] = codeFg
                    attrs[.backgroundColor] = codeBg
                } else {
                    let isBold = intent.contains(.stronglyEmphasized)
                    let isItalic = intent.contains(.emphasized)
                    switch (isBold, isItalic) {
                    case (false, false): attrs[.font] = normalFont
                    case (true, false): attrs[.font] = boldFont
                    case (false, true): attrs[.font] = italicFont
                    case (true, true): attrs[.font] = boldItalicFont
                    }
                }
                if intent.contains(.strikethrough) {
                    attrs[.strikethroughStyle] = NSUnderlineStyle.single.rawValue
                }
                if let link = run.link {
                    hasLink = true
                    attrs[.link] = link
                    attrs[.foregroundColor] = linkColor
                    attrs[.underlineStyle] = NSUnderlineStyle.single.rawValue
                }
                output.append(NSAttributedString(string: text, attributes: attrs))
            }
            builtCells.append(output)
            builtLinks.append(hasLink)
        }

        for col in 0..<cols {
            let cell = col < model.header.count ? model.header[col] : AttributedString()
            buildCell(cell, col: col, isHeader: true)
        }
        for row in model.rows {
            for col in 0..<cols {
                let cell = col < row.count ? row[col] : AttributedString()
                buildCell(cell, col: col, isHeader: false)
            }
        }

        let measureOptions: NSStringDrawingOptions = [.usesLineFragmentOrigin, .usesFontLeading]
        let unbounded = CGSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        var colWidths = Array(repeating: minColumnWidth, count: cols)
        for row in 0..<rows {
            let base = row * cols
            for col in 0..<cols {
                let cell = builtCells[base + col]
                guard cell.length > 0 else { continue }
                let rect = cell.boundingRect(with: unbounded, options: measureOptions, context: nil)
                let clamped = min(max(ceil(rect.width), minColumnWidth), maxColumnWidth)
                if clamped > colWidths[col] {
                    colWidths[col] = clamped
                }
            }
        }

        var originsX: [CGFloat] = []
        originsX.reserveCapacity(cols)
        var x: CGFloat = 0
        for col in 0..<cols {
            originsX.append(x)
            x += colWidths[col] + 2 * Self.horizontalPadding
        }

        let minimumLineHeight = ceil(bodyFont.lineHeight)
        var heights = Array(repeating: CGFloat(0), count: rows)
        var originsY: [CGFloat] = []
        originsY.reserveCapacity(rows)
        var y: CGFloat = 0
        for row in 0..<rows {
            let base = row * cols
            var maxCellHeight = minimumLineHeight
            for col in 0..<cols {
                let cell = builtCells[base + col]
                guard cell.length > 0 else { continue }
                let rect = cell.boundingRect(
                    with: CGSize(width: colWidths[col], height: .greatestFiniteMagnitude),
                    options: measureOptions,
                    context: nil
                )
                let h = ceil(rect.height)
                if h > maxCellHeight {
                    maxCellHeight = h
                }
            }
            let rowHeight = maxCellHeight + 2 * Self.verticalPadding
            originsY.append(y)
            heights[row] = rowHeight
            y += rowHeight
            if row < rows - 1 {
                y += dividerHeight
            }
        }

        self.textColumnWidths = colWidths
        self.columnOriginsX = originsX
        self.rowHeights = heights
        self.rowOriginsY = originsY
        self.totalSize = CGSize(width: x, height: ceil(y))
        self.cells = builtCells
        self.cellHasLinks = builtLinks
    }

    private static func resolveFont(
        base: UIFont,
        size: CGFloat,
        weight: UIFont.Weight,
        bold: Bool,
        italic: Bool
    ) -> UIFont {
        var font = bold ? UIFont.systemFont(ofSize: size, weight: weight == .regular ? .bold : .heavy) : base
        if italic, let descriptor = font.fontDescriptor.withSymbolicTraits(font.fontDescriptor.symbolicTraits.union(.traitItalic)) {
            font = UIFont(descriptor: descriptor, size: size)
        }
        return font
    }
}

@MainActor
private final class MarkdownTableRenderCache {
    static let shared = MarkdownTableRenderCache()

    private let cache: NSCache<NSString, MarkdownTableLayoutSnapshot> = {
        let cache = NSCache<NSString, MarkdownTableLayoutSnapshot>()
        cache.countLimit = 120
        return cache
    }()

    func snapshot(
        for model: MarkdownTableModel,
        theme: HapiTheme,
        typography: HapiTypography,
        displayScale: CGFloat
    ) -> MarkdownTableLayoutSnapshot {
        let themeKey = MarkdownTableLayoutSnapshot.ThemeKey(theme)
        let key = cacheKey(model: model, theme: themeKey, typography: typography, displayScale: displayScale)
        if let hit = cache.object(forKey: key),
           hit.model == model,
           hit.themeKey == themeKey,
           hit.typography == typography,
           abs(hit.displayScale - displayScale) < 0.01 {
            return hit
        }
        let snapshot = MarkdownTableLayoutSnapshot(
            model: model,
            theme: theme,
            typography: typography,
            displayScale: displayScale
        )
        cache.setObject(snapshot, forKey: key)
        return snapshot
    }

    private func cacheKey(
        model: MarkdownTableModel,
        theme: MarkdownTableLayoutSnapshot.ThemeKey,
        typography: HapiTypography,
        displayScale: CGFloat
    ) -> NSString {
        var hasher = Hasher()
        hasher.combine(model.header.count)
        hasher.combine(model.rows.count)
        for cell in model.header { hasher.combine(cell) }
        for row in model.rows {
            hasher.combine(row.count)
            for cell in row { hasher.combine(cell) }
        }
        for alignment in model.columnAlignments {
            switch alignment {
            case .left: hasher.combine(1)
            case .center: hasher.combine(2)
            case .right: hasher.combine(3)
            case nil: hasher.combine(0)
            }
        }
        hasher.combine(theme.isDark)
        hasher.combine(typography.bodyScale)
        hasher.combine(typography.codeScale)
        hasher.combine(typography.boldText)
        hasher.combine(Int((displayScale * 10).rounded()))
        return "\(hasher.finalize())|\(model.rows.count)x\(model.header.count)" as NSString
    }
}

private final class MarkdownTableCanvasView: UIView {
    var snapshot: MarkdownTableLayoutSnapshot? {
        didSet {
            guard snapshot !== oldValue else { return }
            setNeedsDisplay()
            invalidateAccessibility()
        }
    }
    var onOpenURL: (URL) -> Void = { _ in }

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .clear
        isOpaque = false
        contentMode = .redraw
        let tap = UITapGestureRecognizer(target: self, action: #selector(handleTap(_:)))
        tap.cancelsTouchesInView = false
        addGestureRecognizer(tap)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func draw(_ rect: CGRect) {
        guard let snapshot, snapshot.columns > 0, snapshot.rowCount > 0,
              let ctx = UIGraphicsGetCurrentContext() else { return }

        let totalWidth = max(bounds.width, snapshot.totalSize.width)
        let hPad = MarkdownTableLayoutSnapshot.horizontalPadding
        let vPad = MarkdownTableLayoutSnapshot.verticalPadding
        let drawOptions: NSStringDrawingOptions = [.usesLineFragmentOrigin, .usesFontLeading]

        for row in 0..<snapshot.rowCount {
            let y = snapshot.rowOriginsY[row]
            let rowHeight = snapshot.rowHeights[row]
            let rowRect = CGRect(x: 0, y: y, width: totalWidth, height: rowHeight)
            if rowRect.maxY + snapshot.dividerHeight < rect.minY { continue }
            if rowRect.minY > rect.maxY { break }

            if row == 0 {
                ctx.setFillColor(snapshot.headerBackground.cgColor)
                ctx.fill(rowRect)
            } else if !(row - 1).isMultiple(of: 2) {
                ctx.setFillColor(snapshot.stripeBackground.cgColor)
                ctx.fill(rowRect)
            }

            let base = row * snapshot.columns
            for col in 0..<snapshot.columns {
                let colX = snapshot.columnOriginsX[col]
                let textWidth = snapshot.textColumnWidths[col]
                let cellRect = CGRect(
                    x: colX + hPad,
                    y: y + vPad,
                    width: textWidth,
                    height: rowHeight - 2 * vPad
                )
                if cellRect.maxX < rect.minX || cellRect.minX > rect.maxX { continue }
                let cell = snapshot.cells[base + col]
                if cell.length > 0 {
                    cell.draw(with: cellRect, options: drawOptions, context: nil)
                }
            }

            if row < snapshot.rowCount - 1 {
                ctx.setFillColor(snapshot.dividerColor.cgColor)
                ctx.fill(CGRect(x: 0, y: y + rowHeight, width: totalWidth, height: snapshot.dividerHeight))
            }
        }
    }

    @objc private func handleTap(_ recognizer: UITapGestureRecognizer) {
        guard recognizer.state == .ended, let snapshot, snapshot.columns > 0, snapshot.rowCount > 0 else { return }
        let point = recognizer.location(in: self)

        guard let row = (0..<snapshot.rowCount).first(where: { r in
            let y = snapshot.rowOriginsY[r]
            return point.y >= y && point.y <= y + snapshot.rowHeights[r]
        }) else { return }

        let hPad = MarkdownTableLayoutSnapshot.horizontalPadding
        let vPad = MarkdownTableLayoutSnapshot.verticalPadding
        guard let col = (0..<snapshot.columns).first(where: { c in
            let x = snapshot.columnOriginsX[c]
            let w = snapshot.textColumnWidths[c] + 2 * hPad
            return point.x >= x && point.x <= x + w
        }) else { return }

        let cellIndex = row * snapshot.columns + col
        guard snapshot.cellHasLinks[cellIndex] else { return }
        let attributed = snapshot.cells[cellIndex]
        let cellRect = CGRect(
            x: snapshot.columnOriginsX[col] + hPad,
            y: snapshot.rowOriginsY[row] + vPad,
            width: snapshot.textColumnWidths[col],
            height: snapshot.rowHeights[row] - 2 * vPad
        )
        let localPoint = CGPoint(x: point.x - cellRect.minX, y: point.y - cellRect.minY)
        guard localPoint.x >= 0, localPoint.y >= 0 else { return }

        let storage = NSTextStorage(attributedString: attributed)
        let layoutManager = NSLayoutManager()
        let container = NSTextContainer(size: CGSize(width: cellRect.width, height: .greatestFiniteMagnitude))
        container.lineFragmentPadding = 0
        layoutManager.addTextContainer(container)
        storage.addLayoutManager(layoutManager)

        let glyphIndex = layoutManager.glyphIndex(
            for: localPoint,
            in: container,
            fractionOfDistanceThroughGlyph: nil
        )
        let glyphRect = layoutManager.boundingRect(
            forGlyphRange: NSRange(location: glyphIndex, length: 1),
            in: container
        )
        guard glyphRect.insetBy(dx: -4, dy: -4).contains(localPoint) else { return }
        let charIndex = layoutManager.characterIndexForGlyph(at: glyphIndex)
        guard charIndex < storage.length else { return }
        if let url = storage.attribute(.link, at: charIndex, effectiveRange: nil) as? URL {
            onOpenURL(url)
        }
    }

    private var cachedAccessibilityElements: [UIAccessibilityElement]?
    private var cachedAccessibilityWidth: CGFloat = 0

    override var bounds: CGRect {
        didSet {
            if abs(bounds.width - cachedAccessibilityWidth) > 0.5 {
                invalidateAccessibility()
            }
        }
    }

    private func invalidateAccessibility() {
        cachedAccessibilityElements = nil
    }

    override var accessibilityElements: [Any]? {
        get {
            guard let snapshot, snapshot.columns > 0, snapshot.rowCount > 0 else { return nil }
            let totalWidth = max(bounds.width, snapshot.totalSize.width)
            if let cached = cachedAccessibilityElements,
               abs(cachedAccessibilityWidth - totalWidth) <= 0.5 {
                return cached
            }
            let hPad = MarkdownTableLayoutSnapshot.horizontalPadding
            var elements: [UIAccessibilityElement] = []
            elements.reserveCapacity(snapshot.rowCount)
            for row in 0..<snapshot.rowCount {
                let base = row * snapshot.columns
                let parts = (0..<snapshot.columns).compactMap { col -> String? in
                    let text = snapshot.cells[base + col].string.trimmingCharacters(in: .whitespacesAndNewlines)
                    return text.isEmpty ? nil : text
                }
                guard !parts.isEmpty else { continue }
                let element = UIAccessibilityElement(accessibilityContainer: self)
                element.accessibilityLabel = parts.joined(separator: ", ")
                if row == 0 {
                    element.accessibilityTraits = .header
                }
                let frame = CGRect(
                    x: hPad,
                    y: snapshot.rowOriginsY[row],
                    width: max(1, totalWidth - 2 * hPad),
                    height: snapshot.rowHeights[row]
                )
                element.accessibilityFrameInContainerSpace = frame
                elements.append(element)
            }
            cachedAccessibilityElements = elements
            cachedAccessibilityWidth = totalWidth
            return elements
        }
        set {}
    }
}

private final class MarkdownTableScrollView: UIScrollView {
    let canvas = MarkdownTableCanvasView()

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .clear
        showsHorizontalScrollIndicator = false
        showsVerticalScrollIndicator = false
        alwaysBounceVertical = false
        contentInsetAdjustmentBehavior = .never
        addSubview(canvas)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    func apply(snapshot: MarkdownTableLayoutSnapshot, onOpenURL: @escaping (URL) -> Void) {
        canvas.onOpenURL = onOpenURL
        guard canvas.snapshot !== snapshot else { return }
        let modelChanged = canvas.snapshot?.model != snapshot.model
        canvas.snapshot = snapshot
        let size = snapshot.totalSize
        canvas.frame = CGRect(origin: .zero, size: CGSize(width: max(bounds.width, size.width), height: size.height))
        contentSize = size
        if modelChanged || contentOffset.x > max(0, size.width - bounds.width) {
            contentOffset = .zero
        }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard let size = canvas.snapshot?.totalSize else { return }
        let width = max(bounds.width, size.width)
        if abs(canvas.frame.width - width) > 0.5 || abs(canvas.frame.height - size.height) > 0.5 {
            canvas.frame = CGRect(origin: .zero, size: CGSize(width: width, height: size.height))
        }
    }
}

/// High-performance UIKit-backed GFM table view used inside scrolling chat
/// transcripts, replacing SwiftUI's multi-pass `Grid` of dozens of child views
/// with a single cached CoreText/TextKit drawing canvas inside a `UIScrollView`.
struct NativeMarkdownTableView: UIViewRepresentable {
    let model: MarkdownTableModel
    let theme: HapiTheme
    let typography: HapiTypography
    let displayScale: CGFloat
    @Environment(\.hapiOpenURL) private var hapiOpenURL

    final class Coordinator {
        var snapshot: MarkdownTableLayoutSnapshot?
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> UIScrollView {
        MarkdownTableScrollView()
    }

    private func resolvedSnapshot(context: Context) -> MarkdownTableLayoutSnapshot {
        let themeKey = MarkdownTableLayoutSnapshot.ThemeKey(theme)
        if let existing = context.coordinator.snapshot,
           existing.themeKey == themeKey,
           existing.typography == typography,
           abs(existing.displayScale - displayScale) < 0.01,
           existing.model == model {
            return existing
        }
        let snapshot = MarkdownTableRenderCache.shared.snapshot(
            for: model,
            theme: theme,
            typography: typography,
            displayScale: displayScale
        )
        context.coordinator.snapshot = snapshot
        return snapshot
    }

    func updateUIView(_ uiView: UIScrollView, context: Context) {
        guard let scrollView = uiView as? MarkdownTableScrollView else { return }
        let snapshot = resolvedSnapshot(context: context)
        let open = hapiOpenURL
        scrollView.apply(snapshot: snapshot, onOpenURL: { open($0) })
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: UIScrollView, context: Context) -> CGSize? {
        let snapshot = resolvedSnapshot(context: context)
        let contentSize = snapshot.totalSize
        let width: CGFloat
        if let proposed = proposal.width, proposed.isFinite {
            width = min(proposed, contentSize.width)
        } else {
            width = contentSize.width
        }
        return CGSize(width: max(0, width), height: contentSize.height)
    }
}
#endif
