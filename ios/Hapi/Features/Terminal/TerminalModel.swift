import Foundation
import HapiClient
import HapiProtocol
import HapiUI
import Observation
import UIKit

/// Presentation and lifecycle controller for the native CoreText remote terminal.
///
/// Manages a single Engine.IO/Socket.IO `/terminal` transport serving both:
/// - **Agent PTY** (`agent-terminal:*`) for active PTY sessions (view + drive TUI), and
/// - **Shell Terminal** (`terminal:*`) for an interactive shell in the session's cwd.
///
/// Switching between Agent and Shell preserves each mode's `TerminalEmulator` buffer
/// and retains the shell `terminalId` in `HubSession` so reopening reattaches with
/// scrollback intact.
@MainActor @Observable
final class TerminalModel {
    enum Mode: String, Hashable, CaseIterable {
        case agent
        case shell
    }

    let sessionId: String
    let canViewAgentTerminal: Bool
    let canOpenShellTerminal: Bool

    private(set) var mode: Mode
    private(set) var connectionState: TerminalConnectionState = .idle
    private(set) var shellReady: Bool = false
    private(set) var shellExitInfo: String?
    private(set) var shellErrorMessage: String?
    private(set) var terminalTitle: String = ""
    private(set) var renderGeneration: UInt64 = 0
    private(set) var scrollOffsetFromBottom: Int = 0
    private(set) var modifiers = TerminalModifierState()
    private(set) var isKeyboardFocused: Bool = false
    var fontSize: CGFloat {
        didSet {
            let clamped = max(10, min(22, fontSize.rounded()))
            if clamped != fontSize {
                fontSize = clamped
                return
            }
            UserDefaults.standard.set(Double(clamped), forKey: Self.fontSizeDefaultsKey)
        }
    }

    var activeEmulator: TerminalEmulator {
        mode == .agent ? agentEmulator : shellEmulator
    }

    var isInputEnabled: Bool {
        switch mode {
        case .agent:
            return connectionState == .connected
        case .shell:
            return connectionState == .connected && shellExitInfo == nil && shellErrorMessage == nil
        }
    }

    var statusBanner: (message: String, isRestartableShell: Bool)? {
        if mode == .shell, let exit = shellExitInfo {
            return (exit, true)
        }
        if mode == .shell, let err = shellErrorMessage {
            return (err, true)
        }
        if case .error(let message) = connectionState {
            return (message, false)
        }
        return nil
    }

    @ObservationIgnored private let hub: HubSession
    @ObservationIgnored private let agentEmulator = TerminalEmulator(cols: 80, rows: 24)
    @ObservationIgnored private let shellEmulator = TerminalEmulator(cols: 80, rows: 24)
    @ObservationIgnored private var socketClient: TerminalSocketClient?
    @ObservationIgnored private var eventTask: Task<Void, Never>?
    @ObservationIgnored private var resizeTask: Task<Void, Never>?
    @ObservationIgnored private var syncFlushTask: Task<Void, Never>?
    @ObservationIgnored private var currentCols: Int = 80
    @ObservationIgnored private var currentRows: Int = 24
    @ObservationIgnored private var shellTerminalId: String
    @ObservationIgnored private var hasCreatedShellForCurrentConnection: Bool = false
    @ObservationIgnored private var isAgentSubscribed: Bool = false
    @ObservationIgnored private var started: Bool = false
    @ObservationIgnored private var backgroundedAt: Date?
    @ObservationIgnored private let makeSocketClient: (@MainActor () -> TerminalSocketClient)?

    private static let fontSizeDefaultsKey = "settings.terminalFontSize"

    init(
        hub: HubSession,
        sessionId: String,
        canViewAgentTerminal: Bool,
        canOpenShellTerminal: Bool,
        initialMode: Mode? = nil,
        makeSocketClient: (@MainActor () -> TerminalSocketClient)? = nil
    ) {
        self.hub = hub
        self.sessionId = sessionId
        self.canViewAgentTerminal = canViewAgentTerminal
        self.canOpenShellTerminal = canOpenShellTerminal
        self.shellTerminalId = hub.shellTerminalId(for: sessionId)
        self.makeSocketClient = makeSocketClient

        if let initialMode {
            self.mode = initialMode
        } else if canViewAgentTerminal {
            self.mode = .agent
        } else {
            self.mode = .shell
        }

        let storedSize = UserDefaults.standard.double(forKey: Self.fontSizeDefaultsKey)
        if storedSize >= 10 && storedSize <= 22 {
            self.fontSize = CGFloat(storedSize)
        } else {
            let defaultSize: CGFloat = (UIDevice.current.userInterfaceIdiom == .pad || ProcessInfo.processInfo.isMacCatalystApp) ? 14 : 13
            self.fontSize = defaultSize
        }

        wireEmulatorCallbacks()
    }

    private func wireEmulatorCallbacks() {
        agentEmulator.onReply = { [weak self] reply in
            guard let self else { return }
            Task { @MainActor [weak self] in
                await self?.sendRawToAgent(reply)
            }
        }
        agentEmulator.onTitleChange = { [weak self] title in
            guard let self, self.mode == .agent else { return }
            self.terminalTitle = title
        }

        shellEmulator.onReply = { [weak self] reply in
            guard let self else { return }
            Task { @MainActor [weak self] in
                await self?.sendRawToShell(reply)
            }
        }
        shellEmulator.onTitleChange = { [weak self] title in
            guard let self, self.mode == .shell else { return }
            self.terminalTitle = title
        }
    }

    // MARK: - Lifecycle

    func start() {
        guard !started else { return }
        started = true
        connectSocket()
    }

    func stop() {
        guard started else { return }
        started = false
        resizeTask?.cancel()
        resizeTask = nil
        syncFlushTask?.cancel()
        syncFlushTask = nil
        eventTask?.cancel()
        eventTask = nil

        let client = socketClient
        socketClient = nil
        let wasSubscribed = isAgentSubscribed
        isAgentSubscribed = false
        hasCreatedShellForCurrentConnection = false
        let sid = sessionId
        if let client {
            Task {
                if wasSubscribed {
                    await client.unsubscribeAgent(sessionId: sid)
                }
                await client.stop()
            }
        }
    }

    func reconnect() {
        stop()
        shellErrorMessage = nil
        shellExitInfo = nil
        started = true
        connectSocket()
    }

    /// Reconnects proactively after a long app backgrounding (when iOS has
    /// likely suspended the TCP socket) while keeping quick copy/paste switches
    /// uninterrupted.
    func handleScenePhaseChanged(isActive: Bool, isBackground: Bool) {
        if isBackground {
            backgroundedAt = Date()
            return
        }
        guard isActive, started else { return }
        let elapsed = backgroundedAt.map { Date().timeIntervalSince($0) } ?? 0
        backgroundedAt = nil
        if elapsed >= 20 || connectionState == .idle || connectionState != .connected {
            if case .connecting = connectionState, elapsed < 20 { return }
            reconnect()
        }
    }

    private func connectSocket() {
        let client: TerminalSocketClient
        if let makeSocketClient {
            client = makeSocketClient()
        } else {
            let auth = hub.authManager
            client = TerminalSocketClient(configuration: .init(
                baseURL: hub.baseURL,
                tokenProvider: { rejectedToken in
                    if let rejectedToken {
                        // Naming the rejected token makes the auth manager refresh
                        // past it instead of returning the same cached JWT.
                        return try? await auth.refreshAfterUnauthorized(failedToken: rejectedToken)
                    }
                    return try? await auth.validToken()
                }
            ))
        }
        socketClient = client
        hasCreatedShellForCurrentConnection = false
        isAgentSubscribed = false

        eventTask?.cancel()
        eventTask = Task { [weak self] in
            let stream = await client.start()
            for await event in stream {
                guard !Task.isCancelled, let self else { return }
                self.handle(event)
            }
        }
    }

    // MARK: - Mode Switching & Shell Management

    func selectMode(_ next: Mode) {
        guard next != mode else { return }
        if next == .agent && !canViewAgentTerminal { return }
        if next == .shell && !canOpenShellTerminal { return }

        let previous = mode
        mode = next
        scrollOffsetFromBottom = 0
        terminalTitle = activeEmulator.title
        renderGeneration = activeEmulator.generation

        guard connectionState == .connected, let client = socketClient else { return }
        if previous == .agent && isAgentSubscribed {
            isAgentSubscribed = false
            Task { await client.unsubscribeAgent(sessionId: sessionId) }
        }
        activateCurrentMode(on: client)
    }

    func restartShell() {
        let oldId = shellTerminalId
        shellTerminalId = hub.rotateShellTerminalId(for: sessionId)
        shellExitInfo = nil
        shellErrorMessage = nil
        shellReady = false
        hasCreatedShellForCurrentConnection = false
        shellEmulator.reset()
        shellEmulator.resize(cols: currentCols, rows: currentRows)
        if mode == .shell {
            scrollOffsetFromBottom = 0
            renderGeneration = shellEmulator.generation
        }

        guard let client = socketClient else {
            reconnect()
            return
        }
        let sid = sessionId
        let newId = shellTerminalId
        let cols = currentCols
        let rows = currentRows
        Task {
            await client.closeShell(terminalId: oldId)
            await client.createShell(sessionId: sid, terminalId: newId, cols: cols, rows: rows)
        }
        hasCreatedShellForCurrentConnection = true
    }

    // MARK: - Grid Resize

    func handleGridSizeChange(cols: Int, rows: Int) {
        let safeCols = max(20, cols)
        let safeRows = max(6, rows)
        guard safeCols != currentCols || safeRows != currentRows else { return }
        currentCols = safeCols
        currentRows = safeRows

        agentEmulator.resize(cols: safeCols, rows: safeRows)
        shellEmulator.resize(cols: safeCols, rows: safeRows)
        renderGeneration = activeEmulator.generation

        resizeTask?.cancel()
        resizeTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(80))
            guard !Task.isCancelled, let self, self.connectionState == .connected, let client = self.socketClient else {
                return
            }
            if self.mode == .agent {
                await client.resizeAgent(sessionId: self.sessionId, cols: safeCols, rows: safeRows)
            } else if self.hasCreatedShellForCurrentConnection {
                await client.resizeShell(terminalId: self.shellTerminalId, cols: safeCols, rows: safeRows)
            }
        }
    }

    func updateScrollOffset(_ offset: Int) {
        scrollOffsetFromBottom = offset
    }

    func updateKeyboardFocus(_ focused: Bool) {
        isKeyboardFocused = focused
    }

    // MARK: - Input Dispatch

    func toggleCtrl() {
        modifiers.ctrl.toggle()
    }

    func toggleAlt() {
        modifiers.alt.toggle()
    }

    func sendTypedInput(_ raw: String) {
        guard !raw.isEmpty else { return }
        let encoded = TerminalInputEncoding.applyModifiers(raw, state: modifiers)
        if modifiers.hasActiveModifier {
            modifiers = TerminalModifierState()
        }
        sendDirectSequence(encoded)
    }

    func sendSpecialKey(_ key: TerminalSpecialKey) {
        let base = key.sequence(applicationCursorKeys: activeEmulator.applicationCursorKeys)
        let encoded = TerminalInputEncoding.applyModifiers(base, state: modifiers)
        if modifiers.hasActiveModifier {
            modifiers = TerminalModifierState()
        }
        sendDirectSequence(encoded)
    }

    func sendDirectSequence(_ sequence: String) {
        guard !sequence.isEmpty else { return }
        if mode == .agent {
            Task { await sendRawToAgent(sequence) }
        } else {
            Task { await sendRawToShell(sequence) }
        }
    }

    func sendPaste(_ text: String) {
        guard !text.isEmpty else { return }
        let encoded = TerminalInputEncoding.encodePaste(
            text,
            bracketedPasteMode: activeEmulator.bracketedPasteMode
        )
        sendDirectSequence(encoded)
    }

    func pasteFromClipboard() {
        if let text = UIPasteboard.general.string, !text.isEmpty {
            sendPaste(text)
        }
    }

    func clearScreen() {
        sendDirectSequence("\u{0c}")
    }

    func zoomIn() {
        fontSize = min(22, fontSize + 1)
    }

    func zoomOut() {
        fontSize = max(10, fontSize - 1)
    }

    func resetZoom() {
        fontSize = (UIDevice.current.userInterfaceIdiom == .pad || ProcessInfo.processInfo.isMacCatalystApp) ? 14 : 13
    }

    func visibleScreenText() -> String {
        activeEmulator.visiblePlainText
    }

    private func sendRawToShell(_ data: String) async {
        guard let client = socketClient, connectionState == .connected else { return }
        await client.writeShell(terminalId: shellTerminalId, data: data)
    }

    private func sendRawToAgent(_ data: String) async {
        guard let client = socketClient, connectionState == .connected else { return }
        await client.sendAgentInput(sessionId: sessionId, data: data)
    }

    // MARK: - Socket Event Handling

    private func handle(_ event: TerminalSocketEvent) {
        switch event {
        case .stateChanged(let state):
            connectionState = state
            if state == .connected, let client = socketClient {
                hasCreatedShellForCurrentConnection = false
                isAgentSubscribed = false
                shellErrorMessage = nil
                activateCurrentMode(on: client)
            }

        case .shellReady(let terminalId):
            guard terminalId == shellTerminalId else { return }
            shellReady = true
            shellErrorMessage = nil
            shellExitInfo = nil

        case .shellOutput(let terminalId, let data):
            guard terminalId == shellTerminalId else { return }
            shellReady = true
            shellEmulator.feed(data)
            if mode == .shell {
                syncRenderState(for: shellEmulator)
            }

        case .shellExit(let terminalId, let code, let signal):
            guard terminalId == shellTerminalId else { return }
            shellReady = false
            hasCreatedShellForCurrentConnection = false
            if let signal, !signal.isEmpty {
                shellExitInfo = String(
                    format: String(localized: "Shell exited (%@)"),
                    signal
                )
            } else if let code {
                shellExitInfo = String(
                    format: String(localized: "Shell exited (code %lld)"),
                    Int64(code)
                )
            } else {
                shellExitInfo = String(localized: "Shell exited")
            }

        case .shellError(let terminalId, let message):
            guard terminalId == shellTerminalId else { return }
            shellReady = false
            hasCreatedShellForCurrentConnection = false
            shellErrorMessage = message

        case .agentOutput(let incomingSessionId, let data):
            guard incomingSessionId.isEmpty || incomingSessionId == sessionId else { return }
            agentEmulator.feed(data)
            if mode == .agent {
                syncRenderState(for: agentEmulator)
            }
        }
    }

    private func activateCurrentMode(on client: TerminalSocketClient) {
        let cols = currentCols
        let rows = currentRows
        let sid = sessionId
        switch mode {
        case .agent:
            isAgentSubscribed = true
            Task {
                await client.subscribeAgent(sessionId: sid)
                await client.resizeAgent(sessionId: sid, cols: cols, rows: rows)
            }
        case .shell:
            let tid = shellTerminalId
            if hasCreatedShellForCurrentConnection {
                // Grid size changes while in Agent mode resized the local shell
                // emulator without emitting a remote resize. Sync the retained
                // shell PTY when switching back to it.
                Task {
                    await client.resizeShell(terminalId: tid, cols: cols, rows: rows)
                }
                return
            }
            hasCreatedShellForCurrentConnection = true
            // Every new socket connection's `terminal:create` causes the hub to
            // replay up to 256 KB of buffered `terminal:output` for the retained
            // `shellTerminalId`. Reset prior emulator state first so replayed output
            // replaces rather than duplicates or overlays existing screen content.
            shellReady = false
            shellEmulator.reset()
            shellEmulator.resize(cols: cols, rows: rows)
            if mode == .shell {
                scrollOffsetFromBottom = 0
                renderGeneration = shellEmulator.generation
            }
            Task {
                await client.createShell(sessionId: sid, terminalId: tid, cols: cols, rows: rows)
            }
        }
    }

    private func syncRenderState(for emulator: TerminalEmulator) {
        if emulator.synchronizedOutputActive {
            // Safety flush in case a TUI never closes DECSET 2026.
            syncFlushTask?.cancel()
            syncFlushTask = Task { [weak self, weak emulator] in
                try? await Task.sleep(for: .milliseconds(120))
                guard !Task.isCancelled, let self, let emulator else { return }
                emulator.flushSynchronizedOutput()
                if self.activeEmulator === emulator {
                    self.renderGeneration = emulator.generation
                }
            }
        } else {
            syncFlushTask?.cancel()
            renderGeneration = emulator.generation
        }
    }
}
