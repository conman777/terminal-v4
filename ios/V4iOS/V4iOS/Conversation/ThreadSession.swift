import Foundation
import Observation

/// One open thread: hydrates from the REST snapshot, then follows the WebSocket from `last_seq`,
/// reconnecting with backoff and reloading whenever the event sequence has a gap.
@MainActor
@Observable
final class ThreadSession {
    enum Connection: Equatable { case connecting, live, offline, unavailable(String) }

    let id: String
    private(set) var conversation = Conversation()
    private(set) var connection: Connection = .connecting
    private(set) var title: String
    private(set) var provider: String?
    private(set) var model: String?
    private(set) var runtime: String?
    private(set) var isLoaded = false
    var errorMessage: String?
    private(set) var isSending = false
    private(set) var isAnswering = false

    @ObservationIgnored private let client: APIClient
    @ObservationIgnored private let onSignedOut: () async -> Void
    @ObservationIgnored private var socket: URLSessionWebSocketTask?
    @ObservationIgnored private var receiveTask: Task<Void, Never>?
    @ObservationIgnored private var watchdogTask: Task<Void, Never>?
    @ObservationIgnored private var reconnectTask: Task<Void, Never>?
    @ObservationIgnored private var pending: [StructuredEvent] = []
    @ObservationIgnored private var flushScheduled = false
    @ObservationIgnored private var lastFrameAt = Date()
    @ObservationIgnored private var heartbeatSeen = false
    @ObservationIgnored private var attempts = 0
    @ObservationIgnored private var needsRefresh = false
    @ObservationIgnored private var active = false
    @ObservationIgnored private var generation = 0

    static let staleAfter: TimeInterval = 45

    init(id: String, title: String, client: APIClient, onSignedOut: @escaping () async -> Void) {
        self.id = id
        self.title = title
        self.client = client
        self.onSignedOut = onSignedOut
    }

    var isUnavailable: Bool {
        if case .unavailable = connection { return true }
        return false
    }

    var path: String { "/api/structured/sessions/\(id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id)" }

    // MARK: Lifecycle

    func start() async {
        guard !active else { return }
        active = true
        await reload()
    }

    func stop() {
        active = false
        generation += 1
        reconnectTask?.cancel()
        closeSocket()
        if !isUnavailable { connection = .offline }
    }

    /// Fetches the full snapshot, rebuilds the conversation off the main thread, then goes live.
    func reload() async {
        generation += 1
        let current = generation
        closeSocket()
        pending = []
        connection = .connecting
        do {
            let snapshot: SessionSnapshot = try await client.get(path)
            let rebuilt = await Task.detached(priority: .userInitiated) {
                var model = Conversation()
                _ = model.ingest(snapshot.events)
                return model
            }.value
            guard current == generation else { return }
            conversation = rebuilt
            title = snapshot.thread?.topic?.nonEmpty ?? snapshot.title?.nonEmpty ?? title
            provider = snapshot.provider
            model = snapshot.model
            runtime = snapshot.runtime ?? (snapshot.provider == "codex" ? "codex" : nil)
            isLoaded = true
            if active { connect() }
        } catch {
            guard current == generation else { return }
            await handle(error)
            if active, !isUnavailable { scheduleReconnect() }
        }
    }

    // MARK: Commands

    func send(_ text: String) async -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        let requestId = UUID().uuidString.lowercased()
        conversation.addPendingUserMessage(trimmed, requestId: requestId)
        isSending = true
        defer { isSending = false }
        do {
            try await client.post("\(path)/message", body: SendMessageBody(text: trimmed, requestId: requestId))
            Haptics.light()
            return true
        } catch {
            conversation.dropPendingUserMessage(requestId: requestId)
            await handle(error)
            Haptics.error()
            return false
        }
    }

    func interrupt() async {
        do {
            try await client.postEmpty("\(path)/interrupt")
            Haptics.medium()
        } catch {
            await handle(error)
        }
    }

    func decide(_ approval: PendingApproval, approved: Bool, forSession: Bool = false, answers: [String: [String]]? = nil) async {
        isAnswering = true
        defer { isAnswering = false }
        do {
            if case .input = approval.kind {
                try await client.post("\(path)/input", body: InputBody(text: answers?.values.first?.first ?? ""))
            } else {
                var body = ApproveBody(approved: approved, approvalId: approval.approvalId,
                                       answers: approved ? answers : nil, forSession: approved && forSession)
                if runtime == "codex" {
                    guard let reservation = try await reserveCodexDecision(approval) else { return }
                    body.reservationId = reservation.id
                    body.reservationToken = reservation.token
                }
                try await client.post("\(path)/approve", body: body)
            }
            if runtime != "codex" || approval.approvalId == nil { conversation.resolveLocally(approval) }
            approved ? Haptics.success() : Haptics.warning()
        } catch {
            await handle(error)
            Haptics.error()
        }
    }

    /// Mirrors the Codex branch of `approve` in useStructuredSession.js. Returns nil (with an error
    /// shown) when the decision must be finished on the Mac; returns empty ids in legacy mode.
    private func reserveCodexDecision(_ approval: PendingApproval) async throws -> (id: String?, token: String?)? {
        guard let approvalId = approval.approvalId else { return (nil, nil) }
        let capability: ApprovalCapability = try await client.get("\(path)/approval-capability")
        guard capability.protocol == 1, ["reservation", "legacy"].contains(capability.mode), !capability.outstanding else {
            errorMessage = "An earlier decision for this thread needs review. Open it in V4 on your Mac."
            return nil
        }
        guard capability.mode == "reservation" else { return (nil, nil) }
        let encoded = approvalId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? approvalId
        let reservation: ApprovalReservation = try await client.post("\(path)/approval-claims/\(encoded)/reserve", body: EmptyBody())
        guard reservation.status == "reserved", reservation.approvalId == approvalId,
              let id = reservation.reservationId, let token = reservation.deliveryToken else {
            errorMessage = "The approval couldn't be reserved. Try again."
            return nil
        }
        return (id, token)
    }

    // MARK: Socket

    private func connect() {
        guard active, socket == nil else { return }
        let current = generation
        connection = .connecting
        Task {
            let token: String
            do {
                token = needsRefresh ? try await client.forceRefresh() : try await client.freshAccessToken()
                needsRefresh = false
            } catch {
                guard current == generation else { return }
                await handle(error)
                if active, case .connecting = connection { scheduleReconnect() }
                return
            }
            guard current == generation, active, socket == nil else { return }
            var query = [URLQueryItem(name: "token", value: token)]
            if conversation.lastSeq > 0 { query.append(URLQueryItem(name: "last_seq", value: String(conversation.lastSeq))) }
            let url = client.address.webSocketURL("\(path)/ws", query: query)
            var request = URLRequest(url: url)
            request.setValue(client.address.origin, forHTTPHeaderField: "Origin")
            let task = URLSession.shared.webSocketTask(with: request)
            task.maximumMessageSize = 16 * 1024 * 1024
            socket = task
            heartbeatSeen = false
            lastFrameAt = Date()
            task.resume()
            receiveTask = Task { await self.receiveLoop(task, generation: current) }
            startWatchdog(task, generation: current)
        }
    }

    private func receiveLoop(_ task: URLSessionWebSocketTask, generation current: Int) async {
        while !Task.isCancelled {
            let message: URLSessionWebSocketTask.Message
            do {
                message = try await task.receive()
            } catch {
                guard current == generation, socket === task else { return }
                switch (task.response as? HTTPURLResponse)?.statusCode {
                case 401?:
                    needsRefresh = true
                    socketClosed()
                case 403?:
                    closeSocket()
                    connection = .unavailable("Live updates not allowed")
                case 404?:
                    closeSocket()
                    connection = .unavailable("Thread not found")
                default:
                    socketClosed()
                }
                return
            }
            guard current == generation, socket === task else { return }
            if connection != .live {
                connection = .live
                attempts = 0
                errorMessage = nil
            }
            lastFrameAt = Date()
            let data: Data
            switch message {
            case .string(let text): data = Data(text.utf8)
            case .data(let bytes): data = bytes
            @unknown default: continue
            }
            handle(frame: SocketFrame.decode(data))
        }
    }

    private func handle(frame: SocketFrame) {
        switch frame {
        case .event(let event):
            pending.append(event)
            scheduleFlush()
        case .heartbeat:
            heartbeatSeen = true
        case .eventsLost:
            Task { await reload() }
        case .commandRejected(_, let message):
            errorMessage = message
        case .commandReceipt, .ignored:
            break
        }
    }

    /// Streaming deltas arrive in bursts; apply them in ~1/20 s batches to keep scrolling smooth.
    private func scheduleFlush() {
        guard !flushScheduled else { return }
        flushScheduled = true
        let current = generation
        Task {
            try? await Task.sleep(nanoseconds: 50_000_000)
            flushScheduled = false
            guard current == generation else { return }
            let batch = pending
            pending = []
            var next = conversation
            if next.ingest(batch) == .gap {
                await reload()
            } else {
                conversation = next
            }
        }
    }

    private func startWatchdog(_ task: URLSessionWebSocketTask, generation current: Int) {
        watchdogTask?.cancel()
        watchdogTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 5_000_000_000)
                guard let self, current == self.generation, self.socket === task else { return }
                if self.heartbeatSeen, Date().timeIntervalSince(self.lastFrameAt) > Self.staleAfter {
                    self.socketClosed()
                    return
                }
            }
        }
    }

    private func socketClosed() {
        closeSocket()
        guard active else { return }
        connection = .offline
        scheduleReconnect()
    }

    private func closeSocket() {
        receiveTask?.cancel()
        watchdogTask?.cancel()
        socket?.cancel(with: .goingAway, reason: nil)
        socket = nil
    }

    private func scheduleReconnect() {
        reconnectTask?.cancel()
        attempts += 1
        let delay = min(15.0, pow(2.0, Double(min(attempts, 4)) - 1))
        let current = generation
        reconnectTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
            guard let self, !Task.isCancelled, current == self.generation, self.active else { return }
            if self.isLoaded { self.connect() } else { await self.reload() }
        }
    }

    private func handle(_ error: Error) async {
        if let credentialsError = error as? CredentialsError {
            connection = .unavailable("Signed out")
            errorMessage = credentialsError == .refreshRejected ? "Your sign-in expired. Sign in again." : nil
            await onSignedOut()
            return
        }
        if let apiError = error as? APIError {
            errorMessage = apiError.message
            if apiError.status == 404 { connection = .unavailable(apiError.message) }
            else if apiError.status == nil { connection = .offline }
        } else {
            errorMessage = error.localizedDescription
        }
    }
}
