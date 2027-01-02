import Foundation

// Wire types of the owner-only usage/storage dashboards
// (`docs/api/client-contract/rest.md#usage--storage-owner-only`;
// `UsageSummaryResponse` / `SqliteStorageUsageResponse` in
// `shared/src/apiTypes.ts`). Both endpoints answer `403` unless the caller's
// namespace is `default` (hub owner).
//
// Token counts are `Int` — 64-bit on every Apple platform, so `range=all`
// totals over a long-lived hub (past 2^31) decode fine.

/// One aggregation bucket (a day / an agent / a model), keyed by ``key``.
public struct UsageSummaryBucket: Codable, Equatable, Sendable {
    /// Day buckets: `YYYY-MM-DD` in the requested timeZone; else agent/model id.
    public var key: String
    public var inputTokens: Int
    public var outputTokens: Int
    public var cacheReadTokens: Int
    public var cacheCreationTokens: Int
    public var totalTokens: Int
    /// Input that missed the cache: `inputTokens - cacheReadTokens`.
    public var uncachedTokens: Int
    public var requests: Int

    public init(
        key: String,
        inputTokens: Int,
        outputTokens: Int,
        cacheReadTokens: Int,
        cacheCreationTokens: Int,
        totalTokens: Int,
        uncachedTokens: Int,
        requests: Int
    ) {
        self.key = key
        self.inputTokens = inputTokens
        self.outputTokens = outputTokens
        self.cacheReadTokens = cacheReadTokens
        self.cacheCreationTokens = cacheCreationTokens
        self.totalTokens = totalTokens
        self.uncachedTokens = uncachedTokens
        self.requests = requests
    }
}

/// Epoch-ms window the summary covers; ``from`` is null for `range=all`.
public struct UsageSummaryRange: Codable, Equatable, Sendable {
    public var from: Int?
    public var to: Int?

    public init(from: Int? = nil, to: Int? = nil) {
        self.from = from
        self.to = to
    }
}

/// Grand totals over the window (bucket counters + distinct ``sessions``).
public struct UsageSummaryTotals: Codable, Equatable, Sendable {
    public var inputTokens: Int
    public var outputTokens: Int
    public var cacheReadTokens: Int
    public var cacheCreationTokens: Int
    public var totalTokens: Int
    public var uncachedTokens: Int
    public var requests: Int
    public var sessions: Int

    public init(
        inputTokens: Int,
        outputTokens: Int,
        cacheReadTokens: Int,
        cacheCreationTokens: Int,
        totalTokens: Int,
        uncachedTokens: Int,
        requests: Int,
        sessions: Int
    ) {
        self.inputTokens = inputTokens
        self.outputTokens = outputTokens
        self.cacheReadTokens = cacheReadTokens
        self.cacheCreationTokens = cacheCreationTokens
        self.totalTokens = totalTokens
        self.uncachedTokens = uncachedTokens
        self.requests = requests
        self.sessions = sessions
    }
}

/// Body of `GET /api/usage/summary?range=7d|30d|all&timeZone=<IANA>`.
///
/// ``daily`` is ascending by key and **sparse** — only days with usage appear.
/// ``byAgent``/``byModel`` are sorted by descending
/// ``UsageSummaryBucket/totalTokens`` (the dashboards show the top 8).
public struct UsageSummaryResponse: Codable, Equatable, Sendable {
    public var range: UsageSummaryRange
    public var totals: UsageSummaryTotals
    public var daily: [UsageSummaryBucket]
    public var byAgent: [UsageSummaryBucket]
    public var byModel: [UsageSummaryBucket]
    public var updatedAt: Int

    public init(
        range: UsageSummaryRange,
        totals: UsageSummaryTotals,
        daily: [UsageSummaryBucket],
        byAgent: [UsageSummaryBucket],
        byModel: [UsageSummaryBucket],
        updatedAt: Int
    ) {
        self.range = range
        self.totals = totals
        self.daily = daily
        self.byAgent = byAgent
        self.byModel = byModel
        self.updatedAt = updatedAt
    }
}

/// Body of `GET /api/storage/sqlite` — hub database file sizes in bytes.
public struct SqliteStorageUsageResponse: Codable, Equatable, Sendable {
    public var path: String
    public var databaseBytes: Int
    public var walBytes: Int
    public var shmBytes: Int
    public var totalBytes: Int

    public init(path: String, databaseBytes: Int, walBytes: Int, shmBytes: Int, totalBytes: Int) {
        self.path = path
        self.databaseBytes = databaseBytes
        self.walBytes = walBytes
        self.shmBytes = shmBytes
        self.totalBytes = totalBytes
    }
}

/// Body of `GET /api/machines/:id/agent-quotas`.
public struct AgentQuotasResponse: Decodable, Sendable {
    public let accounts: [UsageQuotasResponse.Account]
}

/// Live CLI account limits. Percentages use the 0...100 scale independently
/// of token totals, and reset timestamps are Unix milliseconds.
public struct UsageQuotasResponse: Decodable, Sendable {
    public let machines: [Machine]

    public init(machines: [Machine]) {
        self.machines = machines
    }

    public struct Machine: Decodable, Sendable {
        public let machineId: String
        public let machineName: String
        public let supported: Bool
        public let error: String?
        public let accounts: [Account]

        public init(
            machineId: String,
            machineName: String,
            supported: Bool = true,
            error: String? = nil,
            accounts: [Account] = []
        ) {
            self.machineId = machineId
            self.machineName = machineName
            self.supported = supported
            self.error = error
            self.accounts = accounts
        }

        public var visibleAccounts: [Account] {
            accounts.filter { $0.available || $0.status != "unavailable" }
        }
    }

    public struct Account: Decodable, Sendable {
        public let agent: AgentFlavor
        public let available: Bool
        public let status: String
        public let planLabel: String?
        public let creditsLabel: String?
        public let accountLabel: String?
        public let note: String?
        public let buckets: [Bucket]

        public init(
            agent: AgentFlavor,
            available: Bool = true,
            status: String,
            planLabel: String? = nil,
            creditsLabel: String? = nil,
            accountLabel: String? = nil,
            note: String? = nil,
            buckets: [Bucket] = []
        ) {
            self.agent = agent
            self.available = available
            self.status = status
            self.planLabel = planLabel
            self.creditsLabel = creditsLabel
            self.accountLabel = accountLabel
            self.note = note
            self.buckets = buckets
        }
    }

    public struct Bucket: Decodable, Sendable {
        public let id: String
        public let label: String
        public let window: String?
        /// The model or model family the limit belongs to; nil for the whole account.
        public let group: String?
        public let remainingPercent: Double
        public let usedPercent: Double
        public let resetsAt: Double?

        public init(
            id: String,
            label: String,
            window: String? = nil,
            group: String? = nil,
            remainingPercent: Double,
            usedPercent: Double,
            resetsAt: Double? = nil
        ) {
            self.id = id
            self.label = label
            self.window = window
            self.group = group
            self.remainingPercent = remainingPercent
            self.usedPercent = usedPercent
            self.resetsAt = resetsAt
        }

        public var resetDate: Date? {
            guard let resetsAt, resetsAt != 0 else { return nil }
            return Date(timeIntervalSince1970: resetsAt / 1_000)
        }
    }
}
