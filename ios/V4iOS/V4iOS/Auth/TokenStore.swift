import Foundation
import Security

protocol TokenStore: Sendable {
    func load() -> TokenPair?
    func save(_ tokens: TokenPair) throws
    func clear()
}

enum KeychainError: Error, Equatable { case status(OSStatus) }

/// Access and refresh tokens as one generic-password item, readable only while unlocked on this device.
struct KeychainTokenStore: TokenStore {
    var service = "com.conor.v4ios.auth"
    var account = "tokens"

    private var query: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: service,
         kSecAttrAccount as String: account]
    }

    func load() -> TokenPair? {
        var request = query
        request[kSecReturnData as String] = true
        request[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        guard SecItemCopyMatching(request as CFDictionary, &item) == errSecSuccess, let data = item as? Data else { return nil }
        return try? JSONDecoder().decode(TokenPair.self, from: data)
    }

    func save(_ tokens: TokenPair) throws {
        let data = try JSONEncoder().encode(tokens)
        let update: [String: Any] = [kSecValueData as String: data]
        var status = SecItemUpdate(query as CFDictionary, update as CFDictionary)
        if status == errSecItemNotFound {
            var insert = query
            insert[kSecValueData as String] = data
            insert[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
            status = SecItemAdd(insert as CFDictionary, nil)
        }
        guard status == errSecSuccess else { throw KeychainError.status(status) }
    }

    func clear() {
        SecItemDelete(query as CFDictionary)
    }
}

final class InMemoryTokenStore: TokenStore, @unchecked Sendable {
    private let lock = NSLock()
    private var tokens: TokenPair?

    init(_ tokens: TokenPair? = nil) { self.tokens = tokens }

    func load() -> TokenPair? { lock.withLock { tokens } }
    func save(_ tokens: TokenPair) throws { lock.withLock { self.tokens = tokens } }
    func clear() { lock.withLock { tokens = nil } }
}

enum CredentialsError: Error, Equatable { case signedOut, refreshRejected }

/// Holds the current tokens and refreshes them at most once at a time: concurrent 401s share one
/// `/api/auth/refresh` call, which the server throttles.
actor Credentials {
    typealias Refresher = @Sendable (String) async throws -> TokenPair

    private let store: TokenStore
    private var refreshTask: Task<TokenPair, Error>?
    private(set) var tokens: TokenPair?

    init(store: TokenStore) {
        self.store = store
        tokens = store.load()
    }

    var accessToken: String? { tokens?.accessToken }

    func replace(_ newTokens: TokenPair) throws {
        try store.save(newTokens)
        tokens = newTokens
    }

    func clear() {
        refreshTask?.cancel()
        refreshTask = nil
        tokens = nil
        store.clear()
    }

    /// Refreshes unless another caller already replaced the token that failed.
    func refresh(after failedAccessToken: String?, using refresher: @escaping Refresher) async throws -> String {
        if let current = tokens?.accessToken, let failedAccessToken, current != failedAccessToken { return current }
        if let refreshTask { return try await refreshTask.value.accessToken }
        guard let refreshToken = tokens?.refreshToken else { throw CredentialsError.signedOut }
        let task = Task { try await refresher(refreshToken) }
        refreshTask = task
        defer { refreshTask = nil }
        do {
            let fresh = try await task.value
            try replace(fresh)
            return fresh.accessToken
        } catch {
            if (error as? APIError)?.status == 401 { clear(); throw CredentialsError.refreshRejected }
            throw error
        }
    }
}

enum JWT {
    /// Seconds-since-epoch `exp` claim, if the token is a readable JWT.
    static func expiry(of token: String) -> Date? {
        let parts = token.split(separator: ".")
        guard parts.count >= 2 else { return nil }
        var base64 = parts[1].replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while base64.count % 4 != 0 { base64 += "=" }
        guard let data = Data(base64Encoded: base64),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let exp = object["exp"] as? Double else { return nil }
        return Date(timeIntervalSince1970: exp)
    }

    static func isExpired(_ token: String, now: Date = Date(), leeway: TimeInterval = 30) -> Bool {
        guard let expiry = expiry(of: token) else { return false }
        return expiry.timeIntervalSince(now) < leeway
    }
}
