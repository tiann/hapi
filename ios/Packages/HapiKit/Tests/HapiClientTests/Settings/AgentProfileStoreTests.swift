import Foundation
import HapiClient
import HapiProtocol
import Testing

@Suite("AgentProfileStore & SessionListOrderPrefs")
@MainActor
struct AgentProfileStoreTests {
    private func makeIsolatedDefaults() -> (UserDefaults, String) {
        let suiteName = "hapi.profiles.tests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        return (defaults, suiteName)
    }

    @Test func savesFiltersReloadsAndDeletesProfiles() {
        let (defaults, suiteName) = makeIsolatedDefaults()
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let store = AgentProfileStore(defaults: defaults)
        let fast = AgentProfile(
            name: "Fast Claude",
            flavor: "claude",
            model: "sonnet",
            effort: "low",
            permissionMode: .default
        )
        let deep = AgentProfile(
            name: "Deep Codex",
            flavor: "codex",
            model: "o3",
            effort: "high",
            permissionMode: .yolo
        )
        store.save(deep)
        store.save(fast)

        #expect(store.profiles.count == 2)
        #expect(store.profiles(forFlavor: "claude") == [fast])
        #expect(store.profiles(forFlavor: "codex") == [deep])
        #expect(fast.summaryText == "sonnet · low · default")

        let reloaded = AgentProfileStore(defaults: defaults)
        #expect(reloaded.profiles == store.profiles)

        reloaded.delete(id: fast.id)
        #expect(reloaded.profiles(forFlavor: "claude").isEmpty)
        #expect(reloaded.profiles(forFlavor: "codex") == [deep])
    }

    @Test func persistsGroupByProjectWithoutAffectingOrder() {
        let (defaults, suiteName) = makeIsolatedDefaults()
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let prefs = SessionListOrderPrefs(defaults: defaults)
        #expect(!prefs.groupByProject)
        prefs.setGroupByProject(true)
        #expect(prefs.groupByProject)
        #expect(prefs.order == SessionListOrder.default)

        let reloaded = SessionListOrderPrefs(defaults: defaults)
        #expect(reloaded.groupByProject)

        reloaded.reset()
        #expect(!reloaded.groupByProject)
    }
}
