import Foundation

struct APIError: LocalizedError, Equatable {
    let status: Int?
    let message: String

    var errorDescription: String? { message }

    static func transport(_ error: Error) -> APIError {
        APIError(status: nil, message: (error as? URLError).map(describe) ?? error.localizedDescription)
    }

    private static func describe(_ error: URLError) -> String {
        switch error.code {
        case .notConnectedToInternet: return "You're offline."
        case .cannotFindHost, .dnsLookupFailed: return "Can't find the server. Is Tailscale connected?"
        case .cannotConnectToHost: return "The server isn't answering. Is V4 running on your Mac?"
        case .timedOut: return "The server took too long to answer."
        case .appTransportSecurityRequiresSecureConnection: return "iOS blocked the plain HTTP connection."
        default: return error.localizedDescription
        }
    }
}

/// Every call to the V4 API. Sends `Origin` on every request (the Tailscale gateway requires it on
/// writes and WebSockets) and retries once after refreshing the access token on a 401.
final class APIClient: @unchecked Sendable {
    let address: ServerAddress
    let credentials: Credentials
    private let session: URLSession
    private let decoder = JSONDecoder()
    private let encoder = JSONEncoder()

    init(address: ServerAddress, credentials: Credentials, session: URLSession = .shared) {
        self.address = address
        self.credentials = credentials
        self.session = session
    }

    func get<T: Decodable>(_ path: String, query: [URLQueryItem] = [], authorized: Bool = true) async throws -> T {
        try decode(try await send("GET", path, query: query, body: Optional<Data>.none, authorized: authorized))
    }

    func post<T: Decodable>(_ path: String, body: some Encodable, authorized: Bool = true) async throws -> T {
        try decode(try await send("POST", path, body: try encoder.encode(body), authorized: authorized))
    }

    func post(_ path: String, body: some Encodable) async throws {
        _ = try await send("POST", path, body: try encoder.encode(body), authorized: true)
    }

    func postEmpty(_ path: String) async throws {
        _ = try await send("POST", path, body: Optional<Data>.none, authorized: true)
    }

    func patch(_ path: String, body: some Encodable) async throws {
        _ = try await send("PATCH", path, body: try encoder.encode(body), authorized: true)
    }

    func delete(_ path: String) async throws {
        _ = try await send("DELETE", path, body: Optional<Data>.none, authorized: true)
    }

    /// A valid access token, refreshed first when it is about to expire.
    func freshAccessToken() async throws -> String {
        guard let token = await credentials.accessToken else { throw CredentialsError.signedOut }
        guard JWT.isExpired(token) else { return token }
        return try await credentials.refresh(after: token, using: refresher)
    }

    func forceRefresh() async throws -> String {
        try await credentials.refresh(after: await credentials.accessToken, using: refresher)
    }

    func makeRequest(_ method: String, url: URL, body: Data?, token: String?) -> URLRequest {
        var request = URLRequest(url: url, timeoutInterval: 20)
        request.httpMethod = method
        request.setValue(address.origin, forHTTPHeaderField: "Origin")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.cachePolicy = .reloadIgnoringLocalCacheData
        if let body {
            request.httpBody = body
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        return request
    }

    private var refresher: Credentials.Refresher {
        { [address, session] refreshToken in
            let client = APIClient(address: address, credentials: Credentials(store: InMemoryTokenStore()), session: session)
            let result: AuthResult = try await client.post("/api/auth/refresh", body: RefreshBody(refreshToken: refreshToken), authorized: false)
            return result.tokens
        }
    }

    private func send(_ method: String, _ path: String, query: [URLQueryItem] = [], body: Data?, authorized: Bool) async throws -> Data {
        let url = address.url(path, query: query)
        var token: String?
        if authorized { token = try await freshAccessToken() }
        var (data, status) = try await perform(makeRequest(method, url: url, body: body, token: token))
        if status == 401 && authorized {
            token = try await credentials.refresh(after: token, using: refresher)
            (data, status) = try await perform(makeRequest(method, url: url, body: body, token: token))
        }
        guard (200..<300).contains(status) else {
            let message = (try? decoder.decode(ServerErrorBody.self, from: data).error)
                ?? String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty
                ?? HTTPURLResponse.localizedString(forStatusCode: status).capitalized
            throw APIError(status: status, message: message)
        }
        return data
    }

    private func perform(_ request: URLRequest) async throws -> (Data, Int) {
        do {
            let (data, response) = try await session.data(for: request)
            return (data, (response as? HTTPURLResponse)?.statusCode ?? 0)
        } catch {
            throw APIError.transport(error)
        }
    }

    private func decode<T: Decodable>(_ data: Data) throws -> T {
        if T.self == EmptyResponse.self { return EmptyResponse() as! T }
        do {
            return try decoder.decode(T.self, from: data)
        } catch {
            throw APIError(status: nil, message: "The server sent a response this app doesn't understand.")
        }
    }
}

struct EmptyResponse: Decodable {}
struct EmptyBody: Encodable {}

extension String {
    var nonEmpty: String? { isEmpty ? nil : self }
}
