import Foundation
import HapiClient
import Testing

@Suite("Hub URL normalization")
struct HubURLNormalizationTests {
    @Test func normalizesToLowercasedOrigin() {
        #expect(HubURLNormalization.normalize(" https://Hub.Example.com/ ") == "https://hub.example.com")
        #expect(HubURLNormalization.normalize("https://hub.example.com/some/path?q=1#f") == "https://hub.example.com")
        #expect(HubURLNormalization.normalize("HTTP://hub.example.com") == "http://hub.example.com")
    }

    @Test func dropsDefaultPortsKeepsCustomOnes() {
        #expect(HubURLNormalization.normalize("https://hub.example.com:443/") == "https://hub.example.com")
        #expect(HubURLNormalization.normalize("http://hub.example.com:80") == "http://hub.example.com")
        #expect(HubURLNormalization.normalize("http://192.168.1.5:8005/") == "http://192.168.1.5:8005")
    }

    @Test func keepsIPv6Brackets() {
        #expect(HubURLNormalization.normalize("http://[::1]:8005/") == "http://[::1]:8005")
    }

    @Test(arguments: ["", "   ", "hub.example.com", "ftp://hub.example.com", "hapicompanion://bind"])
    func rejectsNonHTTPInputs(raw: String) {
        #expect(HubURLNormalization.normalize(raw) == nil)
    }
}

@Suite("HubRegistry")
struct HubRegistryTests {
    private func makeDefaults() throws -> (UserDefaults, String) {
        let suiteName = "HubRegistryTests-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suiteName))
        return (defaults, suiteName)
    }

    @Test func registersInOrderAndActivatesFirst() throws {
        let (defaults, suiteName) = try makeDefaults()
        defer { defaults.removePersistentDomain(forName: suiteName) }
        let registry = HubRegistry(defaults: defaults)

        #expect(registry.register("https://one.test/") == "https://one.test")
        #expect(registry.register("https://two.test") == "https://two.test")
        // Re-registering (differently formatted) is a no-op.
        #expect(registry.register("https://ONE.test") == "https://one.test")

        #expect(registry.hubs == ["https://one.test", "https://two.test"])
        #expect(registry.activeHub == "https://one.test")
    }

    @Test func invalidURLIsRejected() throws {
        let (defaults, suiteName) = try makeDefaults()
        defer { defaults.removePersistentDomain(forName: suiteName) }
        let registry = HubRegistry(defaults: defaults)
        #expect(registry.register("not a url") == nil)
        #expect(registry.hubs.isEmpty)
        #expect(registry.activeHub == nil)
    }

    @Test func switchesAndValidatesActiveHub() throws {
        let (defaults, suiteName) = try makeDefaults()
        defer { defaults.removePersistentDomain(forName: suiteName) }
        let registry = HubRegistry(defaults: defaults)
        registry.register("https://one.test")
        registry.register("https://two.test")

        #expect(registry.setActiveHub("https://two.test/"))
        #expect(registry.activeHub == "https://two.test")
        // Unregistered hubs cannot become active.
        #expect(registry.setActiveHub("https://three.test") == false)
        #expect(registry.activeHub == "https://two.test")
    }

    @Test func removalFallsBackToFirstRemainingHub() throws {
        let (defaults, suiteName) = try makeDefaults()
        defer { defaults.removePersistentDomain(forName: suiteName) }
        let registry = HubRegistry(defaults: defaults)
        registry.register("https://one.test")
        registry.register("https://two.test")
        registry.setActiveHub("https://two.test")

        registry.remove("https://two.test")
        #expect(registry.hubs == ["https://one.test"])
        #expect(registry.activeHub == "https://one.test")

        registry.remove("https://one.test")
        #expect(registry.hubs.isEmpty)
        #expect(registry.activeHub == nil)
    }

    @Test func tracksHubIdsPerPairedHubAndCleansUpOnRemoval() throws {
        let (defaults, suiteName) = try makeDefaults()
        defer { defaults.removePersistentDomain(forName: suiteName) }
        let registry = HubRegistry(defaults: defaults)
        registry.register("https://one.test")
        registry.register("https://two.test")
        registry.register("https://two-lan.test")

        // Unregistered hubs and blank ids are ignored.
        registry.setHubId("hub-unregistered", for: "https://unknown.test")
        registry.setHubId("   ", for: "https://one.test")
        #expect(registry.hubId(for: "https://unknown.test") == nil)
        #expect(registry.hubId(for: "https://one.test") == nil)

        registry.setHubId("hub-1", for: "https://ONE.test/")
        registry.setHubId("hub-2", for: "https://two.test")
        registry.setHubId("hub-2", for: "https://two-lan.test")

        #expect(registry.hubId(for: "https://one.test") == "hub-1")
        #expect(registry.hubUrl(forHubId: "hub-1") == "https://one.test")
        #expect(registry.hubUrls(forHubId: "hub-2") == ["https://two.test", "https://two-lan.test"])

        // When multiple paired URLs share a hubId, the active hub comes first.
        registry.setActiveHub("https://two-lan.test")
        #expect(registry.hubUrls(forHubId: "hub-2") == ["https://two-lan.test", "https://two.test"])
        #expect(registry.hubUrl(forHubId: "hub-2") == "https://two-lan.test")

        registry.remove("https://two-lan.test")
        #expect(registry.hubId(for: "https://two-lan.test") == nil)
        #expect(registry.hubUrls(forHubId: "hub-2") == ["https://two.test"])
    }
}
