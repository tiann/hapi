import Foundation
#if canImport(GameController)
import GameController
#endif
import Observation

/// Tracks whether a physical hardware keyboard is currently connected via
/// `GCKeyboard.coalesced` (always `true` on Mac Catalyst).
@MainActor @Observable
final class HardwareKeyboardObserver {
    private(set) var isConnected: Bool

    #if canImport(GameController) && !targetEnvironment(macCatalyst)
    @ObservationIgnored private var connectToken: (any NSObjectProtocol)?
    @ObservationIgnored private var disconnectToken: (any NSObjectProtocol)?
    #endif

    init() {
        #if targetEnvironment(macCatalyst)
        self.isConnected = true
        #elseif canImport(GameController)
        self.isConnected = GCKeyboard.coalesced != nil
        let center = NotificationCenter.default
        connectToken = center.addObserver(
            forName: .GCKeyboardDidConnect,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in self?.isConnected = true }
        }
        disconnectToken = center.addObserver(
            forName: .GCKeyboardDidDisconnect,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in self?.isConnected = GCKeyboard.coalesced != nil }
        }
        #else
        self.isConnected = false
        #endif
    }

    deinit {
        #if canImport(GameController) && !targetEnvironment(macCatalyst)
        if let connectToken { NotificationCenter.default.removeObserver(connectToken) }
        if let disconnectToken { NotificationCenter.default.removeObserver(disconnectToken) }
        #endif
    }
}
