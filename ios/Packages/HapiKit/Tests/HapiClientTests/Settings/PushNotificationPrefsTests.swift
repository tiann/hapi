import Foundation
import HapiClient
import HapiProtocol
import Testing

@MainActor
@Suite("PushNotificationPrefs")
struct PushNotificationPrefsTests {
    @Test func defaultsToAllEnabledAndPersistsChanges() throws {
        let suiteName = "PushNotificationPrefsTests-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let first = PushNotificationPrefs(defaults: defaults)
        #expect(first.preferences == .allEnabled)

        let updated = PushNotificationPreferences(
            ready: false,
            permissionRequest: true,
            inputRequest: false,
            modelError: true
        )
        first.setPreferences(updated)

        let reloaded = PushNotificationPrefs(defaults: defaults)
        #expect(reloaded.preferences == updated)
    }

    @Test func fallsBackToAllEnabledOnCorruptDataAndDefaultsMissingKeys() throws {
        let suiteName = "PushNotificationPrefsTests-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }

        defaults.set(Data("not-json".utf8), forKey: PushNotificationPrefs.preferencesKey)
        #expect(PushNotificationPrefs(defaults: defaults).preferences == .allEnabled)

        defaults.set(Data(#"{"ready":false}"#.utf8), forKey: PushNotificationPrefs.preferencesKey)
        #expect(
            PushNotificationPrefs(defaults: defaults).preferences == PushNotificationPreferences(
                ready: false,
                permissionRequest: true,
                inputRequest: true,
                modelError: true
            )
        )
    }
}
