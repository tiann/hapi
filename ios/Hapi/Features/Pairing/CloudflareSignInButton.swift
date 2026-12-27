import AuthenticationServices
import HapiClient
import Observation
import SwiftUI
import UIKit

enum CloudflareSignInFailure: LocalizedError {
    case browserUnavailable, hubChanged, verification

    var errorDescription: String? {
        switch self {
        case .browserUnavailable: String(localized: "Couldn't open Cloudflare sign-in. Try again.")
        case .hubChanged: String(localized: "The hub changed during sign-in. Try again.")
        case .verification: String(localized: "Couldn't reconnect to the hub with Cloudflare. Try again.")
        }
    }
}

enum CloudflareSignInCredential: Sendable {
    case applicationToken(String)
    case managedOAuth(CloudflareAccess)
}

struct CloudflareSignInButton: View {
    let hubOrigin: String
    var title: LocalizedStringKey = "Sign in with Cloudflare"
    var allowsManualEntry = false
    let onCredential: @MainActor (CloudflareSignInCredential) async throws -> Void

    @State private var flow = CloudflareBrowserFlow()
    @State private var showManualEntry = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button {
                flow.start(hubOrigin: hubOrigin, onCredential: onCredential)
            } label: {
                if flow.isRunning {
                    HStack {
                        ProgressView()
                        if flow.isFinishing {
                            Text("Finishing sign-in…")
                        } else {
                            Text("Signing in…")
                        }
                    }
                } else {
                    Label(title, systemImage: "lock.shield")
                }
            }
            .disabled(flow.isRunning)
            .accessibilityIdentifier("cloudflare.signIn")
            if flow.isFinishing {
                Button("Cancel", role: .cancel) { flow.cancel() }
                    .buttonStyle(.borderless)
            }
            if let error = flow.error {
                Label(error, systemImage: "exclamationmark.circle")
                    .font(.footnote)
                    .foregroundStyle(.red)
            }
            if allowsManualEntry {
                Button("Enter token manually") { showManualEntry = true }
                    .buttonStyle(.borderless)
                    .disabled(flow.isRunning)
                    .accessibilityIdentifier("cloudflare.enterTokenManually")
            }
        }
        .sheet(isPresented: $showManualEntry) {
            CloudflareManualRenewalView(onCredential: onCredential)
                .macSheetSizing()
        }
        .onDisappear { flow.cancel() }
    }
}

private struct CloudflareManualRenewalView: View {
    let onCredential: @MainActor (CloudflareSignInCredential) async throws -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var flow = CloudflareBrowserFlow()
    @State private var token = ""

    var body: some View {
        NavigationStack {
            Form {
                SecureField("Cloudflare Access application token", text: $token)
                    .autocorrectionDisabled()
                    .textInputAutocapitalization(.never)
                    .disabled(flow.isRunning)
                if let error = flow.error {
                    Label(error, systemImage: "exclamationmark.circle")
                        .foregroundStyle(.red)
                }
            }
            .navigationTitle("Cloudflare Access")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") {
                        flow.cancel()
                        dismiss()
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button {
                        flow.submitManualToken(token) { candidate in
                            try await onCredential(candidate)
                            dismiss()
                        }
                    } label: {
                        if flow.isRunning {
                            ProgressView()
                        } else {
                            Text("Continue")
                        }
                    }
                    .disabled(flow.isRunning || token.allSatisfy(\.isWhitespace))
                }
            }
        }
        .interactiveDismissDisabled(flow.isRunning)
        .onDisappear { flow.cancel() }
    }
}

@MainActor @Observable
final class CloudflareBrowserFlow: NSObject, ASWebAuthenticationPresentationContextProviding {
    private static let callbackScheme = "run.hapi.app"
    private static let callbackURI = callbackScheme + ":/oauth/callback"

    private(set) var isRunning = false
    private(set) var isFinishing = false
    private(set) var error: String?

    @ObservationIgnored private var task: Task<Void, Never>?
    @ObservationIgnored private var browserCloseTimeout: Task<Void, Never>?
    @ObservationIgnored private var browser: ASWebAuthenticationSession?
    @ObservationIgnored private var window: ASPresentationAnchor?
    @ObservationIgnored private var attemptID: UUID?
    @ObservationIgnored private var oauthCallback: CheckedContinuation<URL, any Error>?

    func start(hubOrigin: String, onCredential: @escaping @MainActor (CloudflareSignInCredential) async throws -> Void) {
        guard let url = URL(string: hubOrigin) else { return }
        start(onCredential: onCredential) { [weak self] id in
            guard let self else { throw CancellationError() }
            let oauth = CloudflareManagedOAuth()
            if try await oauth.isEnabled(for: url) {
                let attempt = try await oauth.prepare(hubURL: url, redirectURI: Self.callbackURI)
                let callback = try await self.receiveOAuthCallback(authorizationURL: attempt.authorizationURL, id: id)
                self.isFinishing = true
                let grant = try await oauth.complete(attempt, callback: callback)
                guard let access = CloudflareAccess(hubURL: url, grant: grant) else {
                    throw CloudflareSignInFailure.verification
                }
                return .managedOAuth(access)
            }
            let client = CloudflareBrowserLogin()
            let attempt = try await client.prepare(hubURL: url)
            try Task.checkCancellation()
            try self.present(attempt.authorizationURL, id: id)
            return .applicationToken(try await client.finish(attempt))
        }
    }

    func submitManualToken(_ rawToken: String, onCredential: @escaping @MainActor (CloudflareSignInCredential) async throws -> Void) {
        let token = rawToken.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !token.isEmpty else { return }
        start(onCredential: onCredential) { _ in .applicationToken(token) }
    }

    func start(
        onCredential: @escaping @MainActor (CloudflareSignInCredential) async throws -> Void,
        fetchCredential: @escaping @MainActor (UUID) async throws -> CloudflareSignInCredential
    ) {
        guard !isRunning else { return }
        let id = UUID()
        attemptID = id
        isRunning = true
        error = nil
        task = Task { [weak self] in
            guard let self else { return }
            defer {
                if self.attemptID == id { self.cancel() }
            }
            do {
                let credential = try await fetchCredential(id)
                try Task.checkCancellation()
                self.browserCloseTimeout?.cancel()
                self.browserCloseTimeout = nil
                self.isFinishing = true
                self.dismissBrowser()
                try await onCredential(credential)
            } catch {
                guard !Task.isCancelled, self.attemptID == id else { return }
                switch error {
                case CloudflareBrowserLogin.Failure.discovery, CloudflareManagedOAuth.Failure.discovery:
                    self.error = String(localized: "Couldn't verify Cloudflare Access for this hub. Check the hub URL and try again.")
                case CloudflareBrowserLogin.Failure.timeout:
                    self.error = String(localized: "Cloudflare sign-in timed out. Try again.")
                case let failure as CloudflareSignInFailure:
                    self.error = failure.localizedDescription
                case CloudflareManagedOAuth.Failure.registration:
                    self.error = String(localized: "Cloudflare couldn’t register this app. Ask your hub administrator to allow \(Self.callbackURI).")
                case let browserError as ASWebAuthenticationSessionError where browserError.code == .canceledLogin:
                    break
                case is KeychainError:
                    self.error = String(localized: "Couldn’t save the Cloudflare credentials. Try again.")
                default:
                    self.error = String(localized: "Couldn't complete Cloudflare sign-in. Try again.")
                }
            }
        }
    }

    private func receiveOAuthCallback(authorizationURL: URL, id: UUID) async throws -> URL {
        try Task.checkCancellation()
        return try await withCheckedThrowingContinuation { continuation in
            oauthCallback = continuation
            do {
                try present(authorizationURL, id: id, callbackScheme: Self.callbackScheme)
            } catch {
                resumeOAuthCallback(with: .failure(error))
            }
        }
    }

    private func resumeOAuthCallback(with result: Result<URL, any Error>) {
        let continuation = oauthCallback
        oauthCallback = nil
        continuation?.resume(with: result)
    }

    private func present(_ url: URL, id: UUID, callbackScheme: String? = nil) throws {
        let window = UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .filter { $0.activationState == .foregroundActive }
            .compactMap { $0.windows.first(where: \.isKeyWindow) }
            .first
        guard let window else { throw CloudflareSignInFailure.browserUnavailable }
        self.window = window
        let session = ASWebAuthenticationSession(url: url, callbackURLScheme: callbackScheme) { [weak self] callback, failure in
            let canceled = (failure as? ASWebAuthenticationSessionError)?.code == .canceledLogin
            Task { @MainActor in
                guard let self, self.attemptID == id, self.browser != nil else { return }
                if callbackScheme != nil {
                    self.browser = nil
                    self.window = nil
                    if let callback {
                        self.resumeOAuthCallback(with: .success(callback))
                    } else {
                        self.resumeOAuthCallback(with: .failure(failure ?? CloudflareManagedOAuth.Failure.callback))
                    }
                } else if canceled {
                    self.browserClosed(for: id)
                } else {
                    self.cancel()
                    self.error = CloudflareSignInFailure.browserUnavailable.localizedDescription
                }
            }
        }
        session.presentationContextProvider = self
        browser = session
        guard session.start() else { throw CloudflareSignInFailure.browserUnavailable }
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        guard let window else { return ASPresentationAnchor() }
        return window
    }

    func browserClosed(for id: UUID, gracePeriod: Duration = .seconds(65)) {
        guard attemptID == id, !isFinishing else { return }
        // iOS reports the browser's Close button as a cancellation even on
        // Cloudflare's success page. The encrypted transfer can still arrive
        // after the browser closes. Allow one full Cloudflare long poll.
        browser = nil
        window = nil
        isFinishing = true
        browserCloseTimeout = Task { [weak self] in
            do { try await Task.sleep(for: gracePeriod) } catch { return }
            guard let self, self.attemptID == id else { return }
            self.cancel()
            self.error = String(localized: "Cloudflare sign-in didn’t reach HAPI. Try again.")
        }
    }

    func cancel() {
        attemptID = nil
        task?.cancel()
        task = nil
        browserCloseTimeout?.cancel()
        browserCloseTimeout = nil
        resumeOAuthCallback(with: .failure(CancellationError()))
        dismissBrowser()
        isRunning = false
        isFinishing = false
    }

    private func dismissBrowser() {
        let session = browser
        browser = nil
        session?.cancel()
        window = nil
    }
}
