import HapiClient
import HapiUI
import SwiftUI
import UIKit

/// Native CoreText remote terminal screen pushed from `ChatView`.
///
/// Offers live Agent PTY view/control (for active PTY sessions) and an
/// interactive Shell terminal in the session's working directory, with zero
/// `WKWebView` overhead, full hardware keyboard + touch quick-key support,
/// scrollback panning, text selection copy, and Send-to-Chat excerpt insertion.
struct TerminalScreenView: View {
    @State private var model: TerminalModel
    @State private var focusToken = 0
    @State private var dismissKeyboardToken = 0
    @State private var jumpToBottomToken = 0
    @State private var copiedNotice = false
    @Environment(\.hapiTheme) private var theme
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase

    private let onSendExcerptToChat: ((String) -> Void)?

    init(
        hub: HubSession,
        sessionId: String,
        canViewAgentTerminal: Bool,
        canOpenShellTerminal: Bool,
        initialMode: TerminalModel.Mode? = nil,
        onSendExcerptToChat: ((String) -> Void)? = nil
    ) {
        _model = State(initialValue: TerminalModel(
            hub: hub,
            sessionId: sessionId,
            canViewAgentTerminal: canViewAgentTerminal,
            canOpenShellTerminal: canOpenShellTerminal,
            initialMode: initialMode
        ))
        self.onSendExcerptToChat = onSendExcerptToChat
    }

    private var showsModePicker: Bool {
        model.canViewAgentTerminal && model.canOpenShellTerminal
    }

    var body: some View {
        VStack(spacing: 0) {
            if let banner = model.statusBanner {
                statusBannerView(message: banner.message, restartableShell: banner.isRestartableShell)
            }

            ZStack(alignment: .bottomTrailing) {
                TerminalSurfaceView(
                    emulator: model.activeEmulator,
                    generation: model.renderGeneration,
                    fontSize: model.fontSize,
                    focusToken: focusToken,
                    dismissKeyboardToken: dismissKeyboardToken,
                    jumpToBottomToken: jumpToBottomToken,
                    onInput: { model.sendTypedInput($0) },
                    onPaste: { model.sendPaste($0) },
                    onGridSizeChange: { cols, rows in
                        model.handleGridSizeChange(cols: cols, rows: rows)
                    },
                    onScrollOffsetChange: { model.updateScrollOffset($0) },
                    onSendExcerpt: onSendExcerptToChat.map { handler in
                        { excerpt in
                            let formatted = TerminalInputEncoding.formatExcerptForChat(excerpt)
                            guard !formatted.isEmpty else { return }
                            handler(formatted)
                            dismiss()
                        }
                    },
                    onFontSizeChange: { model.fontSize = $0 },
                    onFocusChange: { model.updateKeyboardFocus($0) }
                )
                .frame(maxWidth: .infinity, maxHeight: .infinity)

                if model.scrollOffsetFromBottom > 0 {
                    Button {
                        HapiHaptics.light()
                        jumpToBottomToken += 1
                    } label: {
                        Label("Latest", systemImage: "arrow.down")
                            .font(.caption.weight(.semibold))
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(.ultraThinMaterial, in: Capsule())
                            .overlay(Capsule().stroke(theme.divider, lineWidth: 0.5))
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(theme.textPrimary)
                    .padding(12)
                }

                if copiedNotice {
                    Text("Copied")
                        .font(.caption.weight(.semibold))
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .background(.ultraThinMaterial, in: Capsule())
                        .padding(12)
                        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
                        .transition(.opacity)
                }
            }

            TerminalQuickKeysBar(
                modifiers: model.modifiers,
                isKeyboardFocused: model.isKeyboardFocused,
                isEnabled: model.isInputEnabled,
                onSpecialKey: { model.sendSpecialKey($0) },
                onSequence: { model.sendDirectSequence($0) },
                onToggleCtrl: { model.toggleCtrl() },
                onToggleAlt: { model.toggleAlt() },
                onPaste: { model.pasteFromClipboard() },
                onToggleKeyboard: {
                    if model.isKeyboardFocused {
                        dismissKeyboardToken += 1
                    } else {
                        focusToken += 1
                    }
                }
            )
        }
        .background(theme.background)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                headerContent
            }
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    Button {
                        let text = model.visibleScreenText()
                        if !text.isEmpty {
                            UIPasteboard.general.string = text
                            showCopiedBanner()
                        }
                    } label: {
                        Label("Copy Screen", systemImage: "doc.on.doc")
                    }
                    if let onSendExcerptToChat {
                        Button {
                            let formatted = TerminalInputEncoding.formatExcerptForChat(model.visibleScreenText())
                            guard !formatted.isEmpty else { return }
                            onSendExcerptToChat(formatted)
                            dismiss()
                        } label: {
                            Label("Send Screen to Chat", systemImage: "text.bubble")
                        }
                    }
                    Divider()
                    Button {
                        model.zoomIn()
                    } label: {
                        Label("Larger Text", systemImage: "textformat.size.larger")
                    }
                    Button {
                        model.zoomOut()
                    } label: {
                        Label("Smaller Text", systemImage: "textformat.size.smaller")
                    }
                    Button {
                        model.resetZoom()
                    } label: {
                        Label("Reset Text Size", systemImage: "textformat.size")
                    }
                    Divider()
                    Button {
                        model.clearScreen()
                    } label: {
                        Label("Clear Screen", systemImage: "sparkles")
                    }
                    if model.mode == .shell {
                        Button {
                            model.restartShell()
                        } label: {
                            Label("Restart Shell", systemImage: "arrow.counterclockwise")
                        }
                    }
                    Button {
                        model.reconnect()
                    } label: {
                        Label("Reconnect", systemImage: "arrow.triangle.2.circlepath")
                    }
                } label: {
                    Image(systemName: "ellipsis.circle")
                }
                .accessibilityLabel("Terminal actions")
            }
        }
        .onAppear {
            model.start()
        }
        .onDisappear {
            model.stop()
        }
        .onChange(of: scenePhase) { _, phase in
            model.handleScenePhaseChanged(
                isActive: phase == .active,
                isBackground: phase == .background
            )
        }
    }

    @ViewBuilder
    private var headerContent: some View {
        HStack(spacing: 8) {
            connectionDot
            if showsModePicker {
                Picker("Terminal Mode", selection: Binding(
                    get: { model.mode },
                    set: { model.selectMode($0) }
                )) {
                    Text("Agent").tag(TerminalModel.Mode.agent)
                    Text("Shell").tag(TerminalModel.Mode.shell)
                }
                .pickerStyle(.segmented)
                .frame(maxWidth: 168)
            } else {
                Text(model.terminalTitle.isEmpty ? String(localized: "Terminal") : model.terminalTitle)
                    .font(.headline)
                    .lineLimit(1)
            }
        }
    }

    private var connectionDot: some View {
        let color: Color
        let label: String
        switch model.connectionState {
        case .connected:
            color = theme.success
            label = String(localized: "Connected")
        case .connecting:
            color = theme.warning
            label = String(localized: "Connecting")
        case .idle:
            color = theme.textHint
            label = String(localized: "Disconnected")
        case .error:
            color = theme.danger
            label = String(localized: "Connection error")
        }
        return Circle()
            .fill(color)
            .frame(width: 8, height: 8)
            .accessibilityLabel(label)
    }

    private func statusBannerView(message: String, restartableShell: Bool) -> some View {
        HStack(spacing: 10) {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.caption)
                .foregroundStyle(theme.warning)
            Text(message)
                .font(.caption)
                .foregroundStyle(theme.textPrimary)
                .lineLimit(2)
            Spacer()
            Button(restartableShell ? String(localized: "Restart Shell") : String(localized: "Reconnect")) {
                if restartableShell {
                    model.restartShell()
                } else {
                    model.reconnect()
                }
            }
            .font(.caption.weight(.semibold))
            .buttonStyle(.bordered)
            .controlSize(.mini)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(theme.surface)
        .overlay(alignment: .bottom) {
            Divider().overlay(theme.divider)
        }
    }

    private func showCopiedBanner() {
        withAnimation(.easeInOut(duration: 0.15)) {
            copiedNotice = true
        }
        Task {
            try? await Task.sleep(for: .seconds(1.2))
            withAnimation(.easeInOut(duration: 0.2)) {
                copiedNotice = false
            }
        }
    }
}
