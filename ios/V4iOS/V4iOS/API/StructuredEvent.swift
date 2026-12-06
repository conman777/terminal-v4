import Foundation

/// One `StructuredSessionEvent` (rust/crates/core/src/lib.rs), decoded tolerantly: every variant
/// shares `type` and `seq`, and fields are optional so unknown or newer variants never fail.
struct StructuredEvent: Decodable, Equatable {
    enum Kind: String {
        case sessionStarted = "session_started"
        case sessionEnded = "session_ended"
        case messageStarted = "message_started"
        case messageDelta = "message_delta"
        case messageCompleted = "message_completed"
        case toolStarted = "tool_started"
        case toolOutput = "tool_output"
        case toolCompleted = "tool_completed"
        case approvalRequired = "approval_required"
        case userMessageAccepted = "user_message_accepted"
        case turnStarted = "turn_started"
        case turnCompleted = "turn_completed"
        case approvalDecisionReserved = "approval_decision_reserved"
        case approvalDecisionStarted = "approval_decision_started"
        case approvalDecisionReviewed = "approval_decision_reviewed"
        case approvalResolved = "approval_resolved"
        case contextUsage = "context_usage"
        case compaction
        case commandAccepted = "command_accepted"
        case inputRequired = "input_required"
        case status
        case error
        case rawProviderEvent = "raw_provider_event"
        case unknown
    }

    struct OutsideFolder: Decodable, Equatable {
        let path: String
        let grantable: Bool?
    }

    let type: String
    let seq: Int64
    let ts: Int64?

    let sessionId: String?
    let provider: String?
    let reason: String?
    let messageId: String?
    let turnId: String?
    let role: String?
    /// A string for message events; an array of content blocks for `tool_completed`.
    let content: JSONValue?
    let toolName: String?
    let toolInput: JSONValue?
    let toolCallId: String?
    let output: String?
    let stream: String?
    let result: String?
    let isError: Bool?
    let approvalId: String?
    let description: String?
    let expiresAt: Int64?
    let outsideFolder: OutsideFolder?
    let requestId: String?
    let status: String?
    let approved: Bool?
    let forSession: Bool?
    let usage: JSONValue?
    let message: String?
    let code: String?
    let prompt: String?
    let command: String?

    var kind: Kind { Kind(rawValue: type) ?? .unknown }
    var text: String { content?.stringValue ?? "" }

    init(
        type: String, seq: Int64, ts: Int64? = nil, sessionId: String? = nil, provider: String? = nil,
        reason: String? = nil, messageId: String? = nil, turnId: String? = nil, role: String? = nil,
        content: JSONValue? = nil, toolName: String? = nil, toolInput: JSONValue? = nil,
        toolCallId: String? = nil, output: String? = nil, stream: String? = nil, result: String? = nil,
        isError: Bool? = nil, approvalId: String? = nil, description: String? = nil, expiresAt: Int64? = nil,
        outsideFolder: OutsideFolder? = nil, requestId: String? = nil, status: String? = nil,
        approved: Bool? = nil, forSession: Bool? = nil, usage: JSONValue? = nil, message: String? = nil,
        code: String? = nil, prompt: String? = nil, command: String? = nil
    ) {
        self.type = type; self.seq = seq; self.ts = ts; self.sessionId = sessionId; self.provider = provider
        self.reason = reason; self.messageId = messageId; self.turnId = turnId; self.role = role
        self.content = content; self.toolName = toolName; self.toolInput = toolInput; self.toolCallId = toolCallId
        self.output = output; self.stream = stream; self.result = result; self.isError = isError
        self.approvalId = approvalId; self.description = description; self.expiresAt = expiresAt
        self.outsideFolder = outsideFolder; self.requestId = requestId; self.status = status
        self.approved = approved; self.forSession = forSession; self.usage = usage; self.message = message
        self.code = code; self.prompt = prompt; self.command = command
    }
}

/// A frame on `/api/structured/sessions/{id}/ws` (see `handle_structured_ws` in lib.rs).
enum SocketFrame: Equatable {
    case event(StructuredEvent)
    case heartbeat
    case eventsLost(Int)
    case commandReceipt(requestId: String?)
    case commandRejected(requestId: String?, message: String)
    case ignored

    private struct Envelope: Decodable {
        struct RejectError: Decodable { let code: String?; let message: String? }
        let __terminal_meta: Bool?
        let type: String?
        let event: StructuredEvent?
        let count: Int?
        let requestId: String?
        let error: RejectError?
    }

    static func decode(_ data: Data) -> SocketFrame {
        guard let envelope = try? JSONDecoder().decode(Envelope.self, from: data),
              envelope.__terminal_meta == true else { return .ignored }
        switch envelope.type {
        case "structured_event": return envelope.event.map(SocketFrame.event) ?? .ignored
        case "heartbeat": return .heartbeat
        case "events_lost": return .eventsLost(envelope.count ?? 0)
        case "command_receipt": return .commandReceipt(requestId: envelope.requestId)
        case "command_rejected":
            return .commandRejected(requestId: envelope.requestId, message: envelope.error?.message ?? "The server rejected that command.")
        default: return .ignored
        }
    }
}
