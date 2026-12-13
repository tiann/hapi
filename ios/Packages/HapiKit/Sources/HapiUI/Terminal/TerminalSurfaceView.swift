#if canImport(UIKit)
import SwiftUI
import UIKit

/// SwiftUI wrapper around `CoreTextTerminalCanvasView`.
public struct TerminalSurfaceView: UIViewRepresentable {
    public let emulator: TerminalEmulator
    public let generation: UInt64
    public let fontSize: CGFloat
    public let focusToken: Int
    public let dismissKeyboardToken: Int
    public let jumpToBottomToken: Int
    public let onInput: (String) -> Void
    public let onPaste: (String) -> Void
    public let onGridSizeChange: (Int, Int) -> Void
    public let onScrollOffsetChange: (Int) -> Void
    public let onSendExcerpt: ((String) -> Void)?
    public let onFontSizeChange: ((CGFloat) -> Void)?
    public let onFocusChange: ((Bool) -> Void)?

    @Environment(\.hapiTheme) private var theme

    public init(
        emulator: TerminalEmulator,
        generation: UInt64,
        fontSize: CGFloat,
        focusToken: Int = 0,
        dismissKeyboardToken: Int = 0,
        jumpToBottomToken: Int = 0,
        onInput: @escaping (String) -> Void,
        onPaste: @escaping (String) -> Void,
        onGridSizeChange: @escaping (Int, Int) -> Void,
        onScrollOffsetChange: @escaping (Int) -> Void,
        onSendExcerpt: ((String) -> Void)? = nil,
        onFontSizeChange: ((CGFloat) -> Void)? = nil,
        onFocusChange: ((Bool) -> Void)? = nil
    ) {
        self.emulator = emulator
        self.generation = generation
        self.fontSize = fontSize
        self.focusToken = focusToken
        self.dismissKeyboardToken = dismissKeyboardToken
        self.jumpToBottomToken = jumpToBottomToken
        self.onInput = onInput
        self.onPaste = onPaste
        self.onGridSizeChange = onGridSizeChange
        self.onScrollOffsetChange = onScrollOffsetChange
        self.onSendExcerpt = onSendExcerpt
        self.onFontSizeChange = onFontSizeChange
        self.onFocusChange = onFocusChange
    }

    public final class Coordinator {
        var lastFocusToken = 0
        var lastDismissToken = 0
        var lastJumpToken = 0
    }

    public func makeCoordinator() -> Coordinator { Coordinator() }

    public func makeUIView(context: Context) -> CoreTextTerminalCanvasView {
        let view = CoreTextTerminalCanvasView(
            emulator: emulator,
            palette: TerminalPalette.forTheme(theme.variant),
            fontSize: fontSize
        )
        wireCallbacks(view)
        return view
    }

    public func updateUIView(_ view: CoreTextTerminalCanvasView, context: Context) {
        if view.emulator !== emulator {
            view.emulator = emulator
        }
        view.palette = TerminalPalette.forTheme(theme.variant)
        if view.fontSize != fontSize {
            view.fontSize = fontSize
        }
        wireCallbacks(view)
        view.syncWithEmulator()

        if focusToken != context.coordinator.lastFocusToken {
            context.coordinator.lastFocusToken = focusToken
            _ = view.becomeFirstResponder()
        }
        if dismissKeyboardToken != context.coordinator.lastDismissToken {
            context.coordinator.lastDismissToken = dismissKeyboardToken
            _ = view.resignFirstResponder()
        }
        if jumpToBottomToken != context.coordinator.lastJumpToken {
            context.coordinator.lastJumpToken = jumpToBottomToken
            view.jumpToBottom()
        }
    }

    private func wireCallbacks(_ view: CoreTextTerminalCanvasView) {
        view.onInput = onInput
        view.onPaste = onPaste
        view.onGridSizeChange = onGridSizeChange
        view.onScrollOffsetChange = onScrollOffsetChange
        view.onSendExcerpt = onSendExcerpt
        view.onFontSizeChange = onFontSizeChange
        view.onFocusChange = onFocusChange
    }
}
#endif
