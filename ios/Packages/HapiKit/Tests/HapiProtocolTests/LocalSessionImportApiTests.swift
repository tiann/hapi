import Foundation
import HapiProtocol
import Testing

@Suite("LocalSessionImportApi")
struct LocalSessionImportApiTests {
    @Test func decodesListAndGenericImportResponses() throws {
        let listJSON = """
        {
            "success": true,
            "machineId": "m-1",
            "sessions": [
                {
                    "id": "native-1",
                    "title": "Refactor auth middleware",
                    "lastUserMessage": "Check token expiry",
                    "cwd": "/Users/dev/hapi",
                    "modifiedAt": 1700000000000,
                    "messageCount": 14,
                    "hapiSessionId": "s-existing"
                }
            ]
        }
        """
        let list = try JSONDecoder().decode(LocalSessionsListResponse.self, from: Data(listJSON.utf8))
        #expect(list.success)
        #expect(list.machineId == "m-1")
        let item = try #require(list.sessions?.first)
        #expect(item.displayTitle == "Refactor auth middleware")
        #expect(item.directoryName == "hapi")
        #expect(item.hapiSessionId == "s-existing")

        let importJSON = """
        {
            "success": true,
            "machineId": "m-1",
            "results": [
                {
                    "sessionId": "native-1",
                    "claudeSessionId": "native-1",
                    "hapiSessionId": "s-imported-1",
                    "action": "created",
                    "appended": 14
                }
            ]
        }
        """
        let imported = try JSONDecoder().decode(LocalSessionImportResponse.self, from: Data(importJSON.utf8))
        #expect(imported.success)
        #expect(imported.firstImportedSessionId == "s-imported-1")
        #expect(imported.firstErrorMessage == nil)
    }

    @Test func decodesCodexSyncSessionResponse() throws {
        let codexJSON = """
        {
            "success": true,
            "message": "Codex session imported into a new Hapi session",
            "hapiSessionIds": ["s-codex-99"],
            "syncedCount": 1
        }
        """
        let decoded = try JSONDecoder().decode(LocalSessionImportResponse.self, from: Data(codexJSON.utf8))
        #expect(decoded.success)
        #expect(decoded.firstImportedSessionId == "s-codex-99")
        #expect(LocalSessionSource.codex.importPath == "/api/codex/sync-session")
        #expect(LocalSessionSource.claude.importPath == "/api/claude/import-sessions")
    }
}
