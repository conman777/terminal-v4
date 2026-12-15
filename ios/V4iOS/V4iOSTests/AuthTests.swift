import XCTest
@testable import V4iOS

final class ServerAddressTests: XCTestCase {
    func testOriginIsSchemeHostAndPortOnly() {
        XCTAssertEqual(ServerAddress("http://Conors-MacBook-Pro.tail98a634.ts.net:8080/some/path?x=1#y")?.origin,
                       "http://conors-macbook-pro.tail98a634.ts.net:8080")
        XCTAssertEqual(ServerAddress("  localhost:3030/  ")?.origin, "http://localhost:3030")
        XCTAssertEqual(ServerAddress("https://v4.example.com")?.origin, "https://v4.example.com")
        XCTAssertNil(ServerAddress(""))
        XCTAssertNil(ServerAddress("ftp://host"))
    }

    func testURLsAreBuiltFromTheOrigin() {
        let address = ServerAddress("http://mac.ts.net:8080/")!
        XCTAssertEqual(address.url("/api/structured/sessions", query: [URLQueryItem(name: "view", value: "inventory")]).absoluteString,
                       "http://mac.ts.net:8080/api/structured/sessions?view=inventory")
        XCTAssertEqual(address.webSocketURL("/api/structured/sessions/s/ws", query: [URLQueryItem(name: "token", value: "t"), URLQueryItem(name: "last_seq", value: "4")]).absoluteString,
                       "ws://mac.ts.net:8080/api/structured/sessions/s/ws?token=t&last_seq=4")
        XCTAssertEqual(ServerAddress("https://a.b")!.webSocketURL("/x", query: []).scheme, "wss")
    }

    func testEveryRequestCarriesTheOriginTheGatewayExpects() {
        let address = ServerAddress("http://mac.ts.net:8080/")!
        let client = APIClient(address: address, credentials: Credentials(store: InMemoryTokenStore()))
        let request = client.makeRequest("POST", url: address.url("/api/auth/local-testing"), body: Data("{}".utf8), token: "abc")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Origin"), "http://mac.ts.net:8080")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer abc")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/json")
    }
}

final class JWTTests: XCTestCase {
    private func token(exp: TimeInterval) -> String {
        let payload = try! JSONSerialization.data(withJSONObject: ["sub": "u", "exp": exp])
        let encoded = payload.base64EncodedString().replacingOccurrences(of: "=", with: "")
            .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
        return "eyJhbGciOiJIUzI1NiJ9.\(encoded).sig"
    }

    func testExpiryIsReadFromTheTokenWithLeeway() {
        let now = Date(timeIntervalSince1970: 1_000_000)
        XCTAssertTrue(JWT.isExpired(token(exp: 1_000_010), now: now))
        XCTAssertFalse(JWT.isExpired(token(exp: 1_000_600), now: now))
        XCTAssertFalse(JWT.isExpired("opaque-token", now: now), "unreadable tokens are left to the server")
    }
}

final class CredentialsTests: XCTestCase {
    private actor Counter {
        var value = 0
        func next() -> Int { value += 1; return value }
    }

    func testConcurrentRefreshesShareOneServerCall() async throws {
        let store = InMemoryTokenStore(TokenPair(accessToken: "old", refreshToken: "r0"))
        let credentials = Credentials(store: store)
        let counter = Counter()
        let refresher: Credentials.Refresher = { refreshToken in
            XCTAssertEqual(refreshToken, "r0")
            let call = await counter.next()
            try await Task.sleep(nanoseconds: 50_000_000)
            return TokenPair(accessToken: "new-\(call)", refreshToken: "r\(call)")
        }
        let tokens = try await withThrowingTaskGroup(of: String.self) { group in
            for _ in 0..<5 { group.addTask { try await credentials.refresh(after: "old", using: refresher) } }
            return try await group.reduce(into: [String]()) { $0.append($1) }
        }
        XCTAssertEqual(tokens, Array(repeating: "new-1", count: 5))
        let calls = await counter.value
        XCTAssertEqual(calls, 1)
        XCTAssertEqual(store.load(), TokenPair(accessToken: "new-1", refreshToken: "r1"))
    }

    func testRefreshIsSkippedWhenAnotherCallerAlreadyReplacedTheToken() async throws {
        let credentials = Credentials(store: InMemoryTokenStore(TokenPair(accessToken: "fresh", refreshToken: "r")))
        let token = try await credentials.refresh(after: "stale") { _ in
            XCTFail("should not refresh")
            return TokenPair(accessToken: "x", refreshToken: "y")
        }
        XCTAssertEqual(token, "fresh")
    }

    func testRejectedRefreshSignsOut() async {
        let store = InMemoryTokenStore(TokenPair(accessToken: "a", refreshToken: "r"))
        let credentials = Credentials(store: store)
        do {
            _ = try await credentials.refresh(after: "a") { _ in throw APIError(status: 401, message: "Invalid refresh token") }
            XCTFail("expected refreshRejected")
        } catch {
            XCTAssertEqual(error as? CredentialsError, .refreshRejected)
        }
        XCTAssertNil(store.load())
        let access = await credentials.accessToken
        XCTAssertNil(access)
    }

    func testNetworkFailureDuringRefreshKeepsTheSignIn() async {
        let store = InMemoryTokenStore(TokenPair(accessToken: "a", refreshToken: "r"))
        let credentials = Credentials(store: store)
        _ = try? await credentials.refresh(after: "a") { _ in throw APIError(status: nil, message: "offline") }
        XCTAssertEqual(store.load(), TokenPair(accessToken: "a", refreshToken: "r"))
    }

    func testRefreshWithoutTokensReportsSignedOut() async {
        let credentials = Credentials(store: InMemoryTokenStore())
        do {
            _ = try await credentials.refresh(after: nil) { _ in TokenPair(accessToken: "x", refreshToken: "y") }
            XCTFail("expected signedOut")
        } catch {
            XCTAssertEqual(error as? CredentialsError, .signedOut)
        }
    }
}

@MainActor
final class AuthStoreTests: XCTestCase {
    private var defaults: UserDefaults!
    private let suite = "V4iOSTests.AuthStore"

    override func setUp() {
        super.setUp()
        UserDefaults().removePersistentDomain(forName: suite)
        defaults = UserDefaults(suiteName: suite)
    }

    override func tearDown() {
        UserDefaults().removePersistentDomain(forName: suite)
        super.tearDown()
    }

    func testDefaultsToTheSimulatorOrTailscaleServer() {
        let store = AuthStore(defaults: defaults, tokenStore: InMemoryTokenStore())
        XCTAssertEqual(store.address.origin, AuthStore.defaultServerString)
    }

    func testChangingServerPersistsItAndClearsTokens() async {
        let tokens = InMemoryTokenStore(TokenPair(accessToken: "a", refreshToken: "r"))
        let store = AuthStore(defaults: defaults, tokenStore: tokens)
        let accepted = await store.setServer("my-mac.tail.ts.net:8080/")
        XCTAssertTrue(accepted)
        XCTAssertEqual(defaults.string(forKey: AuthStore.serverKey), "http://my-mac.tail.ts.net:8080")
        XCTAssertNil(tokens.load())
        XCTAssertEqual(store.phase, .signedOut)
        XCTAssertEqual(AuthStore(defaults: defaults, tokenStore: InMemoryTokenStore()).address.origin, "http://my-mac.tail.ts.net:8080")
    }

    func testInvalidServerIsRejected() async {
        let store = AuthStore(defaults: defaults, tokenStore: InMemoryTokenStore())
        let accepted = await store.setServer("   ")
        XCTAssertFalse(accepted)
    }

    func testLastUsernameIsRemembered() {
        let store = AuthStore(defaults: defaults, tokenStore: InMemoryTokenStore())
        store.lastUsername = "conor"
        XCTAssertEqual(AuthStore(defaults: defaults, tokenStore: InMemoryTokenStore()).lastUsername, "conor")
    }

    func testBootstrapWithoutTokensIsSignedOut() async {
        let store = AuthStore(defaults: defaults, tokenStore: InMemoryTokenStore())
        _ = await store.setServer("http://127.0.0.1:9")
        await store.bootstrap()
        XCTAssertEqual(store.phase, .signedOut)
    }

    func testSavedComputersExpandBareTailscaleNamesAndPersist() {
        let store = AuthStore(defaults: defaults, tokenStore: InMemoryTokenStore())
        let added = store.addComputer(name: "MainWinPC", rawAddress: "mainwinpc", icon: "desktopcomputer")
        XCTAssertEqual(added?.address?.origin, "http://mainwinpc.tail98a634.ts.net:8080")
        let reloaded = AuthStore(defaults: defaults, tokenStore: InMemoryTokenStore())
        XCTAssertTrue(reloaded.computers.contains { $0.name == "MainWinPC" && $0.address?.origin == "http://mainwinpc.tail98a634.ts.net:8080" })
    }
}

final class KeychainTokenStoreTests: XCTestCase {
    func testTokensRoundTripThroughTheKeychain() throws {
        let store = KeychainTokenStore(service: "com.conor.v4ios.tests", account: UUID().uuidString)
        defer { store.clear() }
        XCTAssertNil(store.load())
        try store.save(TokenPair(accessToken: "a1", refreshToken: "r1"))
        XCTAssertEqual(store.load(), TokenPair(accessToken: "a1", refreshToken: "r1"))
        try store.save(TokenPair(accessToken: "a2", refreshToken: "r2"))
        XCTAssertEqual(store.load(), TokenPair(accessToken: "a2", refreshToken: "r2"))
        store.clear()
        XCTAssertNil(store.load())
    }
}
