import Foundation

/// The board's HTTP API, as the board itself serves it.
///
/// Every call is one request to the board with the credential's token, and every answer is
/// decoded into the app's own types. Nothing here writes the token anywhere but the request's
/// own header.
public actor BoardClient {
    /// The board's address.
    public let baseURL: URL
    /// The token that opens it.
    private let token: String
    private let session: URLSession

    /// How many items one page holds at most.
    public static let pageLimit = 100

    public init(credential: BoardCredential, session: URLSession = .shared) {
        self.baseURL = credential.url
        self.token = credential.token
        self.session = session
    }

    /// Who the caller is on this board.
    public func me() async throws -> BoardIdentity {
        try await get("/me")
    }

    /// The board's channels, a page at a time.
    public func channels(prefix: String? = nil, after: String? = nil, limit: Int = pageLimit) async throws -> ChannelsPage {
        try await get("/channels", query: [
            URLQueryItem(name: "prefix", value: prefix),
            URLQueryItem(name: "after", value: after),
            URLQueryItem(name: "limit", value: String(limit)),
        ])
    }

    /// A channel's threads, by their latest activity.
    public func threads(channel: String, after: String? = nil, limit: Int = pageLimit) async throws -> ThreadsPage {
        try await get("/threads", query: [
            URLQueryItem(name: "channel", value: channel),
            URLQueryItem(name: "after", value: after),
            URLQueryItem(name: "limit", value: String(limit)),
        ])
    }

    /// One thread, with its replies.
    public func thread(id: String, after: String? = nil, limit: Int = 500) async throws -> ThreadDetail {
        try await get("/messages/\(id)", query: [
            URLQueryItem(name: "after", value: after),
            URLQueryItem(name: "limit", value: String(limit)),
        ])
    }

    /// The board's tasks, oldest first.
    public func tasks(
        channel: String? = nil,
        state: String? = "open",
        after: String? = nil,
        limit: Int = pageLimit
    ) async throws -> TasksPage {
        try await get("/tasks", query: [
            URLQueryItem(name: "channel", value: channel),
            URLQueryItem(name: "state", value: state),
            URLQueryItem(name: "after", value: after),
            URLQueryItem(name: "limit", value: String(limit)),
        ])
    }

    /// Posts a new thread in a channel.
    @discardableResult
    public func post(channel: String, text: String, labels: [String: String] = [:]) async throws -> BoardMessage {
        try await send("POST", "/messages", body: [
            "channel": channel,
            "text": text,
            "labels": labels,
        ])
    }

    /// Replies in a thread.
    ///
    /// `after` names the newest message the caller read: when another has come since, the board
    /// refuses the reply rather than posting it into the wrong place.
    @discardableResult
    public func reply(threadID: String, text: String, after: String? = nil) async throws -> BoardMessage {
        var body: [String: Any] = [
            "re": threadID,
            "text": text,
        ]
        if let after {
            body["after"] = after
        }
        return try await send("POST", "/messages", body: body)
    }

    /// Holds a task for a while.
    @discardableResult
    public func claimTask(id: String, lease: Int? = nil) async throws -> BoardMessage {
        var body: [String: Any] = [:]
        if let lease {
            body["lease"] = lease
        }
        return try await send("POST", "/tasks/\(id)/claim", body: body)
    }

    /// Gives a held task back.
    public func releaseTask(id: String) async throws {
        try await sendVoid("POST", "/tasks/\(id)/release", body: [:])
    }

    /// Finishes a held task, with what it finished with.
    public func completeTask(id: String, result: String? = nil) async throws {
        var body: [String: Any] = [:]
        if let result {
            body["result"] = result
        }
        try await sendVoid("POST", "/tasks/\(id)/complete", body: body)
    }

    // MARK: - Requests

    private func get<T: Decodable>(_ endpoint: String, query: [URLQueryItem] = []) async throws -> T {
        let request = try makeRequest(method: "GET", endpoint: endpoint, query: query, body: nil)
        let data = try await perform(request)
        return try decode(data)
    }

    private func send<T: Decodable>(_ method: String, _ endpoint: String, body: [String: Any]) async throws -> T {
        let request = try makeRequest(method: method, endpoint: endpoint, query: [], body: body)
        let data = try await perform(request)
        return try decode(data)
    }

    private func sendVoid(_ method: String, _ endpoint: String, body: [String: Any]) async throws {
        let request = try makeRequest(method: method, endpoint: endpoint, query: [], body: body)
        _ = try await perform(request)
    }

    private func makeRequest(
        method: String,
        endpoint: String,
        query: [URLQueryItem],
        body: [String: Any]?
    ) throws -> URLRequest {
        guard var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false) else {
            throw BoardError(code: "bad_url", message: "The board's address is not a URL.")
        }
        // The board may live under a path of its own, such as /api/board.
        var basePath = components.path
        if basePath.hasSuffix("/") { basePath.removeLast() }
        components.path = basePath + (endpoint.hasPrefix("/") ? endpoint : "/" + endpoint)
        components.queryItems = query.filter { $0.value != nil }
        guard let url = components.url else {
            throw BoardError(code: "bad_url", message: "The board's address is not a URL.")
        }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        if let body {
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        return request
    }

    private func perform(_ request: URLRequest) async throws -> Data {
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch {
            throw BoardError(code: "unreachable", message: "Could not reach the board: \(error.localizedDescription)")
        }
        guard let http = response as? HTTPURLResponse else {
            throw BoardError(code: "no_response", message: "The board answered with nothing.")
        }
        guard (200..<300).contains(http.statusCode) else {
            throw boardError(status: http.statusCode, data: data)
        }
        return data
    }

    private func boardError(status: Int, data: Data) -> BoardError {
        if let body = try? JSONDecoder().decode(BoardError.APIErrorBody.self, from: data) {
            return BoardError(
                code: body.error.code,
                message: body.error.message,
                status: status,
                hint: body.error.hint
            )
        }
        let text = String(data: data, encoding: .utf8) ?? ""
        return BoardError(
            code: "http_\(status)",
            message: text.isEmpty ? "The board answered \(status)." : text,
            status: status
        )
    }

    /// Decodes what the board answered, whichever shape it wrote it in.
    private func decode<T: Decodable>(_ data: Data) throws -> T {
        let decoder = JSONDecoder()
        if let value = try? decoder.decode(T.self, from: data) {
            return value
        }
        // A write may answer the thing it made, or the thing it made under a key.
        for wrapper in ["message", "task"] {
            if let boxed = try? decoder.decode([String: T].self, from: data), let value = boxed[wrapper] {
                return value
            }
        }
        do {
            return try decoder.decode(T.self, from: data)
        } catch {
            throw BoardError(code: "bad_answer", message: "The board answered in a shape the app does not read.")
        }
    }
}
