import Foundation
import HapiClient
import Testing

@Suite("ProjectGroupCollapseStore & ProjectGroupIdentity")
@MainActor
struct ProjectGroupCollapseStoreTests {
    @Test func buildsDistinctKeysPerMachineAndDisambiguatesSameMachineDuplicates() {
        let k1 = ProjectGroupIdentity.groupKey(machineId: "mac", path: "/Users/dev/work/hapi/")
        let k2 = ProjectGroupIdentity.groupKey(machineId: "mac", path: "/Users/dev/oss/hapi")
        let k3 = ProjectGroupIdentity.groupKey(machineId: "linux", path: "/Users/dev/work/hapi")
        let k4 = ProjectGroupIdentity.groupKey(machineId: "mac", path: nil)

        #expect(k1 != k2)
        #expect(k1 != k3)
        #expect(k1 == "mac|/Users/dev/work/hapi")

        let titles = ProjectGroupIdentity.disambiguatedTitles(for: [
            (key: k1, machineId: "mac", path: "/Users/dev/work/hapi/"),
            (key: k2, machineId: "mac", path: "/Users/dev/oss/hapi"),
            (key: k3, machineId: "linux", path: "/Users/dev/work/hapi"),
            (key: k4, machineId: "mac", path: nil),
        ])

        // Same machine duplicate basenames get shortest distinguishing parent suffix.
        #expect(titles[k1] == "work/hapi")
        #expect(titles[k2] == "oss/hapi")
        // Different machine has no collision on that machine, so keeps clean basename.
        #expect(titles[k3] == "hapi")
        #expect(titles[k4] == "Other")
    }

    @Test func persistsCollapsedProjectKeysPerScope() {
        let suite = "hapi.projectCollapse.tests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }

        let store = ProjectGroupCollapseStore(scope: "hub-1", defaults: defaults)
        #expect(!store.isCollapsed("mac|/work/hapi"))

        store.toggle("mac|/work/hapi")
        #expect(store.isCollapsed("mac|/work/hapi"))

        let reloaded = ProjectGroupCollapseStore(scope: "hub-1", defaults: defaults)
        #expect(reloaded.isCollapsed("mac|/work/hapi"))

        reloaded.expand("mac|/work/hapi")
        #expect(!reloaded.isCollapsed("mac|/work/hapi"))

        let reloadedAgain = ProjectGroupCollapseStore(scope: "hub-1", defaults: defaults)
        #expect(!reloadedAgain.isCollapsed("mac|/work/hapi"))
    }
}
