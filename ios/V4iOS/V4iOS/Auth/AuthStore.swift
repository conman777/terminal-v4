import Foundation
import Observation

/// Server address, sign-in state and the API client for it. One per app.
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

    private(set) var phase: Phase = .checking
    private(set) var mode: AuthMode?
    private(set) var address: ServerAddress
    private(set) var client: APIClient
    var lastUsername: String {
        didSet { defaults.set(lastUsername, forKey: Self.usernameKey) }
    }

    private let defaults: UserDefaults
    private let credentials: Credentials
    private let session: URLSession

    init(defaults: UserDefaults = .standard, tokenStore: TokenStore = KeychainTokenStore(), session: URLSession = .shared) {
        self.defaults = defaults
        self.session = session
        let saved = defaults.string(forKey: Self.serverKey).flatMap(ServerAddress.init)
        let address = saved ?? ServerAddress(Self.defaultServerString)!
        self.address = address
        credentials = Credentials(store: tokenStore)
        client = APIClient(address: address, credentials: credentials, session: session)
        lastUsername = defaults.string(forKey: Self.usernameKey) ?? ""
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
            mode = await modeResult?.mode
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
            mode = await modeResult?.mode
            await credentials.clear()
            phase = .signedOut
        }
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
        try await credentials.replace(result.tokens)
        lastUsername = result.user.username
        phase = .signedIn(username: result.user.username)
    }
}
