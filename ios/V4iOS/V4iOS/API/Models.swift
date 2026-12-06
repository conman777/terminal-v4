import Foundation

// Shapes mirror rust/crates/core/src/lib.rs and rust/crates/api/src (serde camelCase).

struct HealthResponse: Decodable, Equatable {
    let status: String
    let apiLevel: Int
    let gitSha: String
    let builtAt: String
}

enum AuthMode: String, Decodable, Equatable {
    case password
    case localTesting = "local-testing"
}

struct AuthModeResponse: Decodable { let mode: AuthMode }

struct TokenPair: Codable, Equatable, Sendable {
    let accessToken: String
    let refreshToken: String
}

struct PublicUser: Decodable, Equatable {
    let id: String
    let username: String
}

/// `AuthResult` from `/api/auth/login`, `/api/auth/local-testing` and `/api/auth/refresh`.
struct AuthResult: Decodable {
    let user: PublicUser
    let tokens: TokenPair
}

struct AuthMe: Decodable, Equatable {
    let id: String
    let username: String
}

struct ServerErrorBody: Decodable { let error: String }

struct ThreadMetadata: Decodable, Equatable {
    let topic: String?
    let pinned: Bool?
    let archived: Bool?
    let projectPath: String?
    let lastActivityAt: String?
}

struct ThreadLifecycle: Decodable, Equatable {
    let requiresAttention: Bool?
    let snoozed: Bool?
    let settled: Bool?
}

/// One row of `GET /api/structured/sessions?view=inventory`.
struct ThreadSummary: Decodable, Identifiable, Equatable {
    let id: String
    let title: String?
    let cwd: String
    let provider: String
    let model: String?
    let runtime: String?
    let status: String?
    let createdAt: String
    let updatedAt: String
    let thread: ThreadMetadata?
    let latestSeq: Int64?
    let threadLifecycle: ThreadLifecycle?

    var displayTitle: String {
        if let topic = thread?.topic?.trimmingCharacters(in: .whitespacesAndNewlines), !topic.isEmpty { return topic }
        if let title = title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty { return title }
        return "New thread"
    }

    var projectName: String {
        let path = thread?.projectPath ?? cwd
        return path.split(separator: "/").last.map(String.init) ?? path
    }

    var isArchived: Bool { thread?.archived == true }
    var isPinned: Bool { thread?.pinned == true }

    var activity: ThreadActivity {
        if threadLifecycle?.requiresAttention == true { return .attention }
        if ThreadActivity.workingStatuses.contains(status ?? "") { return .working }
        return .idle
    }

    var lastActivity: Date? {
        ISO8601.parse(thread?.lastActivityAt ?? updatedAt)
    }
}

enum ThreadActivity: Equatable {
    case working, attention, idle

    static let workingStatuses: Set<String> = ["running", "accepted", "busy", "starting"]

    var label: String {
        switch self {
        case .working: return "Working"
        case .attention: return "Needs you"
        case .idle: return "Idle"
        }
    }
}

/// `GET /api/structured/sessions/{id}`: a full snapshot including the event history.
struct SessionSnapshot: Decodable {
    let id: String
    let title: String?
    let cwd: String
    let provider: String
    let model: String?
    let runtime: String?
    let status: String?
    let thread: ThreadMetadata?
    let events: [StructuredEvent]
}

struct AgentCatalog: Decodable {
    let defaultAgent: String?
    let agents: [Agent]
}

struct Agent: Decodable, Identifiable, Hashable {
    struct Model: Decodable, Identifiable, Hashable {
        let id: String
        let label: String?
        let `default`: Bool?
        var displayName: String { label ?? id }
    }

    struct Capabilities: Decodable, Hashable {
        let structured: Bool?
    }

    let id: String
    let label: String?
    let enabled: Bool?
    let available: Bool?
    let runtime: String?
    let models: [Model]?
    let capabilities: Capabilities?

    var displayName: String { label ?? id }

    /// Matches `isConversationAgent` plus the availability filter in WorkspaceStartView.jsx.
    var canStartConversation: Bool {
        capabilities?.structured == true && runtime != "unavailable" && enabled != false && available == true
    }

    var defaultModel: Model? { models?.first(where: { $0.default == true }) ?? models?.first }
}

struct Project: Decodable, Hashable, Identifiable {
    let path: String
    let name: String
    var id: String { path }
}

struct ProjectScanResponse: Decodable { let projects: [Project] }

struct UserSettingsResponse: Decodable {
    let recentFolders: [String]?
    let pinnedFolders: [String]?
    let sidebarProjects: [Project]?
}

// MARK: Request bodies (the server uses deny_unknown_fields: send only these keys)

struct CreateSessionBody: Encodable {
    let cwd: String
    let provider: String
    let model: String?
}

struct SendMessageBody: Encodable {
    let text: String
    let requestId: String
}

struct ApproveBody: Encodable {
    let approved: Bool
    let approvalId: String?
    let answers: [String: [String]]?
    let forSession: Bool
    var reservationId: String? = nil
    var reservationToken: String? = nil
}

/// `GET .../approval-capability` (Codex only): whether a decision must be reserved first.
struct ApprovalCapability: Decodable {
    let `protocol`: Int
    let mode: String
    let outstanding: Bool
}

/// `POST .../approval-claims/{approvalId}/reserve`.
struct ApprovalReservation: Decodable {
    let status: String
    let approvalId: String?
    let reservationId: String?
    let deliveryToken: String?
}

struct InputBody: Encodable {
    let text: String
}

struct ThreadUpdateBody: Encodable {
    var pinned: Bool?
    var archived: Bool?
}

struct LoginBody: Encodable { let username: String; let password: String }
struct UsernameBody: Encodable { let username: String }
struct RefreshBody: Encodable { let refreshToken: String }

enum ISO8601 {
    private static let fractional: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()
    private static let plain = ISO8601DateFormatter()

    static func parse(_ text: String?) -> Date? {
        guard let text else { return nil }
        return fractional.date(from: text) ?? plain.date(from: text)
    }
}
