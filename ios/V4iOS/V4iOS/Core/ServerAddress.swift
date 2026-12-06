import Foundation

/// A normalised V4 server address. The Tailscale gateway rejects writes and WebSockets whose
/// `Origin` is not exactly `scheme://host[:port]`, so the origin is derived here, once.
struct ServerAddress: Equatable, Sendable {
    static let defaultString = "http://conors-macbook-pro.tail98a634.ts.net:8080"
    static let simulatorString = "http://localhost:3030"

    let baseURL: URL

    init?(_ raw: String) {
        var text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return nil }
        if !text.contains("://") { text = "http://" + text }
        guard var components = URLComponents(string: text),
              let scheme = components.scheme?.lowercased(), ["http", "https"].contains(scheme),
              let host = components.host, !host.isEmpty else { return nil }
        components.scheme = scheme
        components.host = host.lowercased()
        components.path = ""
        components.query = nil
        components.fragment = nil
        components.user = nil
        components.password = nil
        guard let url = components.url else { return nil }
        baseURL = url
    }

    /// Exactly `scheme://host[:port]`, with no trailing slash.
    var origin: String { baseURL.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/")) }

    var displayString: String { origin }

    func url(_ path: String, query: [URLQueryItem] = []) -> URL {
        var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false)!
        components.path = path
        components.queryItems = query.isEmpty ? nil : query
        return components.url!
    }

    func webSocketURL(_ path: String, query: [URLQueryItem]) -> URL {
        var components = URLComponents(url: url(path, query: query), resolvingAgainstBaseURL: false)!
        components.scheme = components.scheme == "https" ? "wss" : "ws"
        return components.url!
    }
}
