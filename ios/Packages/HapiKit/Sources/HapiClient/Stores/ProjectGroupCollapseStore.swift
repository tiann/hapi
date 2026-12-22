import Foundation
import Observation

/// Pure helpers for building unambiguous `(machine, path)` project group keys
/// and disambiguated titles when two paths on the same machine share a basename
/// (e.g. `/Users/dev/work/hapi` and `/Users/dev/oss/hapi` → `work/hapi`, `oss/hapi`).
public enum ProjectGroupIdentity {
    public static let unknownMachineKey = "__unknown__"
    public static let otherPathKey = "__other__"

    public static func normalizedPath(_ raw: String?) -> String? {
        guard var trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty else { return nil }
        while trimmed.count > 1 && (trimmed.hasSuffix("/") || trimmed.hasSuffix("\\")) {
            trimmed.removeLast()
        }
        return trimmed.isEmpty ? nil : trimmed
    }

    /// Stable grouping key combining machine identity and normalized workspace path
    /// so identical paths on different machines never collide.
    public static func groupKey(machineId: String?, path: String?) -> String {
        let machine = (machineId?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 }
            ?? unknownMachineKey
        let cleanPath = normalizedPath(path) ?? otherPathKey
        return "\(machine)|\(cleanPath)"
    }

    public static func pathComponents(_ path: String) -> [String] {
        path.split(whereSeparator: { $0 == "/" || $0 == "\\" }).map(String.init)
    }

    /// Compute human titles for a set of `(key, machineId, normalizedPath)` groups.
    /// When multiple groups on the same machine share the same basename, appends the
    /// shortest distinguishing parent path prefix (`parent/basename`).
    public static func disambiguatedTitles(
        for groups: [(key: String, machineId: String?, path: String?)],
        otherLabel: String = "Other"
    ) -> [String: String] {
        struct Entry {
            let key: String
            let machineBucket: String
            let components: [String]
        }

        var entries: [Entry] = []
        var titles: [String: String] = [:]

        for group in groups {
            guard let path = normalizedPath(group.path) else {
                titles[group.key] = otherLabel
                continue
            }
            let components = pathComponents(path)
            guard let last = components.last else {
                titles[group.key] = path
                continue
            }
            let machineBucket = (group.machineId?.trimmingCharacters(in: .whitespacesAndNewlines))
                .flatMap { $0.isEmpty ? nil : $0 } ?? unknownMachineKey
            entries.append(Entry(key: group.key, machineBucket: machineBucket, components: components))
            titles[group.key] = last
        }

        // Group by (machineBucket, basename) to find same-machine basename collisions.
        var collisions: [String: [Entry]] = [:]
        for entry in entries {
            guard let base = entry.components.last else { continue }
            let bucketKey = "\(entry.machineBucket)|\(base.lowercased())"
            collisions[bucketKey, default: []].append(entry)
        }

        for (_, group) in collisions where group.count > 1 {
            // Increase suffix depth (2, 3, ...) until each colliding path gets a unique label.
            var depth = 2
            let maxDepth = group.map { $0.components.count }.max() ?? 2
            while depth <= maxDepth {
                let candidates = group.map { entry -> (String, String) in
                    let slice = entry.components.suffix(min(depth, entry.components.count))
                    return (entry.key, slice.joined(separator: "/"))
                }
                let uniqueLabels = Set(candidates.map(\.1))
                if uniqueLabels.count == group.count || depth == maxDepth {
                    for (key, label) in candidates {
                        titles[key] = label
                    }
                    break
                }
                depth += 1
            }
        }

        return titles
    }
}

/// Persisted set of collapsed project section keys (`machineId|path`) in the
/// Home session list, scoped per hub/namespace. Default state is expanded.
@MainActor @Observable
public final class ProjectGroupCollapseStore {
    public private(set) var collapsedKeys: Set<String>

    private let defaults: UserDefaults?
    private let storageKey: String

    public init(scope: String, defaults: UserDefaults? = .standard) {
        self.defaults = defaults
        self.storageKey = "hapi.projectGroupCollapsed.v1.\(scope)"
        let stored = defaults?.stringArray(forKey: storageKey) ?? []
        self.collapsedKeys = Set(stored)
    }

    public func isCollapsed(_ key: String) -> Bool {
        collapsedKeys.contains(key)
    }

    public func toggle(_ key: String) {
        if collapsedKeys.contains(key) {
            collapsedKeys.remove(key)
        } else {
            collapsedKeys.insert(key)
        }
        persist()
    }

    public func expand(_ key: String) {
        guard collapsedKeys.remove(key) != nil else { return }
        persist()
    }

    public func collapse(_ key: String) {
        guard collapsedKeys.insert(key).inserted else { return }
        persist()
    }

    private func persist() {
        guard let defaults else { return }
        if collapsedKeys.isEmpty {
            defaults.removeObject(forKey: storageKey)
        } else {
            defaults.set(Array(collapsedKeys).sorted(), forKey: storageKey)
        }
    }
}
