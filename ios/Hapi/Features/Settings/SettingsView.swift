import HapiClient
import HapiProtocol
import SwiftUI
import UIKit
import UserNotifications

/// Settings-home state (A-M4e): the owner gate for the usage/storage entries
/// and the About hub probe. Appearance/language live in their prefs stores;
/// this model only carries what needs async loading. Android reference:
/// `feature/settings/SettingsViewModel.kt`.
@MainActor @Observable
final class SettingsModel {
    enum HubInfoState {
        case loading
        case loaded(HubHealthResponse)
        case failed(String?)
    }

    /// True when the active hub's JWT namespace is `OwnerGate.ownerNamespace`.
    /// Starts false (fail closed) until the gate resolves.
    private(set) var isOwner = false
    private(set) var cursorRetry: Bool?
    /// Nil until loaded, and on hubs that do not advertise the setting.
    private(set) var followUpDefault: MessageDeliveryMode?
    private(set) var cursorRetryPending = false
    private(set) var cursorRetryError: String?
    private(set) var hubInfo: HubInfoState = .loading

    var hubUrl: String { session.hubUrl }

    private let session: HubSession
    private var registry: HubRegistry?
    private var started = false

    init(session: HubSession) {
        self.session = session
    }

    func start(registry: HubRegistry? = nil) {
        if let registry { self.registry = registry }
        guard !started else { return }
        started = true
        Task { await self.loadOwnerGate() }
        Task { await self.loadHubInfo() }
    }

    func retryHubInfo() {
        hubInfo = .loading
        Task { await self.loadHubInfo() }
    }

    /// Reads the current JWT (loading the persisted one, refreshing when
    /// stale) and peeks its `ns` claim — the Android `currentJwt()` +
    /// `isOwnerNamespace` shape. Any failure leaves the gate closed.
    private func loadOwnerGate() async {
        let jwt = try? await session.authManager.validToken()
        isOwner = OwnerGate.isOwnerNamespace(jwt: jwt)
        if isOwner { await updateCursorRetry() }
    }

    func updateCursorRetry(_ enabled: Bool? = nil, followUp: MessageDeliveryMode? = nil) async {
        guard isOwner, !cursorRetryPending else { return }
        if let enabled, cursorRetry == nil || cursorRetry == enabled { return }
        if let followUp, followUpDefault == nil || followUpDefault == followUp { return }
        cursorRetryPending = true
        defer { cursorRetryPending = false }
        do {
            let settings: HubSettingsResponse
            if let enabled { settings = try await session.api.setCursorAutoRetry(enabled) }
            else if let followUp { settings = try await session.api.setFollowUpDefault(followUp) }
            else { settings = try await session.api.hubSettings() }
            cursorRetry = settings.autoBridgeTransientModelErrors
            followUpDefault = settings.followUpDefault
            cursorRetryError = nil
        } catch is CancellationError {
            return
        } catch {
            cursorRetry = nil
            followUpDefault = nil
            let status = (error as? APIError)?.status
            if status == 403 || status == 404 { cursorRetryError = nil }
            else {
                if enabled != nil || followUp != nil, let settings = try? await session.api.hubSettings() {
                    cursorRetry = settings.autoBridgeTransientModelErrors
                    followUpDefault = settings.followUpDefault
                }
                cursorRetryError = error.localizedDescription
            }
        }
    }

    private func loadHubInfo() async {
        do {
            let health = try await session.api.health()
            if let hubId = health.hubId {
                registry?.setHubId(hubId, for: session.hubUrl)
            }
            hubInfo = .loaded(health)
        } catch is CancellationError {
            // View dismissed mid-flight; nothing to show.
        } catch {
            hubInfo = .failed(error.localizedDescription)
        }
    }
}

/// Settings home (A-M4e), presented as a sheet off the home toolbar: Hubs
/// (switch / add / sign out), Appearance (theme mode), Language (persist-only
/// until M5), the owner-only Usage/Storage entries, and About (app/protocol
/// versions + hub health).
struct SettingsView: View {
    @State private var model: SettingsModel
    @State private var languagePrefs: LanguagePrefs
    @AppStorage(ReadingPrefs.autoExpandReasoningKey) private var autoExpandReasoning = false
    @State private var confirmSignOut = false
    @State private var copiedDiagnostics = false
    @Environment(AppModel.self) private var appModel
    @Environment(ThemePrefs.self) private var themePrefs
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL

    private let session: HubSession

    init(session: HubSession) {
        _model = State(initialValue: SettingsModel(session: session))
        _languagePrefs = State(initialValue: LanguagePrefs())
        self.session = session
    }

    var body: some View {
        NavigationStack {
            List {
                hubsSection
                appearanceSection
                languageSection
                notificationsSection
                if model.isOwner {
                    followUpSection
                    cursorRetrySection
                    insightsSection
                }
                aboutSection
            }
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") {
                        dismiss()
                    }
                }
            }
            .task {
                model.start(registry: appModel.registry)
                PushCoordinator.shared.refreshStatus()
            }
        }
        // The sheet is its own presentation; re-apply the explicit override
        // so it does not fall back to the system scheme.
        .preferredColorScheme(themePrefs.mode.preferredColorScheme)
    }

    // MARK: - Sections

    /// Every action here except Passkeys leaves Settings: switching or signing
    /// out replaces the home screen (it is keyed by hub), and pairing opens
    /// from home. Passkeys manages the active hub's passkeys in place.
    private var hubsSection: some View {
        Section("Hubs") {
            ForEach(appModel.hubs, id: \.self) { hub in
                let isActive = hub == session.hubUrl
                Button {
                    guard !isActive else { return }
                    dismiss()
                    appModel.switchHub(to: hub)
                } label: {
                    HStack {
                        Text(HubDisplay.host(hub))
                            .foregroundStyle(Color.primary)
                        Spacer()
                        if isActive {
                            Image(systemName: "checkmark")
                                .fontWeight(.semibold)
                        }
                    }
                }
                .accessibilityAddTraits(isActive ? .isSelected : [])
            }
            if session.authManager.cloudflareAccess != nil || session.cloudflareSignInRequired {
                CloudflareSignInButton(
                    hubOrigin: session.hubUrl,
                    title: "Renew Cloudflare Access",
                    allowsManualEntry: true
                ) { credential in
                    try await appModel.applyCloudflareSignIn(for: session, credential: credential)
                    dismiss()
                }
            }
            NavigationLink {
                PasskeysView(session: session)
            } label: {
                detailRow(title: "Passkeys", detail: "Sign in to this hub without the access token")
            }
            .accessibilityIdentifier("settings.passkeys")
            Button("Add Hub…") {
                // Pairing opens from home, where an incoming bind link can
                // close it to make room for the root confirm sheet.
                dismiss()
                appModel.showAddHub = true
            }
            Button("Sign Out…", role: .destructive) {
                confirmSignOut = true
            }
            .confirmationDialog(
                "Sign out of \(HubDisplay.host(session.hubUrl))?",
                isPresented: $confirmSignOut,
                titleVisibility: .visible
            ) {
                Button("Sign Out", role: .destructive) {
                    dismiss()
                    appModel.signOut(hub: session.hubUrl)
                }
            } message: {
                Text("Removes the stored access token for this hub. Pair again to reconnect.")
            }
        }
    }

    /// Hidden on hubs that do not advertise the setting; load and write
    /// errors surface in `cursorRetrySection`, which shares the request.
    @ViewBuilder private var followUpSection: some View {
        if let mode = model.followUpDefault {
            Section {
                Picker("Follow-up default", selection: Binding(
                    get: { mode },
                    set: { value in Task { await model.updateCursorRetry(followUp: value) } }
                )) {
                    Text("Steer").tag(MessageDeliveryMode.steer)
                    Text("Queue").tag(MessageDeliveryMode.queue)
                }
                .disabled(model.cursorRetryPending)
            }
        }
    }

    @ViewBuilder private var cursorRetrySection: some View {
        if let enabled = model.cursorRetry {
            Section {
                Toggle("Automatically retry transient model errors once", isOn: Binding(
                    get: { enabled },
                    set: { value in Task { await model.updateCursorRetry(value) } }
                ))
                .disabled(model.cursorRetryPending)
            } header: { Text(verbatim: "Cursor") }
              footer: {
                  if let error = model.cursorRetryError { Text(error) }
              }
        } else if let error = model.cursorRetryError {
            Section {
                Text(error).foregroundStyle(.secondary)
                Button("Retry") { Task { await model.updateCursorRetry() } }.disabled(model.cursorRetryPending)
            } header: { Text("Automatically retry transient model errors once") }
        }
    }

    private var appearanceSection: some View {
        Section("Appearance") {
            Picker("Theme", selection: themeBinding) {
                ForEach(ThemeMode.allCases, id: \.self) { mode in
                    Text(mode.label).tag(mode)
                }
            }
            Toggle("Auto-expand reasoning", isOn: $autoExpandReasoning)
        }
    }

    private var themeBinding: Binding<ThemeMode> {
        Binding(
            get: { themePrefs.mode },
            set: { themePrefs.setMode($0) }
        )
    }

    private var languageSection: some View {
        Section {
            Picker("App language", selection: languageBinding) {
                ForEach(AppLanguage.allCases, id: \.self) { language in
                    Text(Self.pickerLabel(for: language)).tag(language)
                }
            }
        } header: {
            Text("Language")
        } footer: {
            Text("Applies after the app is relaunched.")
        }
    }

    /// Explicit languages show their native names (package data); the
    /// follow-system row is UI copy localized here (the package stays
    /// language-free).
    private static func pickerLabel(for language: AppLanguage) -> String {
        language == .system ? String(localized: "Follow system") : language.displayName
    }

    /// SwiftUI has no supported in-place locale swap without replumbing every
    /// scene, so an explicit pick writes the standard `AppleLanguages`
    /// override (applied by the OS on next launch) and "Follow system"
    /// removes it — the footer says a relaunch is needed.
    private var languageBinding: Binding<AppLanguage> {
        Binding(
            get: { languagePrefs.language },
            set: { language in
                languagePrefs.setLanguage(language)
                switch language {
                case .system:
                    UserDefaults.standard.removeObject(forKey: "AppleLanguages")
                case .english:
                    UserDefaults.standard.set(["en"], forKey: "AppleLanguages")
                case .simplifiedChinese:
                    UserDefaults.standard.set(["zh-Hans"], forKey: "AppleLanguages")
                case .russian:
                    UserDefaults.standard.set(["ru"], forKey: "AppleLanguages")
                case .japanese:
                    UserDefaults.standard.set(["ja"], forKey: "AppleLanguages")
                }
            }
        )
    }

    /// Push status (P3): permission state, how many paired hubs currently
    /// hold this install's device registration, and a manual re-register
    /// escape hatch (iOS has no background retry queue — the next app start
    /// or token rotation heals registrations too).
    private var notificationsSection: some View {
        let push = PushCoordinator.shared
        return Section {
            LabeledContent("Push notifications", value: permissionLabel(push.authorizationStatus))
            if push.authorizationStatus == .denied {
                Button {
                    if let url = URL(string: UIApplication.openSettingsURLString) {
                        openURL(url)
                    }
                } label: {
                    Text("Enable in system settings…")
                        .font(.callout)
                }
            } else {
                LabeledContent(
                    "Registered hubs",
                    value: "\(push.registeredHubs.count) / \(push.pairedHubs.count)"
                )
                Toggle("Permission requests", isOn: pushPrefBinding(\.permissionRequest))
                Toggle("Input requests", isOn: pushPrefBinding(\.inputRequest))
                Toggle("Ready for input", isOn: pushPrefBinding(\.ready))
                Toggle("Model errors", isOn: pushPrefBinding(\.modelError))
                Button("Re-register push") {
                    PushCoordinator.shared.reregisterAll()
                }
            }
        } header: {
            Text("Notifications")
        } footer: {
            if let problem = push.lastRegistrationProblem {
                Text(problem)
            } else {
                Text("Pushes are end-to-end encrypted; only this device can read them.")
            }
        }
    }

    private func pushPrefBinding(
        _ keyPath: WritableKeyPath<PushNotificationPreferences, Bool>
    ) -> Binding<Bool> {
        Binding(
            get: { PushCoordinator.shared.preferences[keyPath: keyPath] },
            set: { newValue in
                var updated = PushCoordinator.shared.preferences
                updated[keyPath: keyPath] = newValue
                PushCoordinator.shared.updatePreferences(updated)
            }
        )
    }

    private func permissionLabel(_ status: UNAuthorizationStatus) -> String {
        switch status {
        case .authorized, .provisional, .ephemeral:
            String(localized: "Enabled")
        case .denied:
            String(localized: "Denied")
        default:
            String(localized: "Not requested")
        }
    }

    /// Owner-only dashboards — hidden unless the JWT namespace is `default`
    /// (the endpoints 403 for everyone else anyway; this just avoids
    /// dead-end rows).
    private var insightsSection: some View {
        Section("Insights") {
            NavigationLink {
                UsageView(api: session.api)
            } label: {
                detailRow(title: "Usage", detail: "Token usage across agents and models")
            }
            NavigationLink {
                StorageView(api: session.api)
            } label: {
                detailRow(title: "Storage", detail: "Hub database size on disk")
            }
        }
    }

    private var aboutSection: some View {
        Section("About") {
            LabeledContent("App version", value: appVersion)
            LabeledContent("Protocol version", value: String(ProtocolVersion.supported))
            hubRow
            Button {
                let report = DiagnosticsCoordinator.shared.buildReport(
                    appModel: appModel,
                    hubInfo: model.hubInfo
                )
                UIPasteboard.general.string = report
                copiedDiagnostics = true
                Task { @MainActor in
                    try? await Task.sleep(for: .seconds(1.5))
                    copiedDiagnostics = false
                }
            } label: {
                HStack {
                    Text(copiedDiagnostics ? "Diagnostics copied" : "Copy diagnostics")
                    Spacer()
                    Image(systemName: copiedDiagnostics ? "checkmark" : "doc.on.doc")
                        .foregroundStyle(copiedDiagnostics ? Color.green : Color.secondary)
                }
            }
            .accessibilityIdentifier("settings-copy-diagnostics")
            PrivacyPolicyLink()
        }
    }

    private var hubRow: some View {
        VStack(alignment: .leading, spacing: 4) {
            LabeledContent("Hub", value: HubDisplay.host(model.hubUrl))
            Text(model.hubUrl)
                .font(.caption)
                .foregroundStyle(.secondary)
                .textSelection(.enabled)
            switch model.hubInfo {
            case .loading:
                Text("Checking hub…")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            case .loaded(let health):
                Text("Status: \(health.status) · protocol v\(health.protocolVersion, specifier: "%lld")")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            case .failed:
                Button {
                    model.retryHubInfo()
                } label: {
                    Text("Hub unreachable — tap to retry.")
                        .font(.caption)
                        .foregroundStyle(.orange)
                }
                .buttonStyle(.plain)
            }
        }
    }

    private func detailRow(title: LocalizedStringKey, detail: LocalizedStringKey) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title)
            Text(detail)
                .font(.caption)
                .foregroundStyle(.secondary)
        }
    }

    private var appVersion: String {
        let short = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
        return short ?? "—"
    }
}

// MARK: - Shared dashboard states

/// Shared owner-gate/error body for both dashboards (usage + storage).
/// 403 means the hub rejected a non-owner namespace — explain, don't retry.
struct DashboardErrorView: View {
    let isForbidden: Bool
    let message: String?
    let onRetry: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(isForbidden
                ? String(localized: "This dashboard is only available to the hub owner (default namespace).")
                : String(localized: "Could not load this dashboard."))
                .font(.subheadline)
            if !isForbidden, let message, !message.isEmpty {
                Text(message)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            if !isForbidden {
                Button("Retry", action: onRetry)
                    .buttonStyle(.borderedProminent)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(16)
        .background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 12))
    }
}

/// Rounded card container shared by the dashboard screens.
struct DashboardCard<Content: View>: View {
    let title: LocalizedStringKey?
    let content: Content

    init(title: LocalizedStringKey? = nil, @ViewBuilder content: () -> Content) {
        self.title = title
        self.content = content()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let title {
                Text(title)
                    .font(.subheadline.weight(.semibold))
            }
            content
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(16)
        .background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 12))
    }
}
