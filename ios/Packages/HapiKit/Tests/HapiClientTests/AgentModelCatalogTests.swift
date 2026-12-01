import Foundation
import HapiClient
import HapiProtocol
import Testing

/// Discovered-agent model catalogs: wire decoding, the web option builders
/// (`grokModels.ts`, `piThinkingLevelOptions.ts`, `cursorCliSku.ts`) and
/// the create-form reconciliation.
@Suite("Agent model catalogs")
struct AgentModelCatalogTests {
    private func decode(_ json: String) throws -> AgentModelsResponse {
        try HapiJSON.decoder.decode(AgentModelsResponse.self, from: Data(json.utf8))
    }

    @Test func decodesTheUnionOfPerFlavorShapes() throws {
        let response = try decode("""
        {"success":true,"currentModelId":"grok-4","autoPermissionModeSupported":false,
         "availableModels":[
           {"modelId":"grok-4","name":"Grok 4","reasoningEfforts":[{"value":"high","name":"High","isDefault":true}]},
           {"modelId":"m","provider":"anthropic","reasoning":true,"thinkingLevelMap":{"off":null,"max":"max"}}
         ]}
        """)
        #expect(response.currentModelId == "grok-4")
        #expect(response.autoPermissionModeSupported == false)
        let pi = try #require(response.availableModels?.last)
        #expect(pi.thinkingLevelMap?["off"] == .some(nil))
        #expect(pi.thinkingLevelMap?["max"] == .some("max"))
        #expect(response.availableModels?.first?.reasoningEfforts == [AgentReasoningEffortOption(value: "high", name: "High")])
    }

    @Test func scopesFollowTheWebAgentDescriptors() {
        #expect(AgentModelCatalog.scope(for: .agy) == .machine)
        #expect(AgentModelCatalog.scope(for: .pi) == .machine)
        #expect(AgentModelCatalog.scope(for: .grok) == .directory)
        #expect(AgentModelCatalog.scope(for: .opencode) == .directory)
        #expect(AgentModelCatalog.scope(for: .claude) == nil)
        #expect(AgentModelCatalog.scope(for: .codex) == nil)
        #expect(AgentModelCatalog.scope(for: .gemini) == nil)
    }

    @Test func newSessionRowsPerFlavor() throws {
        let copilot = AgentModelsResponse(success: true, availableModels: [
            AgentModelSummary(modelId: "auto", name: "Auto"),
            AgentModelSummary(modelId: "gpt-5", name: "GPT-5"),
            AgentModelSummary(modelId: "gpt-5", name: "dupe"),
        ])
        #expect(AgentModelCatalog.newSessionModelOptions(flavor: .copilot, response: copilot) == [
            NewSessionOption(value: "auto", label: "Auto"),
            NewSessionOption(value: "gpt-5", label: "GPT-5"),
        ])

        let kimi = AgentModelsResponse(success: true, availableModels: [
            AgentModelSummary(modelId: "glm", name: "GLM-5", provider: "TheHive"),
            AgentModelSummary(modelId: "k2"),
        ])
        #expect(AgentModelCatalog.newSessionModelOptions(flavor: .kimi, response: kimi).map(\.label)
            == ["Default", "TheHive — GLM-5", "k2"])

        let pi = AgentModelsResponse(success: true, availableModels: [
            AgentModelSummary(modelId: "sonnet", name: "Sonnet", provider: "anthropic"),
        ])
        #expect(AgentModelCatalog.newSessionModelOptions(flavor: .pi, response: pi).last
            == NewSessionOption(value: "anthropic/sonnet", label: "anthropic — Sonnet"))

        let opencode = AgentModelsResponse(success: true, availableModels: [
            AgentModelSummary(modelId: "openai/gpt-5", name: "GPT-5"),
            AgentModelSummary(modelId: "openai/o3"),
        ], currentModelId: "openai/o3")
        #expect(AgentModelCatalog.newSessionModelOptions(flavor: .opencode, response: opencode).map(\.label)
            == ["Default", "GPT-5", "openai/o3 (default)"])

        let cursor = AgentModelsResponse(success: true, availableModels: [
            AgentModelSummary(modelId: "auto"),
            AgentModelSummary(modelId: "composer-2.5[fast=true]"),
            AgentModelSummary(modelId: "composer-2.5"),
            AgentModelSummary(modelId: "gpt-5.5-high-fast"),
        ])
        #expect(AgentModelCatalog.newSessionModelOptions(flavor: .cursor, response: cursor).map(\.value)
            == ["auto", "composer-2.5[fast=true]", "composer-2.5"])
    }

    @Test func grokEffortsFollowTheEffectiveModel() {
        let response = AgentModelsResponse(success: true, availableModels: [
            AgentModelSummary(modelId: "grok-4", reasoningEfforts: [AgentReasoningEffortOption(value: "xhigh", name: "Extra")]),
            AgentModelSummary(modelId: "grok-mini"),
        ], currentModelId: "grok-4")
        #expect(AgentModelCatalog.grokEffortOptions(response: response, model: "auto").map(\.value) == ["auto", "xhigh"])
        #expect(AgentModelCatalog.grokEffortOptions(response: response, model: "grok-mini").map(\.value)
            == ["auto", "low", "medium", "high"])
        #expect(AgentModelCatalog.grokEffortOptions(response: nil, model: "auto").count == 4)
    }

    @Test func piThinkingLevelsHonorTheMap() {
        #expect(AgentModelCatalog.piThinkingLevels(map: nil) == ["off", "minimal", "low", "medium", "high"])
        #expect(AgentModelCatalog.piThinkingLevels(map: ["off": nil, "xhigh": "xhigh", "max": nil])
            == ["minimal", "low", "medium", "high", "xhigh"])

        let response = AgentModelsResponse(success: true, availableModels: [
            AgentModelSummary(modelId: "plain", provider: "p", reasoning: false),
            AgentModelSummary(modelId: "deep", provider: "p", reasoning: true, thinkingLevelMap: ["max": "max"]),
        ])
        #expect(AgentModelCatalog.piEffortOptions(response: response, model: "p/plain") == nil)
        #expect(AgentModelCatalog.piEffortOptions(response: response, model: "p/deep")?.map(\.value)
            == ["auto", "off", "minimal", "low", "medium", "high", "max"])
        #expect(AgentModelCatalog.piEffortOptions(response: response, model: "p/deep")?.last?.label == "Max")
    }

    @Test func opencodeVariantsFollowTheEffectiveModel() {
        let response = AgentModelsResponse(success: true, currentModelId: "openai/gpt-5")
        let variants = ["openai/gpt-5": ["minimal", "high"], "local/llama": []]
        #expect(AgentModelCatalog.opencodeReasoningEffortOptions(variants: variants, response: response, model: "auto")?
            .map(\.value) == ["default", "minimal", "high"])
        #expect(AgentModelCatalog.opencodeReasoningEffortOptions(variants: variants, response: response, model: "local/llama") == nil)
        // Unknown variants: the static levels.
        #expect(AgentModelCatalog.opencodeReasoningEffortOptions(variants: nil, response: response, model: "auto")?
            .map(\.value) == ["default", "low", "medium", "high", "max"])
    }

    @Test func reconciliationResetsWhatTheCatalogNoLongerOffers() {
        let grok = AgentModelsResponse(success: true, availableModels: [
            AgentModelSummary(modelId: "grok-4", reasoningEfforts: [AgentReasoningEffortOption(value: "high")]),
        ])
        let stale = NewSessionLogic.reconcileAgentModelSelections(
            NewSessionForm(agent: .grok, model: "grok-3", effort: "high"),
            response: grok,
            variants: nil
        )
        #expect(stale.model == "auto")
        #expect(stale.effort == "high", "the static fallback still offers high")
        let kept = NewSessionLogic.reconcileAgentModelSelections(
            NewSessionForm(agent: .grok, model: "grok-4", effort: "low"),
            response: grok,
            variants: nil
        )
        #expect(kept.model == "grok-4")
        #expect(kept.effort == "auto", "grok-4 only advertises high")

        let opencode = NewSessionLogic.reconcileAgentModelSelections(
            NewSessionForm(agent: .opencode, model: "openai/gpt-5", modelReasoningEffort: "max"),
            response: AgentModelsResponse(success: true, availableModels: [AgentModelSummary(modelId: "openai/gpt-5")]),
            variants: ["openai/gpt-5": ["high"]]
        )
        #expect(opencode.model == "openai/gpt-5")
        #expect(opencode.modelReasoningEffort == "default")

        // Flavors without a discovered catalog are left alone.
        let claude = NewSessionForm(agent: .claude, model: "opus")
        #expect(NewSessionLogic.reconcileAgentModelSelections(
            claude, response: AgentModelsResponse(success: true), variants: nil
        ) == claude)
    }
}

@Suite("Agent model catalogs in session settings")
struct AgentSessionConfigTests {
    private func detail(
        flavor: String,
        model: String? = nil,
        effort: String? = nil,
        modelReasoningEffort: String? = nil,
        active: Bool = true,
        piSelectedModel: PiModelReference? = nil
    ) -> Session {
        Session(
            id: "s1", namespace: "default", seq: 1, createdAt: 1, updatedAt: 1,
            active: active, activeAt: 1,
            metadata: SessionMetadata(path: "/repo", host: "box", flavor: flavor, piSelectedModel: piSelectedModel),
            metadataVersion: 1, agentState: nil, agentStateVersion: 1, thinking: false, thinkingAt: 0,
            model: model, modelReasoningEffort: modelReasoningEffort, effort: effort
        )
    }

    @Test func rowsPerFlavorKeepAnUnlistedCurrentModelVisible() {
        let response = AgentModelsResponse(success: true, availableModels: [
            AgentModelSummary(modelId: "a", name: "A"),
            AgentModelSummary(modelId: "b"),
        ], currentModelId: "b")
        #expect(AgentModelCatalog.sessionModelOptions(flavor: .grok, response: response, currentModel: "old")
            == [CatalogOption(value: nil, label: "Default"), CatalogOption(value: "old", label: "old"),
                CatalogOption(value: "a", label: "A"), CatalogOption(value: "b", label: "b")])
        #expect(AgentModelCatalog.sessionModelOptions(flavor: .opencode, response: response, currentModel: "b").map(\.value)
            == ["a", "b"])
        #expect(AgentModelCatalog.sessionModelOptions(flavor: .dsh, response: AgentModelsResponse(success: true), currentModel: nil)
            .isEmpty)
        #expect(AgentModelCatalog.sessionModelOptions(flavor: .cursor, response: response, currentModel: "auto").first
            == CatalogOption(value: "auto", label: "Auto"))
        #expect(AgentModelCatalog.sessionCurrentModel(flavor: .cursor, response: response, sessionModel: "default[]", piSelectedModel: nil)
            == "auto")
        #expect(AgentModelCatalog.sessionCurrentModel(flavor: .opencode, response: response, sessionModel: nil, piSelectedModel: nil)
            == "b")
    }

    @Test func cursorBasesWithSeveralVariantsBecomeGroupsOfExactIds() {
        let response = AgentModelsResponse(success: true, availableModels: [
            AgentModelSummary(modelId: "composer-2.5", name: "Composer 2.5"),
            AgentModelSummary(modelId: "gpt-5.5", name: "GPT-5.5"),
            AgentModelSummary(modelId: "opus[fast=true]"),
            AgentModelSummary(modelId: "opus[]"),
            AgentModelSummary(modelId: "grok-4.6"),
            // No CLI SKUs: a bare ACP row must not hide the advertised wire variants.
            AgentModelSummary(modelId: "sonnet", name: "Sonnet"),
            AgentModelSummary(modelId: "sonnet[fast=true]"),
            AgentModelSummary(modelId: "sonnet[fast=false]"),
            // Only the base SKU in the CLI catalog: the wire variants still stand.
            AgentModelSummary(modelId: "glm-5", name: "GLM 5"),
            AgentModelSummary(modelId: "glm-5[fast=true]"),
            AgentModelSummary(modelId: "glm-5[fast=false]"),
            // A cached SKU whose params no advertised wire has can't stand in for one.
            AgentModelSummary(modelId: "gpt-6[reasoning=medium,fast=false]"),
            // A matching SKU stands in for its wire; the other wire stays.
            AgentModelSummary(modelId: "kimi[fast=true]"),
            AgentModelSummary(modelId: "kimi[fast=false]"),
        ], cliModelSkus: [
            AgentModelSummary(modelId: "auto", name: "Auto"),
            AgentModelSummary(modelId: "composer-2.5"),
            AgentModelSummary(modelId: "gpt-5.5-high-fast", name: "GPT-5.5 High Fast"),
            AgentModelSummary(modelId: "cursor-grok-4.6-high"),
            AgentModelSummary(modelId: "unlisted-high"),
            AgentModelSummary(modelId: "glm-5"),
            AgentModelSummary(modelId: "gpt-6-high-fast"),
            AgentModelSummary(modelId: "kimi-fast", name: "Kimi Fast"),
        ])
        let options = AgentModelCatalog.sessionModelOptions(flavor: .cursor, response: response, currentModel: "gpt-5.5-high-fast")
        #expect(options == [
            CatalogOption(value: "auto", label: "Auto"),
            // One variant: the row applies that exact id.
            CatalogOption(value: "composer-2.5", label: "Composer 2.5"),
            // Several: a group, whose own value is never selectable.
            CatalogOption(value: "gpt-5.5", label: "GPT-5.5", variants: [
                CatalogOption(value: "gpt-5.5", label: "GPT-5.5"),
                CatalogOption(value: "gpt-5.5-high-fast", label: "GPT-5.5 High Fast"),
            ]),
            CatalogOption(value: "opus", label: "opus", variants: [
                CatalogOption(value: "opus[fast=true]", label: "fast=true"),
                CatalogOption(value: "opus[]", label: "opus[]"),
            ]),
            CatalogOption(value: "grok-4.6", label: "grok-4.6", variants: [
                CatalogOption(value: "grok-4.6", label: "grok-4.6"),
                CatalogOption(value: "cursor-grok-4.6-high", label: "cursor-grok-4.6-high"),
            ]),
            CatalogOption(value: "sonnet", label: "Sonnet", variants: [
                CatalogOption(value: "sonnet[fast=true]", label: "fast=true"),
                CatalogOption(value: "sonnet[fast=false]", label: "fast=false"),
            ]),
            CatalogOption(value: "glm-5", label: "GLM 5", variants: [
                CatalogOption(value: "glm-5[fast=true]", label: "fast=true"),
                CatalogOption(value: "glm-5[fast=false]", label: "fast=false"),
            ]),
            CatalogOption(value: "gpt-6[reasoning=medium,fast=false]", label: "gpt-6[reasoning=medium,fast=false]"),
            CatalogOption(value: "kimi", label: "kimi", variants: [
                CatalogOption(value: "kimi-fast", label: "Kimi Fast"),
                CatalogOption(value: "kimi[fast=false]", label: "fast=false"),
            ]),
        ])
        #expect(options.selectable.map(\.value) == [
            "auto", "composer-2.5", "gpt-5.5", "gpt-5.5-high-fast", "opus[fast=true]", "opus[]",
            "grok-4.6", "cursor-grok-4.6-high", "sonnet[fast=true]", "sonnet[fast=false]",
            "glm-5[fast=true]", "glm-5[fast=false]", "gpt-6[reasoning=medium,fast=false]", "kimi-fast",
            "kimi[fast=false]",
        ])
    }

    @Test func cursorSkuReplacesAWireOnlyWhenItsParamsAreEquivalent() {
        let response = AgentModelsResponse(success: true, availableModels: [
            // The SKU can't express context=272k: "GPT-5.5 1M" would apply 272k.
            AgentModelSummary(modelId: "gpt-5.5[context=272k,reasoning=medium,fast=false]", name: "gpt-5.5"),
            // The CLI wire resolver needs the exact base, so `cursor-grok-4.6-high` fails here.
            AgentModelSummary(modelId: "grok-4.6[effort=high]"),
            // The wire has no effort control for `-high` to set.
            AgentModelSummary(modelId: "qwen-3[fast=false]"),
        ], cliModelSkus: [
            AgentModelSummary(modelId: "gpt-5.5-high-fast", name: "GPT-5.5 High Fast"),
            AgentModelSummary(modelId: "gpt-5.5-low", name: "GPT-5.5 1M Low"),
            AgentModelSummary(modelId: "gpt-5.5-medium", name: "GPT-5.5 1M"),
            AgentModelSummary(modelId: "gpt-5.5-high", name: "GPT-5.5 High"),
            AgentModelSummary(modelId: "cursor-grok-4.6-high", name: "Cursor Grok 4.6"),
            AgentModelSummary(modelId: "qwen-3-high", name: "Qwen 3 High"),
        ])
        #expect(AgentModelCatalog.sessionModelOptions(flavor: .cursor, response: response, currentModel: nil) == [
            CatalogOption(value: "auto", label: "Auto"),
            CatalogOption(value: "gpt-5.5[context=272k,reasoning=medium,fast=false]", label: "gpt-5.5"),
            CatalogOption(value: "grok-4.6[effort=high]", label: "grok-4.6[effort=high]"),
            CatalogOption(value: "qwen-3[fast=false]", label: "qwen-3[fast=false]"),
        ])
    }

    @Test func discoveredFlavorsStayHiddenUntilLoadedAndWhileInactive() {
        let idle = buildSessionConfigState(detail: detail(flavor: "kimi"), summary: nil, codexModels: .idle)
        #expect(idle.modelOptions == nil)
        let loading = buildSessionConfigState(detail: detail(flavor: "kimi"), summary: nil, codexModels: .idle,
                                              agentModels: .loading)
        #expect(loading.modelOptionsLoading)
        let failed = buildSessionConfigState(detail: detail(flavor: "kimi"), summary: nil, codexModels: .idle,
                                             agentModels: .failed)
        #expect(failed.modelLoadFailed)
        let inactive = buildSessionConfigState(detail: detail(flavor: "kimi", active: false), summary: nil,
                                               codexModels: .idle, agentModels: .failed)
        #expect(inactive.modelOptions == nil && !inactive.modelLoadFailed)
    }

    @Test func grokAndOpencodeEffortsComeFromTheirOptionRoutes() {
        let grok = buildSessionConfigState(
            detail: detail(flavor: "grok", effort: "high"), summary: nil, codexModels: .idle,
            agentModels: .loaded(AgentModelsResponse(success: true)),
            agentEfforts: ReasoningEffortOptionsResponse(success: true, options: [AgentReasoningEffortOption(value: "high", name: "High")])
        )
        #expect(grok.effort == "high")
        #expect(grok.effortOptions == [CatalogOption(value: nil, label: "Default"), CatalogOption(value: "high", label: "High")])

        let stale = ReasoningEffortOptionsResponse(success: true, options: [AgentReasoningEffortOption(value: "max")],
                                                   currentModelId: "old", targetModelId: "new")
        let opencode = buildSessionConfigState(
            detail: detail(flavor: "opencode", model: "new", modelReasoningEffort: "low"), summary: nil,
            codexModels: .idle, agentModels: .loaded(AgentModelsResponse(success: true)), agentEfforts: stale
        )
        #expect(opencode.effortOptions == [], "options for another model stay hidden")
        var settled = stale
        settled.currentModelId = "new"
        let ready = buildSessionConfigState(
            detail: detail(flavor: "opencode", model: "new", modelReasoningEffort: "low"), summary: nil,
            codexModels: .idle, agentModels: .loaded(AgentModelsResponse(success: true)), agentEfforts: settled
        )
        #expect(ready.effortOptions?.map(\.value) == [nil, "low", "max"])
    }

    @Test func piResolvesTheProviderAndItsThinkingLevels() {
        let response = AgentModelsResponse(success: true, availableModels: [
            AgentModelSummary(modelId: "m", name: "M", provider: "a", reasoning: true, thinkingLevelMap: ["off": nil]),
            AgentModelSummary(modelId: "m", name: "M", provider: "b", reasoning: false),
        ])
        let fromMetadata = buildSessionConfigState(
            detail: detail(flavor: "pi", model: "m", effort: "low", piSelectedModel: PiModelReference(provider: "b", modelId: "m")),
            summary: nil, codexModels: .idle, agentModels: .loaded(response)
        )
        #expect(fromMetadata.model == "b/m")
        #expect(fromMetadata.modelOptions?.map(\.value) == ["a/m", "b/m"])
        #expect(fromMetadata.effortOptions == nil, "b/m has no thinking levels")

        let fromBareId = buildSessionConfigState(
            detail: detail(flavor: "pi", model: "m", effort: "low"),
            summary: nil, codexModels: .idle, agentModels: .loaded(response)
        )
        #expect(fromBareId.model == "a/m")
        #expect(fromBareId.effortOptions?.map(\.value) == ["minimal", "low", "medium", "high"])
    }
}

@Suite("Agent model endpoints")
struct AgentModelEndpointTests {
    @Test func machineAndSessionRoutesCarryFlavorAndCwd() async throws {
        let performer = RecordingPerformer()
        let api = try makeStoreAPIClient(performer: performer)
        await performer.enqueue(json: #"{"success":true,"availableModels":[{"modelId":"m"}]}"#)
        let machine = try await api.machineAgentModels(machineId: "mach 1", flavor: .kimi, cwd: "/repo dir")
        #expect(machine.availableModels?.first?.modelId == "m")
        await performer.enqueue(json: #"{"success":true,"variants":{"a/b":["high"]}}"#)
        let variants = try await api.machineOpencodeModelVariants(machineId: "m1", cwd: "/repo")
        #expect(variants.variants?["a/b"] == ["high"])
        await performer.enqueue(json: #"{"success":true}"#)
        _ = try await api.sessionAgentModels(sessionId: "s1", flavor: .dsh)
        await performer.enqueue(json: #"{"success":true,"options":[{"value":"low"}],"currentModelId":"x"}"#)
        let efforts = try await api.sessionReasoningEffortOptions(sessionId: "s1", flavor: .grok)
        #expect(efforts.options?.first?.value == "low")

        let urls = await performer.requests.compactMap { $0.url }
        #expect(urls.map(\.path) == [
            "/api/machines/mach 1/kimi-models",
            "/api/machines/m1/opencode-model-variants",
            "/api/sessions/s1/dsh-models",
            "/api/sessions/s1/grok-reasoning-effort-options",
        ])
        #expect(urls.first.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false)?.queryItems }
            == [URLQueryItem(name: "cwd", value: "/repo dir")])
    }
}
