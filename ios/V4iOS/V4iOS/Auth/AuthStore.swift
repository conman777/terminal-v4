import Foundation
import Observation

struct SavedComputer: Codable, Identifiable, Equatable, Hashable, Sendable {
    var id: UUID
    var name: String
    var addressString: String
    var icon: String

    init(id: UUID = UUID(), name: String, addressString: String, icon: String = "desktopcomputer") {
        self.id = id
        self.name = name
        self.addressString = addressString
        self.icon = icon
    }

    var address: ServerAddress? { ServerAddress(addressString) }
}

/// Server address, saved computers, sign-in state and the API client for the active computer.
@MainActor
@Observable
final class AuthStore {
    enum Phase: Equatable {
        case checking
        case signedOut
        case signedIn(username: String)
    }

    static let serverKey = "v4.serverURL"
    static let usernameKey = "v4.lastUsername"
    static let computersKey = "v4.savedComputers"
    static let defaultLocalUsername = "conor"

    private(set) var phase: Phase = .checking
    private(set) var mode: AuthMode?
    private(set) var address: ServerAddress
    private(set) var client: APIClient
    private(set) var computers: [SavedComputer]
    var lastUsername: String {
        didSet { defaults.set(lastUsername, forKey: Self.usernameKey) }
    }

    private let defaults: UserDefaults
    private let tokenStoreFactory: @Sendable (ServerAddress) -> TokenStore
    private var credentials: Credentials
    private let session: URLSession
    private var signedOutExplicitly = false

    init(defaults: UserDefaults = .standard, tokenStore: TokenStore? = nil, session: URLSession = .shared) {
        self.defaults = defaults
        self.session = session
        if let fixedStore = tokenStore {
            self.tokenStoreFactory = { _ in fixedStore }
        } else {
            self.tokenStoreFactory = { addr in KeychainTokenStore(account: "tokens:\(addr.origin)") }
        }
        let saved = defaults.string(forKey: Self.serverKey).flatMap(ServerAddress.init)
        let address = saved ?? ServerAddress(Self.defaultServerString)!
        self.address = address
        self.computers = Self.loadComputers(from: defaults, activeAddress: address)
        let creds = Credentials(store: self.tokenStoreFactory(address))
        credentials = creds
        client = APIClient(address: address, credentials: creds, session: session)
        lastUsername = defaults.string(forKey: Self.usernameKey) ?? ""
    }

    var activeComputer: SavedComputer? {
        computers.first { $0.address == address }
    }

    var activeComputerName: String {
        activeComputer?.name ?? address.baseURL.host ?? "Server"
    }

    var activeComputerIcon: String {
        activeComputer?.icon ?? "desktopcomputer"
    }

    private static func loadComputers(from defaults: UserDefaults, activeAddress: ServerAddress) -> [SavedComputer] {
        var list: [SavedComputer] = []
        if let data = defaults.data(forKey: computersKey),
           let decoded = try? JSONDecoder().decode([SavedComputer].self, from: data) {
            list = decoded
        }
        if list.isEmpty {
            list = [
                SavedComputer(name: "MacBook Pro", addressString: ServerAddress.defaultString, icon: "laptopcomputer")
            ]
        }
        if !list.contains(where: { $0.address == activeAddress }) {
            let label = activeAddress.baseURL.host?.split(separator: ".").first.map(String.init) ?? "Computer"
            list.insert(SavedComputer(name: label, addressString: activeAddress.origin, icon: "desktopcomputer"), at: 0)
        }
        return list
    }

    private func persistComputers() {
        if let data = try? JSONEncoder().encode(computers) {
            defaults.set(data, forKey: Self.computersKey)
        }
    }

    func addComputer(name: String, rawAddress: String, icon: String = "desktopcomputer") -> SavedComputer? {
        let normalized = Self.normalizeComputerInput(rawAddress)
        guard let parsed = ServerAddress(normalized) else { return nil }
        let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let finalName = trimmedName.isEmpty
            ? (parsed.baseURL.host?.split(separator: ".").first.map(String.init) ?? "Computer")
            : trimmedName
        if let index = computers.firstIndex(where: { $0.address == parsed }) {
            computers[index].name = finalName
            computers[index].icon = icon
            persistComputers()
            return computers[index]
        }
        let item = SavedComputer(name: finalName, addressString: parsed.origin, icon: icon)
        computers.append(item)
        persistComputers()
        return item
    }

    func removeComputer(_ computer: SavedComputer) {
        guard computers.count > 1 else { return }
        computers.removeAll { $0.id == computer.id }
        persistComputers()
    }

    /// Expands a bare Tailscale machine name like "mainwinpc" using the current server's tailnet suffix.
    static func normalizeComputerInput(_ raw: String, tailnetSuffix: String = "tail98a634.ts.net") -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        if !trimmed.contains("://") && !trimmed.contains(".") && !trimmed.contains(":") && !trimmed.contains("/") {
            return "http://\(trimmed.lowercased()).\(tailnetSuffix):8080"
        }
        return trimmed
    }

    /// Switches to a saved computer, keeping per-computer Keychain tokens intact and re-bootstrapping auth.
    func selectComputer(_ computer: SavedComputer) async {
        guard let next = computer.address else { return }
        if next == address { return }
        signedOutExplicitly = false
        address = next
        defaults.set(next.origin, forKey: Self.serverKey)
        let nextCredentials = Credentials(store: tokenStoreFactory(next))
        credentials = nextCredentials
        client = APIClient(address: next, credentials: nextCredentials, session: session)
        mode = nil
        await bootstrap()
    }

    static var defaultServerString: String {
        #if targetEnvironment(simulator)
        ServerAddress.simulatorString
        #else
        ServerAddress.defaultString
        #endif
    }

    /// Restores a saved sign-in: verifies the stored token with `/api/auth/me` and learns the auth mode.
    func bootstrap() async {
        phase = .checking
        async let modeResult: AuthModeResponse? = try? client.get("/api/auth/mode", authorized: false)
        guard await credentials.accessToken != nil else {
            let detectedMode = await modeResult?.mode
            mode = detectedMode
            if detectedMode == .localTesting, !signedOutExplicitly {
                if (try? await signInLocal(username: preferredLocalUsername)) != nil {
                    return
                }
            }
            phase = .signedOut
            return
        }
        do {
            let me: AuthMe = try await client.get("/api/auth/me")
            mode = await modeResult?.mode
            phase = .signedIn(username: me.username)
        } catch let error as APIError where error.status == nil {
            // Offline or server down: keep the saved sign-in and let screens retry.
            mode = await modeResult?.mode
            phase = .signedIn(username: lastUsername)
        } catch {
            let detectedMode = await modeResult?.mode
            mode = detectedMode
            await credentials.clear()
            if detectedMode == .localTesting, !signedOutExplicitly {
                if (try? await signInLocal(username: preferredLocalUsername)) != nil {
                    return
                }
            }
            phase = .signedOut
        }
    }

    private var preferredLocalUsername: String {
        let trimmed = lastUsername.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? Self.defaultLocalUsername : trimmed
    }

    func probeMode() async throws -> AuthMode {
        let response: AuthModeResponse = try await client.get("/api/auth/mode", authorized: false)
        mode = response.mode
        return response.mode
    }

    func setServer(_ raw: String) async -> Bool {
        guard let next = ServerAddress(raw) else { return false }
        if next != address {
            await credentials.clear()
            address = next
            client = APIClient(address: next, credentials: credentials, session: session)
            defaults.set(next.origin, forKey: Self.serverKey)
            mode = nil
            phase = .signedOut
        }
        return true
    }

    func signIn(username: String, password: String) async throws {
        let name = username.trimmingCharacters(in: .whitespacesAndNewlines)
        let result: AuthResult = try await client.post("/api/auth/login", body: LoginBody(username: name, password: password), authorized: false)
        try await finishSignIn(result)
    }

    func signInLocal(username: String) async throws {
        let name = username.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let result: AuthResult = try await client.post("/api/auth/local-testing", body: UsernameBody(username: name), authorized: false)
        try await finishSignIn(result)
    }

    func signOut() async {
        signedOutExplicitly = true
        if await credentials.accessToken != nil {
            try? await client.postEmpty("/api/auth/logout")
        }
        await credentials.clear()
        phase = .signedOut
    }

    /// Called when a refresh is rejected: the saved sign-in is no longer valid.
    func handleSignedOut() async {
        await credentials.clear()
        phase = .signedOut
    }

    private func finishSignIn(_ result: AuthResult) async throws {
        signedOutExplicitly = false
        try await credentials.replace(result.tokens)
        lastUsername = result.user.username
        phase = .signedIn(username: result.user.username)
    }
}
