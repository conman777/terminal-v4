import Foundation

struct ToolActivity: Equatable, Identifiable {
    let id: String
    let toolName: String
    let toolInput: JSONValue?
    let toolCallId: String?
    let turnId: String?
    var output: String = ""
    var result: String?
    var isError: Bool = false
    var isRunning: Bool
}

struct QuestionOption: Equatable, Hashable {
    let label: String
    let value: String
    let description: String?
}

struct AgentQuestion: Equatable, Identifiable {
    let id: String
    let question: String
    let header: String?
    let multiSelect: Bool
    let options: [QuestionOption]
}

struct PendingApproval: Equatable, Identifiable {
    enum Kind: Equatable { case tool, questions([AgentQuestion]), input(prompt: String) }

    let kind: Kind
    let approvalId: String?
    let turnId: String?
    let toolName: String
    let toolInput: JSONValue?
    let description: String
    let outsideFolder: String?
    let seq: Int64

    var id: String { approvalId ?? "seq-\(seq)" }
}

struct ConversationItem: Equatable, Identifiable {
    enum Kind: Equatable {
        case user(String, pending: Bool)
        case assistant(String, streaming: Bool)
        /// Reasoning or plan text from the agent.
        case work(role: String, text: String, streaming: Bool)
        case tool(ToolActivity)
        case error(String)
    }

    let id: String
    var kind: Kind
    var messageId: String?
    var turnId: String?
    var requestId: String?
}

enum IngestResult: Equatable { case applied, duplicate, gap }

/// The conversation as a value, built only by replaying structured events. Mirrors `processEvent`
/// in frontend/src/hooks/useStructuredSession.js so the phone shows what the web app shows.
struct Conversation: Equatable {
    private(set) var items: [ConversationItem] = []
    private(set) var liveTools: [ToolActivity] = []
    private(set) var pendingApproval: PendingApproval?
    private(set) var approvalQueue: [PendingApproval] = []
    private(set) var isWorking = false
    private(set) var lastSeq: Int64 = 0
    private(set) var status: String?
    private(set) var contextUsage: JSONValue?
    private var activeTurnId: String?

    static let workRoles: Set<String> = ["reasoning", "plan"]

    /// Applies one event in sequence order. Positive sequences must be contiguous; a jump means
    /// events were missed and the caller should reload from a snapshot.
    @discardableResult
    mutating func ingest(_ event: StructuredEvent) -> IngestResult {
        if event.seq > 0 {
            if event.seq <= lastSeq { return .duplicate }
            if lastSeq > 0 && event.seq > lastSeq + 1 { return .gap }
            lastSeq = event.seq
        }
        apply(event)
        return .applied
    }

    mutating func ingest(_ events: [StructuredEvent]) -> IngestResult {
        for event in events where ingest(event) == .gap { return .gap }
        return .applied
    }

    /// Shows a just-sent message right away; `user_message_accepted` replaces it.
    mutating func addPendingUserMessage(_ text: String, requestId: String) {
        items.append(ConversationItem(id: "pending-\(requestId)", kind: .user(text, pending: true), requestId: requestId))
    }

    mutating func dropPendingUserMessage(requestId: String) {
        items.removeAll { $0.requestId == requestId && $0.isPending }
    }

    /// Clears an approval the server accepted. Codex waits for `approval_resolved` instead, as on the web.
    mutating func resolveLocally(_ approval: PendingApproval) {
        if pendingApproval?.id == approval.id {
            pendingApproval = approvalQueue.isEmpty ? nil : approvalQueue.removeFirst()
        } else {
            approvalQueue.removeAll { $0.id == approval.id }
        }
    }

    // MARK: Reducer

    private mutating func apply(_ event: StructuredEvent) {
        switch event.kind {
        case .sessionStarted, .userMessageAccepted, .turnStarted:
            isWorking = true
        default: break
        }

        switch event.kind {
        case .sessionEnded:
            isWorking = false
            activeTurnId = nil
            pendingApproval = nil
            approvalQueue = []
            liveTools = []
        case .userMessageAccepted:
            if let turnId = event.turnId { activeTurnId = turnId }
            mergeUserMessage(event.text, messageId: event.messageId, requestId: event.requestId, turnId: event.turnId, seq: event.seq)
        case .turnStarted:
            activeTurnId = event.turnId
        case .turnCompleted:
            if let turnId = event.turnId {
                for index in items.indices where items[index].turnId == turnId { items[index].finishStreaming() }
            }
            if activeTurnId == nil || activeTurnId == event.turnId {
                activeTurnId = nil
                isWorking = false
                liveTools = []
                if pendingApproval?.turnId == event.turnId && event.turnId != nil {
                    pendingApproval = nil
                }
                approvalQueue.removeAll { $0.turnId == event.turnId }
                if pendingApproval == nil, !approvalQueue.isEmpty { pendingApproval = approvalQueue.removeFirst() }
            }
        case .messageStarted:
            isWorking = true
            if event.role == "assistant", let messageId = event.messageId,
               !items.contains(where: { $0.messageId == messageId }) {
                items.append(ConversationItem(id: "m-\(messageId)", kind: .assistant("", streaming: true), messageId: messageId, turnId: event.turnId))
            }
        case .messageDelta:
            applyDelta(event)
        case .messageCompleted:
            applyCompleted(event)
        case .toolStarted:
            let tool = ToolActivity(
                id: event.toolCallId ?? "tool-\(event.seq)", toolName: event.toolName ?? "tool",
                toolInput: event.toolInput, toolCallId: event.toolCallId, turnId: event.turnId, isRunning: true)
            if let callId = event.toolCallId { liveTools.removeAll { $0.toolCallId == callId } }
            liveTools.append(tool)
        case .toolOutput:
            if let index = liveToolIndex(for: event) { liveTools[index].output += event.output ?? "" }
        case .toolCompleted:
            let index = liveToolIndex(for: event)
            var tool = index.map { liveTools[$0] } ?? ToolActivity(
                id: event.toolCallId ?? "tool-\(event.seq)", toolName: event.toolName ?? "tool",
                toolInput: nil, toolCallId: event.toolCallId, turnId: event.turnId, isRunning: false)
            if let index { liveTools.remove(at: index) }
            if let callId = event.toolCallId, items.contains(where: { $0.toolCallId == callId }) { break }
            tool.result = event.result
            tool.isError = event.isError ?? false
            tool.isRunning = false
            items.append(ConversationItem(id: "t-\(tool.id)-\(event.seq)", kind: .tool(tool), turnId: event.turnId ?? tool.turnId))
        case .approvalRequired:
            enqueue(Conversation.approval(from: event))
        case .inputRequired:
            enqueue(PendingApproval(
                kind: .input(prompt: event.prompt ?? ""), approvalId: nil, turnId: nil, toolName: "input",
                toolInput: nil, description: event.prompt ?? "The agent needs input.", outsideFolder: nil, seq: event.seq))
        case .approvalResolved, .approvalDecisionReviewed:
            if event.kind == .approvalResolved, event.approved == false, event.reason == "Approval expired" {
                let name = pendingApproval?.approvalId == event.approvalId ? (pendingApproval?.toolName ?? "") : ""
                let label = name.isEmpty ? "" : "\(name) "
                items.append(ConversationItem(id: "e-\(event.seq)", kind: .error("The \(label)approval expired before anyone answered it. Ask again if it is still needed.")))
            }
            if let approvalId = event.approvalId {
                if pendingApproval?.approvalId == approvalId {
                    pendingApproval = approvalQueue.isEmpty ? nil : approvalQueue.removeFirst()
                } else {
                    approvalQueue.removeAll { $0.approvalId == approvalId }
                }
            }
        case .status:
            status = event.status
        case .contextUsage:
            contextUsage = event.usage
        case .error:
            items.append(ConversationItem(id: "e-\(event.seq)", kind: .error(event.message ?? "Something went wrong.")))
            isWorking = false
        default:
            break
        }
    }

    private mutating func enqueue(_ approval: PendingApproval) {
        if let current = pendingApproval, let currentId = current.approvalId, let newId = approval.approvalId, currentId != newId {
            if let index = approvalQueue.firstIndex(where: { $0.approvalId == newId }) {
                approvalQueue[index] = approval
            } else {
                approvalQueue.append(approval)
            }
            return
        }
        pendingApproval = approval
    }

    private mutating func mergeUserMessage(_ text: String, messageId: String?, requestId: String?, turnId: String?, seq: Int64) {
        if let messageId, items.contains(where: { $0.messageId == messageId }) { return }
        let item = ConversationItem(id: messageId.map { "m-\($0)" } ?? "u-\(seq)", kind: .user(text, pending: false),
                                    messageId: messageId, turnId: turnId, requestId: requestId)
        if let requestId, let index = items.firstIndex(where: { $0.requestId == requestId && $0.isPending }) {
            items[index] = item
        } else {
            items.append(item)
        }
    }

    private mutating func applyDelta(_ event: StructuredEvent) {
        let role = event.role ?? "assistant"
        if role == "assistant" {
            isWorking = true
            if let index = assistantIndex(for: event) {
                items[index].appendText(event.text)
            } else {
                let id = event.messageId.map { "m-\($0)" } ?? "a-\(event.seq)"
                items.append(ConversationItem(id: id, kind: .assistant(event.text, streaming: true), messageId: event.messageId, turnId: event.turnId))
            }
        } else if Conversation.workRoles.contains(role), let messageId = event.messageId {
            if let index = items.firstIndex(where: { $0.messageId == messageId && $0.workRole == role }) {
                items[index].appendText(event.text)
            } else {
                items.append(ConversationItem(id: "w-\(messageId)", kind: .work(role: role, text: event.text, streaming: true), messageId: messageId, turnId: event.turnId))
            }
        }
    }

    private mutating func applyCompleted(_ event: StructuredEvent) {
        let role = event.role ?? "assistant"
        if role == "assistant" {
            if let index = assistantIndex(for: event) {
                items[index].kind = .assistant(event.text, streaming: false)
                if items[index].turnId == nil { items[index].turnId = event.turnId }
            } else {
                let id = event.messageId.map { "m-\($0)" } ?? "a-\(event.seq)"
                items.append(ConversationItem(id: id, kind: .assistant(event.text, streaming: false), messageId: event.messageId, turnId: event.turnId))
            }
        } else if Conversation.workRoles.contains(role), let messageId = event.messageId {
            if let index = items.firstIndex(where: { $0.messageId == messageId && $0.workRole == role }) {
                items[index].kind = .work(role: role, text: event.text, streaming: false)
            } else {
                items.append(ConversationItem(id: "w-\(messageId)", kind: .work(role: role, text: event.text, streaming: false), messageId: messageId, turnId: event.turnId))
            }
        } else if role == "user" {
            mergeUserMessage(event.text, messageId: event.messageId, requestId: nil, turnId: event.turnId, seq: event.seq)
        }
    }

    /// The assistant message a delta belongs to: by id when given, else the last one still streaming.
    private func assistantIndex(for event: StructuredEvent) -> Int? {
        if let messageId = event.messageId {
            return items.firstIndex { $0.messageId == messageId && $0.isAssistant }
        }
        guard let last = items.indices.last, items[last].isAssistant, items[last].isStreaming else { return nil }
        return last
    }

    private func liveToolIndex(for event: StructuredEvent) -> Int? {
        if let callId = event.toolCallId { return liveTools.firstIndex { $0.toolCallId == callId } }
        return liveTools.lastIndex { $0.toolName == event.toolName }
    }

    static func approval(from event: StructuredEvent) -> PendingApproval {
        let name = event.toolName ?? "tool"
        var kind = PendingApproval.Kind.tool
        if name == "ask_user", let raw = event.toolInput?["questions"]?.arrayValue {
            let questions = raw.enumerated().compactMap { index, value -> AgentQuestion? in
                guard let text = value["question"]?.stringValue else { return nil }
                let options = (value["options"]?.arrayValue ?? []).compactMap { option -> QuestionOption? in
                    if let label = option.stringValue { return QuestionOption(label: label, value: label, description: nil) }
                    guard let label = option["label"]?.stringValue else { return nil }
                    return QuestionOption(label: label, value: option["value"]?.stringValue ?? label, description: option["description"]?.stringValue)
                }
                return AgentQuestion(
                    id: value["id"]?.stringValue ?? "q\(index)", question: text, header: value["header"]?.stringValue,
                    multiSelect: value["multiSelect"]?.boolValue ?? false, options: options)
            }
            if !questions.isEmpty { kind = .questions(questions) }
        }
        return PendingApproval(
            kind: kind, approvalId: event.approvalId, turnId: event.turnId, toolName: name, toolInput: event.toolInput,
            description: event.description ?? "", outsideFolder: event.outsideFolder?.path, seq: event.seq)
    }
}

extension ConversationItem {
    var isPending: Bool { if case .user(_, true) = kind { return true }; return false }
    var isAssistant: Bool { if case .assistant = kind { return true }; return false }
    var isStreaming: Bool {
        switch kind {
        case .assistant(_, let streaming), .work(_, _, let streaming): return streaming
        default: return false
        }
    }
    var workRole: String? { if case .work(let role, _, _) = kind { return role }; return nil }
    var toolCallId: String? { if case .tool(let tool) = kind { return tool.toolCallId }; return nil }

    mutating func appendText(_ text: String) {
        switch kind {
        case .assistant(let existing, _): kind = .assistant(existing + text, streaming: true)
        case .work(let role, let existing, _): kind = .work(role: role, text: existing + text, streaming: true)
        default: break
        }
    }

    mutating func finishStreaming() {
        switch kind {
        case .assistant(let text, true): kind = .assistant(text, streaming: false)
        case .work(let role, let text, true): kind = .work(role: role, text: text, streaming: false)
        default: break
        }
    }
}
