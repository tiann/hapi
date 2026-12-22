#if canImport(UIKit)
import CoreGraphics
import CoreText
import SwiftUI
import UIKit

/// Native 60/120fps CoreText terminal view (`UIView` + `UIKeyInput` + `UIEditMenuInteraction`).
///
/// Renders directly from `TerminalEmulator` using whole-pixel monospaced `CTFont`
/// grid geometry, per-row `CTLine` shaping with `kCTWritingDirectionOverride`
/// (prevents Bidi column corruption), contiguous background run coalescing,
/// vector `CGPath` box-drawing/block glyphs, dirty-row invalidation, smooth
/// scrollback panning, long-press text selection, hardware keyboard support,
/// and lazy VoiceOver row accessibility elements.
public final class CoreTextTerminalCanvasView: UIView, UIKeyInput, @MainActor UIEditMenuInteractionDelegate {
    private static let ltrBidiOverride: [NSNumber] = [
        NSNumber(value: NSWritingDirection.leftToRight.rawValue | NSWritingDirectionFormatType.override.rawValue)
    ]
    // MARK: - State & Callbacks

    public var emulator: TerminalEmulator {
        didSet {
            scrollOffsetFromBottom = 0
            selection = nil
            invalidateAccessibility()
            setNeedsDisplay()
        }
    }

    public var palette: TerminalPalette = .forTheme(.dark) {
        didSet {
            guard palette != oldValue else { return }
            emulator.palette = palette
            backgroundColor = UIColor(cgColor: palette.background.cgColor)
            setNeedsDisplay()
        }
    }

    public var fontSize: CGFloat = 13 {
        didSet {
            let clamped = max(9, min(24, fontSize))
            if clamped != fontSize {
                fontSize = clamped
                return
            }
            guard fontSize != oldValue else { return }
            rebuildFontMetrics()
            reportGridSizeIfNeeded()
            setNeedsDisplay()
        }
    }

    /// Number of lines scrolled UP into scrollback (`0` = pinned to live bottom).
    public private(set) var scrollOffsetFromBottom: Int = 0 {
        didSet {
            if scrollOffsetFromBottom != oldValue {
                onScrollOffsetChange?(scrollOffsetFromBottom)
                invalidateAccessibility()
                setNeedsDisplay()
            }
        }
    }

    public var onInput: ((String) -> Void)?
    public var onPaste: ((String) -> Void)?
    public var onGridSizeChange: ((Int, Int) -> Void)?
    public var onScrollOffsetChange: ((Int) -> Void)?
    public var onSendExcerpt: ((String) -> Void)?
    public var onFontSizeChange: ((CGFloat) -> Void)?
    public var onFocusChange: ((Bool) -> Void)?

    // MARK: - Internals

    private static let horizontalInset: CGFloat = 6
    private static let verticalInset: CGFloat = 4

    private var metrics: TerminalGridMetrics
    private var regularFont: CTFont
    private var boldFont: CTFont
    private var italicFont: CTFont
    private var boldItalicFont: CTFont

    private var lastReportedGrid: (cols: Int, rows: Int) = (0, 0)
    private var lastRenderedGeneration: UInt64 = 0

    private var selection: TerminalSelection? {
        didSet {
            if selection != oldValue { setNeedsDisplay() }
        }
    }

    private var panAccumulatedY: CGFloat = 0
    private var pinchBaseFontSize: CGFloat = 13
    private var editMenuInteraction: UIEditMenuInteraction?
    private var cachedAccessibilityElements: [Any]?

    private var cursorBlinkOn: Bool = true
    private var cursorBlinkTask: Task<Void, Never>?

    // MARK: - Init

    public init(emulator: TerminalEmulator, palette: TerminalPalette = .forTheme(.dark), fontSize: CGFloat = 13) {
        self.emulator = emulator
        self.palette = palette
        self.fontSize = max(9, min(24, fontSize))
        let initialScale: CGFloat = 2.0
        self.metrics = TerminalGridMetrics(fontSize: self.fontSize, scale: initialScale)
        self.regularFont = TerminalGridMetrics.makeFont(size: self.fontSize, bold: false, italic: false)
        self.boldFont = TerminalGridMetrics.makeFont(size: self.fontSize, bold: true, italic: false)
        self.italicFont = TerminalGridMetrics.makeFont(size: self.fontSize, bold: false, italic: true)
        self.boldItalicFont = TerminalGridMetrics.makeFont(size: self.fontSize, bold: true, italic: true)
        super.init(frame: .zero)

        isOpaque = true
        contentMode = .redraw
        backgroundColor = UIColor(cgColor: palette.background.cgColor)
        isMultipleTouchEnabled = true

        let tap = UITapGestureRecognizer(target: self, action: #selector(handleTap(_:)))
        addGestureRecognizer(tap)

        let pan = UIPanGestureRecognizer(target: self, action: #selector(handlePan(_:)))
        pan.maximumNumberOfTouches = 1
        addGestureRecognizer(pan)

        let longPress = UILongPressGestureRecognizer(target: self, action: #selector(handleLongPress(_:)))
        longPress.minimumPressDuration = 0.32
        addGestureRecognizer(longPress)

        let pinch = UIPinchGestureRecognizer(target: self, action: #selector(handlePinch(_:)))
        addGestureRecognizer(pinch)

        let editMenu = UIEditMenuInteraction(delegate: self)
        addInteraction(editMenu)
        self.editMenuInteraction = editMenu
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    public override func didMoveToWindow() {
        super.didMoveToWindow()
        if window != nil {
            rebuildFontMetrics()
            reportGridSizeIfNeeded()
            updateCursorBlinkTimer()
        } else {
            cursorBlinkTask?.cancel()
            cursorBlinkTask = nil
        }
    }

    public override func layoutSubviews() {
        super.layoutSubviews()
        reportGridSizeIfNeeded()
    }

    // MARK: - Public Updates

    /// Refreshes only the dirty rows from `emulator` (or full view on scroll/alt-screen change).
    public func syncWithEmulator() {
        let maxOffset = emulator.availableScrollbackCount
        if scrollOffsetFromBottom > maxOffset {
            scrollOffsetFromBottom = maxOffset
        }
        guard emulator.generation != lastRenderedGeneration else { return }
        lastRenderedGeneration = emulator.generation
        invalidateAccessibility()

        let (full, rows) = emulator.consumeDirty()
        if full || scrollOffsetFromBottom > 0 || rows.isEmpty {
            setNeedsDisplay()
            return
        }
        // Expand dirty rect by 1 row above/below so ascender/descender ink bleed stays crisp.
        var minRow = Int.max
        var maxRow = Int.min
        for r in rows {
            if r < minRow { minRow = r }
            if r > maxRow { maxRow = r }
        }
        let clampedMin = max(0, minRow - 1)
        let clampedMax = min(emulator.rows - 1, maxRow + 1)
        let dirtyY = Self.verticalInset + CGFloat(clampedMin) * metrics.cellHeight
        let dirtyH = CGFloat(clampedMax - clampedMin + 1) * metrics.cellHeight
        setNeedsDisplay(CGRect(x: 0, y: max(0, dirtyY), width: bounds.width, height: dirtyH))
    }

    public func jumpToBottom() {
        scrollOffsetFromBottom = 0
    }

    public func clearSelection() {
        selection = nil
        editMenuInteraction?.dismissMenu()
    }

    // MARK: - Font & Grid Sizing

    private func rebuildFontMetrics() {
        let scale = window?.screen.scale ?? traitCollection.displayScale
        metrics = TerminalGridMetrics(fontSize: fontSize, scale: max(1, scale))
        regularFont = TerminalGridMetrics.makeFont(size: fontSize, bold: false, italic: false)
        boldFont = TerminalGridMetrics.makeFont(size: fontSize, bold: true, italic: false)
        italicFont = TerminalGridMetrics.makeFont(size: fontSize, bold: false, italic: true)
        boldItalicFont = TerminalGridMetrics.makeFont(size: fontSize, bold: true, italic: true)
    }

    private func reportGridSizeIfNeeded() {
        guard bounds.width > 40, bounds.height > 40 else { return }
        let (cols, rows) = metrics.gridSize(
            for: bounds.size,
            horizontalInset: Self.horizontalInset,
            verticalInset: Self.verticalInset
        )
        guard cols != lastReportedGrid.cols || rows != lastReportedGrid.rows else { return }
        lastReportedGrid = (cols, rows)
        onGridSizeChange?(cols, rows)
    }

    // MARK: - CoreText Rendering

    public override func draw(_ rect: CGRect) {
        guard let ctx = UIGraphicsGetCurrentContext() else { return }

        ctx.setFillColor(palette.background.cgColor)
        ctx.fill(rect)

        let rowHeight = metrics.cellHeight
        let colWidth = metrics.cellWidth
        let originX = Self.horizontalInset
        let originY = Self.verticalInset
        let visibleRows = emulator.rows
        let sbCount = emulator.availableScrollbackCount
        let topAbsoluteLine = max(0, sbCount - scrollOffsetFromBottom)

        let firstRow = max(0, Int(floor((rect.minY - originY) / rowHeight)) - 1)
        let lastRow = min(visibleRows - 1, Int(ceil((rect.maxY - originY) / rowHeight)))
        guard firstRow <= lastRow else { return }

        let focused = isFirstResponder
        let showCursor = scrollOffsetFromBottom == 0 && emulator.cursorVisible && (!focused || cursorBlinkOn)

        for viewRow in firstRow...lastRow {
            let absLine = topAbsoluteLine + viewRow
            guard let row = emulator.row(atAbsoluteLine: absLine) else { continue }
            let rowY = originY + CGFloat(viewRow) * rowHeight
            drawRow(
                row,
                viewRow: viewRow,
                absLine: absLine,
                originX: originX,
                rowY: rowY,
                colWidth: colWidth,
                rowHeight: rowHeight,
                showCursor: showCursor && viewRow == emulator.cursorRow,
                focused: focused,
                in: ctx
            )
        }
    }

    private func drawRow(
        _ row: TerminalRow,
        viewRow: Int,
        absLine: Int,
        originX: CGFloat,
        rowY: CGFloat,
        colWidth: CGFloat,
        rowHeight: CGFloat,
        showCursor: Bool,
        focused: Bool,
        in ctx: CGContext
    ) {
        let cells = row.cells
        let colCount = cells.count
        let defaultBgRGB = palette.background
        let cursorCol = showCursor ? emulator.cursorCol : -1

        // Pass 1: Coalesced contiguous non-default background runs.
        var runStart = -1
        var runColor: TerminalRGB?
        for c in 0...colCount {
            let cellBg: TerminalRGB?
            if c < colCount {
                let cell = cells[c]
                let inverted = cell.style.contains(.inverse)
                let bg = inverted ? palette.resolve(cell.fg) : palette.resolve(cell.bg)
                cellBg = (bg != defaultBgRGB) ? bg : nil
            } else {
                cellBg = nil
            }
            if cellBg != runColor {
                if let color = runColor, runStart >= 0 {
                    ctx.setFillColor(color.cgColor)
                    ctx.fill(CGRect(
                        x: originX + CGFloat(runStart) * colWidth,
                        y: rowY,
                        width: CGFloat(c - runStart) * colWidth,
                        height: rowHeight
                    ))
                }
                runColor = cellBg
                runStart = cellBg != nil ? c : -1
            }
        }

        // Pass 2: Selection highlight.
        if let sel = selection {
            var selStart = -1
            for c in 0...colCount {
                let inside = c < colCount && sel.contains(line: absLine, col: c)
                if inside && selStart < 0 {
                    selStart = c
                } else if !inside && selStart >= 0 {
                    ctx.setFillColor(palette.selection.cgColor.copy(alpha: palette.selectionAlpha) ?? palette.selection.cgColor)
                    ctx.fill(CGRect(
                        x: originX + CGFloat(selStart) * colWidth,
                        y: rowY,
                        width: CGFloat(c - selStart) * colWidth,
                        height: rowHeight
                    ))
                    selStart = -1
                }
            }
        }

        // Pass 3: Cursor backdrop (block / underline / bar).
        if showCursor && cursorCol >= 0 && cursorCol < colCount {
            let cursorWidth = CGFloat(max(1, Int(cells[cursorCol].width))) * colWidth
            let cursorRect = CGRect(
                x: originX + CGFloat(cursorCol) * colWidth,
                y: rowY,
                width: cursorWidth,
                height: rowHeight
            )
            ctx.saveGState()
            if focused {
                ctx.setFillColor(palette.cursor.cgColor)
                switch emulator.cursorStyle {
                case .block:
                    ctx.fill(cursorRect)
                case .underline:
                    let h = max(2, metrics.underlineThickness * 1.6)
                    ctx.fill(CGRect(x: cursorRect.minX, y: cursorRect.maxY - h, width: cursorRect.width, height: h))
                case .bar:
                    let w = max(2, metrics.underlineThickness * 1.5)
                    ctx.fill(CGRect(x: cursorRect.minX, y: cursorRect.minY, width: w, height: cursorRect.height))
                }
            } else {
                // Hollow outline when unfocused (clear visual cue that keyboard is dismissed).
                ctx.setStrokeColor(palette.cursor.cgColor)
                ctx.setLineWidth(max(1, metrics.underlineThickness))
                ctx.stroke(cursorRect.insetBy(dx: 0.5, dy: 0.5))
            }
            ctx.restoreGState()
        }

        // Pass 4: Vector box-drawing/blocks + per-run CoreText glyphs with Bidi override.
        var c = 0
        while c < colCount {
            let cell = cells[c]
            if cell.width == 0 || cell.grapheme.isEmpty || cell.style.contains(.hidden) {
                c += 1
                continue
            }

            let isBlockCursorHere = showCursor && focused && emulator.cursorStyle == .block && c == cursorCol
            let fgRGB = resolvedForeground(for: cell, blockCursor: isBlockCursorHere)
            let fgColor = fgRGB.cgColor

            // Crisp vector CGPath for Box Drawing & Block Elements.
            if cell.width == 1 && TerminalVectorGlyphs.canDraw(cell.grapheme) {
                let cellRect = CGRect(
                    x: originX + CGFloat(c) * colWidth,
                    y: rowY,
                    width: colWidth,
                    height: rowHeight
                )
                TerminalVectorGlyphs.draw(
                    cell.grapheme,
                    in: cellRect,
                    color: fgColor,
                    scale: metrics.scale,
                    context: ctx
                )
                drawDecorations(for: cell.style, x: cellRect.minX, width: colWidth, rowY: rowY, color: fgColor, in: ctx)
                c += 1
                continue
            }

            // Wide glyph (CJK / Emoji) or multi-scalar grapheme: draw in its exact column slot.
            if cell.width == 2 || cell.grapheme.unicodeScalars.count > 1 || !isFastASCII(cell.grapheme) {
                let spanCols = max(1, Int(cell.width))
                let x = originX + CGFloat(c) * colWidth
                let slotWidth = CGFloat(spanCols) * colWidth
                drawSingleGlyph(
                    cell.grapheme,
                    atX: x,
                    rowY: rowY,
                    slotWidth: slotWidth,
                    rowHeight: rowHeight,
                    font: fontForStyle(cell.style),
                    color: fgColor,
                    in: ctx
                )
                drawDecorations(for: cell.style, x: x, width: slotWidth, rowY: rowY, color: fgColor, in: ctx)
                c += spanCols
                continue
            }

            // Fast coalesced ASCII run with identical (fg, style, non-cursor) attributes.
            let runStartCol = c
            var text = ""
            text.reserveCapacity(16)
            while c < colCount {
                let next = cells[c]
                if next.width != 1 || next.style.contains(.hidden) { break }
                let nextCursorBlock = showCursor && focused && emulator.cursorStyle == .block && c == cursorCol
                if nextCursorBlock != isBlockCursorHere { break }
                if next.grapheme.isEmpty {
                    // Break on spaces if underline/strikethrough differs, else bridge short gaps cleanly.
                    if next.style != cell.style || resolvedForeground(for: next, blockCursor: nextCursorBlock) != fgRGB {
                        break
                    }
                    text.append(" ")
                    c += 1
                    continue
                }
                if !isFastASCII(next.grapheme) || TerminalVectorGlyphs.canDraw(next.grapheme) { break }
                if next.style != cell.style || resolvedForeground(for: next, blockCursor: nextCursorBlock) != fgRGB {
                    break
                }
                text.append(next.grapheme)
                c += 1
            }

            let runX = originX + CGFloat(runStartCol) * colWidth
            let runWidth = CGFloat(c - runStartCol) * colWidth
            drawASCIIRun(
                text,
                atX: runX,
                rowY: rowY,
                colWidth: colWidth,
                font: fontForStyle(cell.style),
                color: fgColor,
                in: ctx
            )
            drawDecorations(for: cell.style, x: runX, width: runWidth, rowY: rowY, color: fgColor, in: ctx)
        }
    }

    private func resolvedForeground(for cell: TerminalCell, blockCursor: Bool) -> TerminalRGB {
        if blockCursor { return palette.cursorText }
        let inverted = cell.style.contains(.inverse)
        let color = inverted ? cell.bg : cell.fg
        let dim = cell.style.contains(.dim) && !inverted
        return palette.resolve(color, dim: dim)
    }

    private func fontForStyle(_ style: TerminalCellStyle) -> CTFont {
        let bold = style.contains(.bold)
        let italic = style.contains(.italic)
        switch (bold, italic) {
        case (false, false): return regularFont
        case (true, false):  return boldFont
        case (false, true):  return italicFont
        case (true, true):   return boldItalicFont
        }
    }

    private func isFastASCII(_ grapheme: String) -> Bool {
        guard grapheme.utf8.count == 1, let byte = grapheme.utf8.first else { return false }
        return byte >= 0x20 && byte <= 0x7E
    }

    private func drawASCIIRun(
        _ text: String,
        atX x: CGFloat,
        rowY: CGFloat,
        colWidth: CGFloat,
        font: CTFont,
        color: CGColor,
        in ctx: CGContext
    ) {
        // Explicit LTR Bidi override prevents mixed RTL/LTR strings from reordering columns.
        let attrs: [CFString: Any] = [
            kCTFontAttributeName: font,
            kCTForegroundColorAttributeName: color,
            kCTWritingDirectionAttributeName: Self.ltrBidiOverride,
        ]
        guard let attrStr = CFAttributedStringCreate(kCFAllocatorDefault, text as CFString, attrs as CFDictionary) else {
            return
        }
        let line = CTLineCreateWithAttributedString(attrStr)

        ctx.saveGState()
        // CoreText draws in flipped (bottom-up) text space relative to UIKit's top-down coordinates.
        ctx.textMatrix = CGAffineTransform(scaleX: 1.0, y: -1.0)
        ctx.textPosition = CGPoint(x: x, y: rowY + metrics.baselineOffset)
        CTLineDraw(line, ctx)
        ctx.restoreGState()
    }

    private func drawSingleGlyph(
        _ text: String,
        atX x: CGFloat,
        rowY: CGFloat,
        slotWidth: CGFloat,
        rowHeight: CGFloat,
        font: CTFont,
        color: CGColor,
        in ctx: CGContext
    ) {
        let attrs: [CFString: Any] = [
            kCTFontAttributeName: font,
            kCTForegroundColorAttributeName: color,
            kCTWritingDirectionAttributeName: Self.ltrBidiOverride,
        ]
        guard let attrStr = CFAttributedStringCreate(kCFAllocatorDefault, text as CFString, attrs as CFDictionary) else {
            return
        }
        let line = CTLineCreateWithAttributedString(attrStr)

        ctx.saveGState()
        // Clip horizontally to the cell slot (+1pt overhang tolerance) so wide fallback
        // glyphs never bleed across neighboring columns.
        ctx.clip(to: CGRect(x: x - 0.5, y: rowY - 2, width: slotWidth + 1.0, height: rowHeight + 4))
        ctx.textMatrix = CGAffineTransform(scaleX: 1.0, y: -1.0)
        ctx.textPosition = CGPoint(x: x, y: rowY + metrics.baselineOffset)
        CTLineDraw(line, ctx)
        ctx.restoreGState()
    }

    private func drawDecorations(
        for style: TerminalCellStyle,
        x: CGFloat,
        width: CGFloat,
        rowY: CGFloat,
        color: CGColor,
        in ctx: CGContext
    ) {
        if style.contains(.underline) {
            ctx.setFillColor(color)
            ctx.fill(CGRect(
                x: x,
                y: rowY + metrics.baselineOffset + metrics.underlineOffset,
                width: width,
                height: metrics.underlineThickness
            ))
        }
        if style.contains(.strikethrough) {
            ctx.setFillColor(color)
            ctx.fill(CGRect(
                x: x,
                y: rowY + metrics.cellHeight * 0.5,
                width: width,
                height: metrics.underlineThickness
            ))
        }
    }

    // MARK: - Gestures (Focus, Scrollback Pan, Long-Press Selection, Pinch Zoom)

    private func gridPosition(for point: CGPoint) -> TerminalGridPosition {
        let col = max(0, min(emulator.cols - 1, Int(floor((point.x - Self.horizontalInset) / max(1, metrics.cellWidth)))))
        let viewRow = max(0, min(emulator.rows - 1, Int(floor((point.y - Self.verticalInset) / max(1, metrics.cellHeight)))))
        let sbCount = emulator.availableScrollbackCount
        let absLine = max(0, min(emulator.totalLineCount - 1, sbCount - scrollOffsetFromBottom + viewRow))
        return TerminalGridPosition(line: absLine, col: col)
    }

    @objc private func handleTap(_ gesture: UITapGestureRecognizer) {
        if selection != nil {
            clearSelection()
            return
        }
        _ = becomeFirstResponder()
    }

    @objc private func handlePan(_ gesture: UIPanGestureRecognizer) {
        let translation = gesture.translation(in: self)
        switch gesture.state {
        case .began:
            panAccumulatedY = 0
        case .changed:
            let deltaY = translation.y - panAccumulatedY
            let rowStep = max(1, metrics.cellHeight)
            let rowsDelta = Int(deltaY / rowStep)
            if rowsDelta != 0 {
                panAccumulatedY += CGFloat(rowsDelta) * rowStep
                let maxScroll = emulator.availableScrollbackCount
                if maxScroll > 0 {
                    // Dragging finger DOWN scrolls back into older history (increases offset from bottom).
                    scrollOffsetFromBottom = max(0, min(maxScroll, scrollOffsetFromBottom + rowsDelta))
                } else if emulator.isUsingAlternateScreen {
                    // In alt-screen (less / vim / Bubbletea / tmux), vertical drag emits Up/Down arrows.
                    let key = rowsDelta > 0
                        ? (emulator.applicationCursorKeys ? "\u{1b}OA" : "\u{1b}[A")
                        : (emulator.applicationCursorKeys ? "\u{1b}OB" : "\u{1b}[B")
                    let steps = min(abs(rowsDelta), 5)
                    onInput?(String(repeating: key, count: steps))
                }
            }
        default:
            panAccumulatedY = 0
        }
    }

    @objc private func handleLongPress(_ gesture: UILongPressGestureRecognizer) {
        let pt = gesture.location(in: self)
        let pos = gridPosition(for: pt)
        switch gesture.state {
        case .began:
            editMenuInteraction?.dismissMenu()
            let wordSelection = wordSelectionAround(pos) ?? TerminalSelection(anchor: pos, focus: pos)
            selection = wordSelection
            #if !targetEnvironment(macCatalyst)
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            #endif
        case .changed:
            if var current = selection {
                current.focus = pos
                selection = current
            }
        case .ended:
            guard let sel = selection, !emulator.extractText(for: sel).isEmpty else {
                selection = nil
                return
            }
            let config = UIEditMenuConfiguration(identifier: nil, sourcePoint: pt)
            editMenuInteraction?.presentEditMenu(with: config)
        case .cancelled, .failed:
            selection = nil
        default:
            break
        }
    }

    @objc private func handlePinch(_ gesture: UIPinchGestureRecognizer) {
        switch gesture.state {
        case .began:
            pinchBaseFontSize = fontSize
        case .changed:
            let next = (pinchBaseFontSize * gesture.scale).rounded()
            let clamped = max(10, min(22, next))
            if clamped != fontSize {
                fontSize = clamped
                onFontSizeChange?(clamped)
            }
        default:
            break
        }
    }

    private func wordSelectionAround(_ pos: TerminalGridPosition) -> TerminalSelection? {
        guard let row = emulator.row(atAbsoluteLine: pos.line) else { return nil }
        guard pos.col < row.cells.count else { return nil }
        func isWordChar(_ cell: TerminalCell) -> Bool {
            if cell.width == 0 { return true }
            guard !cell.grapheme.isEmpty else { return false }
            return cell.grapheme != " " && cell.grapheme != "\t"
        }
        guard isWordChar(row.cells[pos.col]) else { return nil }
        var left = pos.col
        while left > 0 && isWordChar(row.cells[left - 1]) { left -= 1 }
        var right = pos.col
        while right + 1 < row.cells.count && isWordChar(row.cells[right + 1]) { right += 1 }
        return TerminalSelection(
            anchor: TerminalGridPosition(line: pos.line, col: left),
            focus: TerminalGridPosition(line: pos.line, col: right)
        )
    }

    // MARK: - Edit Menu (Copy & Send to Chat)

    public func editMenuInteraction(
        _ interaction: UIEditMenuInteraction,
        menuFor configuration: UIEditMenuConfiguration,
        suggestedActions: [UIMenuElement]
    ) -> UIMenu? {
        guard let sel = selection else { return nil }
        let selectedText = emulator.extractText(for: sel)
        guard !selectedText.isEmpty else { return nil }

        var actions: [UIMenuElement] = [
            UIAction(title: String(localized: "Copy"), image: UIImage(systemName: "doc.on.doc")) { [weak self] _ in
                UIPasteboard.general.string = selectedText
                self?.clearSelection()
            }
        ]
        if let onSendExcerpt {
            actions.append(
                UIAction(title: String(localized: "Send to Chat"), image: UIImage(systemName: "text.bubble")) { [weak self] _ in
                    onSendExcerpt(selectedText)
                    self?.clearSelection()
                }
            )
        }
        return UIMenu(children: actions)
    }

    public func editMenuInteraction(
        _ interaction: UIEditMenuInteraction,
        willDismissMenuFor configuration: UIEditMenuConfiguration,
        animator: any UIEditMenuInteractionAnimating
    ) {
        // Keep selection briefly only if user is still dragging; otherwise clear cleanly.
    }

    // MARK: - First Responder & Cursor Blink

    public override var canBecomeFirstResponder: Bool { true }

    @discardableResult
    public override func becomeFirstResponder() -> Bool {
        let ok = super.becomeFirstResponder()
        if ok {
            cursorBlinkOn = true
            updateCursorBlinkTimer()
            onFocusChange?(true)
            setNeedsDisplay()
        }
        return ok
    }

    @discardableResult
    public override func resignFirstResponder() -> Bool {
        let ok = super.resignFirstResponder()
        if ok {
            cursorBlinkTask?.cancel()
            cursorBlinkTask = nil
            onFocusChange?(false)
            setNeedsDisplay()
        }
        return ok
    }

    private func updateCursorBlinkTimer() {
        cursorBlinkTask?.cancel()
        cursorBlinkTask = nil
        guard isFirstResponder, window != nil else { return }
        cursorBlinkTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(600))
                guard !Task.isCancelled, let self else { return }
                guard self.isFirstResponder, self.scrollOffsetFromBottom == 0, self.emulator.cursorVisible else {
                    continue
                }
                self.cursorBlinkOn.toggle()
                let y = Self.verticalInset + CGFloat(self.emulator.cursorRow) * self.metrics.cellHeight
                self.setNeedsDisplay(CGRect(x: 0, y: y, width: self.bounds.width, height: self.metrics.cellHeight))
            }
        }
    }

    // MARK: - UIKeyInput & UITextInputTraits

    public var hasText: Bool { true }

    public var autocorrectionType: UITextAutocorrectionType {
        get { .no }
        set {}
    }

    public var autocapitalizationType: UITextAutocapitalizationType {
        get { .none }
        set {}
    }

    public var spellCheckingType: UITextSpellCheckingType {
        get { .no }
        set {}
    }

    public var smartQuotesType: UITextSmartQuotesType {
        get { .no }
        set {}
    }

    public var smartDashesType: UITextSmartDashesType {
        get { .no }
        set {}
    }

    public var smartInsertDeleteType: UITextSmartInsertDeleteType {
        get { .no }
        set {}
    }

    public func insertText(_ text: String) {
        if scrollOffsetFromBottom > 0 { jumpToBottom() }
        clearSelection()
        let normalized = text.replacingOccurrences(of: "\n", with: "\r")
        onInput?(normalized)
    }

    public func deleteBackward() {
        if scrollOffsetFromBottom > 0 { jumpToBottom() }
        clearSelection()
        onInput?("\u{7f}")
    }

    // MARK: - Physical Keyboard (iPad / Mac Catalyst)

    public override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        var handled = false
        for press in presses {
            guard let key = press.key else { continue }
            if handleHardwareKey(key) {
                handled = true
            }
        }
        if !handled {
            super.pressesBegan(presses, with: event)
        }
    }

    private func handleHardwareKey(_ key: UIKey) -> Bool {
        let mods = key.modifierFlags

        // Command shortcuts (⌘C copy, ⌘V paste, ⌘K clear, ⌘+/- font zoom).
        if mods.contains(.command) {
            switch key.charactersIgnoringModifiers.lowercased() {
            case "c":
                if let sel = selection {
                    let text = emulator.extractText(for: sel)
                    if !text.isEmpty {
                        UIPasteboard.general.string = text
                        clearSelection()
                        return true
                    }
                }
                return false
            case "v":
                if let text = UIPasteboard.general.string, !text.isEmpty {
                    if scrollOffsetFromBottom > 0 { jumpToBottom() }
                    onPaste?(text)
                    return true
                }
                return false
            case "k":
                onInput?("\u{0c}") // Ctrl+L
                return true
            case "=", "+":
                let next = min(22, fontSize + 1)
                if next != fontSize { fontSize = next; onFontSizeChange?(next) }
                return true
            case "-":
                let next = max(10, fontSize - 1)
                if next != fontSize { fontSize = next; onFontSizeChange?(next) }
                return true
            case "0":
                if fontSize != 13 { fontSize = 13; onFontSizeChange?(13) }
                return true
            default:
                return false
            }
        }

        let appCursor = emulator.applicationCursorKeys
        var sequence: String?
        switch key.keyCode {
        case .keyboardEscape:
            sequence = "\u{1b}"
        case .keyboardTab:
            sequence = mods.contains(.shift) ? "\u{1b}[Z" : "\t"
        case .keyboardReturnOrEnter, .keypadEnter:
            sequence = "\r"
        case .keyboardDeleteOrBackspace:
            sequence = "\u{7f}"
        case .keyboardDeleteForward:
            sequence = "\u{1b}[3~"
        case .keyboardUpArrow:
            sequence = appCursor ? "\u{1b}OA" : "\u{1b}[A"
        case .keyboardDownArrow:
            sequence = appCursor ? "\u{1b}OB" : "\u{1b}[B"
        case .keyboardRightArrow:
            sequence = appCursor ? "\u{1b}OC" : "\u{1b}[C"
        case .keyboardLeftArrow:
            sequence = appCursor ? "\u{1b}OD" : "\u{1b}[D"
        case .keyboardHome:
            sequence = appCursor ? "\u{1b}OH" : "\u{1b}[H"
        case .keyboardEnd:
            sequence = appCursor ? "\u{1b}OF" : "\u{1b}[F"
        case .keyboardPageUp:
            sequence = "\u{1b}[5~"
        case .keyboardPageDown:
            sequence = "\u{1b}[6~"
        default:
            break
        }

        if var seq = sequence {
            if mods.contains(.alternate) { seq = "\u{1b}\(seq)" }
            if scrollOffsetFromBottom > 0 { jumpToBottom() }
            clearSelection()
            onInput?(seq)
            return true
        }

        // Control + character (Ctrl+C, Ctrl+D, Ctrl+A..Z, Ctrl+[, etc.)
        if mods.contains(.control) {
            let base = key.charactersIgnoringModifiers
            if base.unicodeScalars.count == 1, let scalar = base.unicodeScalars.first {
                let v = scalar.value
                var ctrl: UInt8?
                if v == 0x20 || v == 0x40 { ctrl = 0x00 }
                else if v >= 0x61 && v <= 0x7A { ctrl = UInt8(v - 0x60) }
                else if v >= 0x41 && v <= 0x5F { ctrl = UInt8(v - 0x40) }
                else if v == 0x3F { ctrl = 0x7F }
                if let byte = ctrl {
                    var out = String(UnicodeScalar(byte))
                    if mods.contains(.alternate) { out = "\u{1b}\(out)" }
                    if scrollOffsetFromBottom > 0 { jumpToBottom() }
                    clearSelection()
                    onInput?(out)
                    return true
                }
            }
        }

        // Option / Alt + character -> ESC prefix
        if mods.contains(.alternate) && !mods.contains(.control) {
            let base = key.charactersIgnoringModifiers
            if !base.isEmpty {
                if scrollOffsetFromBottom > 0 { jumpToBottom() }
                clearSelection()
                onInput?("\u{1b}\(base)")
                return true
            }
        }

        return false
    }

    // MARK: - VoiceOver Accessibility (Row-level Elements)

    private func invalidateAccessibility() {
        cachedAccessibilityElements = nil
    }

    public override var isAccessibilityElement: Bool {
        get { false }
        set {}
    }

    private func resolvedAccessibilityElements() -> [UIAccessibilityElement] {
        if let cached = cachedAccessibilityElements as? [UIAccessibilityElement] {
            return cached
        }
        let sbCount = emulator.availableScrollbackCount
        let topLine = max(0, sbCount - scrollOffsetFromBottom)
        var elements: [UIAccessibilityElement] = []
        for r in 0..<emulator.rows {
            guard let row = emulator.row(atAbsoluteLine: topLine + r) else { continue }
            let text = row.plainText()
            guard !text.isEmpty else { continue }
            let elem = UIAccessibilityElement(accessibilityContainer: self)
            elem.accessibilityLabel = text
            elem.accessibilityTraits = .staticText
            let localFrame = CGRect(
                x: Self.horizontalInset,
                y: Self.verticalInset + CGFloat(r) * metrics.cellHeight,
                width: max(1, bounds.width - Self.horizontalInset * 2),
                height: metrics.cellHeight
            )
            elem.accessibilityFrameInContainerSpace = localFrame
            elements.append(elem)
        }
        cachedAccessibilityElements = elements
        return elements
    }

    public override var accessibilityElements: [Any]? {
        get { resolvedAccessibilityElements() }
        set {}
    }

    public override func accessibilityElementCount() -> Int {
        resolvedAccessibilityElements().count
    }

    public override func accessibilityElement(at index: Int) -> Any? {
        let elements = resolvedAccessibilityElements()
        guard index >= 0 && index < elements.count else { return nil }
        return elements[index]
    }

    public override func index(ofAccessibilityElement element: Any) -> Int {
        guard let target = element as? UIAccessibilityElement else { return NSNotFound }
        return resolvedAccessibilityElements().firstIndex { $0 === target } ?? NSNotFound
    }
}
#endif
