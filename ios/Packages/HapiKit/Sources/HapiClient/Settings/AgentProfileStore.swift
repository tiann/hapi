import Foundation
import HapiProtocol
import Observation

/// A locally saved agent configuration preset (flavor + model + effort + permission mode)
/// for quick one-tap switching in New Session and Session Settings.
public struct AgentProfile: Identifiable, Codable, Equatable, Sendable {
    public let id: String
    public var name: String
    public var flavor: String
    public var model: String?
    public var effort: String?
    public var permissionMode: PermissionMode?

    public init(
        id: String = UUID().uuidString,
        name: String,
        flavor: String,
        model: String? = nil,
        effort: String? = nil,
        permissionMode: PermissionMode? = nil
    ) {
        self.id = id
        self.name = name
        self.flavor = flavor
        self.model = model
        self.effort = effort
        self.permissionMode = permissionMode
    }

    /// Compact human summary such as `"sonnet · high · default"`.
    public var summaryText: String {
        var parts: [String] = []
        if let model, !model.isEmpty { parts.append(model) }
        if let effort, !effort.isEmpty { parts.append(effort) }
        if let permissionMode { parts.append(permissionMode.rawValue) }
        return parts.joined(separator: " · ")
    }
}

/// App-wide `UserDefaults`-backed store for local agent configuration presets.
@MainActor @Observable
public final class AgentProfileStore {
    public static let shared = AgentProfileStore()
    public static let storageKey = "hapi.agentProfiles.v1"

    public private(set) var profiles: [AgentProfile]

    private let defaults: UserDefaults?

    public init(defaults: UserDefaults? = .standard) {
        self.defaults = defaults
        self.profiles = Self.load(from: defaults)
    }

    public func profiles(forFlavor flavor: String) -> [AgentProfile] {
        profiles.filter { $0.flavor.caseInsensitiveCompare(flavor) == .orderedSame }
    }

    public func save(_ profile: AgentProfile) {
        let trimmed = profile.name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        var normalized = profile
        normalized.name = trimmed
        if let idx = profiles.firstIndex(where: { $0.id == normalized.id }) {
            profiles[idx] = normalized
        } else {
            profiles.append(normalized)
        }
        profiles.sort { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
        persist()
    }

    public func delete(id: String) {
        profiles.removeAll { $0.id == id }
        persist()
    }

    private func persist() {
        guard let defaults else { return }
        if profiles.isEmpty {
            defaults.removeObject(forKey: Self.storageKey)
            return
        }
        if let data = try? JSONEncoder().encode(profiles) {
            defaults.set(data, forKey: Self.storageKey)
        }
    }

    private static func load(from defaults: UserDefaults?) -> [AgentProfile] {
        guard let defaults,
              let data = defaults.data(forKey: storageKey),
              let decoded = try? JSONDecoder().decode([AgentProfile].self, from: data) else {
            return []
        }
        return decoded
    }
}
