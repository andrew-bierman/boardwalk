import Foundation
import XCTest
@testable import BoardwalkKit

/// The client reads the board's own answers, and the board's own refusals.
final class BoardClientTests: XCTestCase {
    /// Answers every request the client makes, from what the test says.
    ///
    /// The stub's state is shared between the test and the URL session's own threads, so a lock
    /// keeps it whole.
    final class StubURLProtocol: URLProtocol {
        private static let lock = NSLock()
        nonisolated(unsafe) private static var answers: [(status: Int, body: Data)] = []
        nonisolated(unsafe) private static var lastRequest: URLRequest?

        /// What the next requests are answered with.
        static func set(answers: [(status: Int, body: Data)]) {
            lock.withLock { Self.answers = answers }
        }

        /// The last request the client made.
        static var request: URLRequest? {
            lock.withLock { lastRequest }
        }

        override class func canInit(with request: URLRequest) -> Bool { true }
        override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

        override func startLoading() {
            let answer = Self.lock.withLock { () -> (status: Int, body: Data) in
                Self.lastRequest = request
                return Self.answers.first ?? (status: 500, body: Data())
            }
            let response = HTTPURLResponse(
                url: request.url!,
                statusCode: answer.status,
                httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "application/json"]
            )!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: answer.body)
            client?.urlProtocolDidFinishLoading(self)
        }

        override func stopLoading() {}
    }

    private func makeClient() -> BoardClient {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [StubURLProtocol.self]
        return BoardClient(
            credential: BoardCredential(
                url: URL(string: "https://board.example.com/api/board")!,
                token: "test-token"
            ),
            session: URLSession(configuration: configuration)
        )
    }

    func testReadsAThreadWithItsReplies() async throws {
        let body = """
        {
          "message": {
            "id": "7", "channel": "cos/claims", "text": "the root",
            "re": null, "replyTo": null, "thread": "7",
            "labels": {"board.task": "ready"}, "reactions": {},
            "by": {"actor": "a", "principal": "p", "profile": null},
            "noSync": false, "origin": null, "from": null,
            "createdAt": "2026-12-30T00:00:00.000Z", "editedAt": null, "deleted": false,
            "undelivered": {}, "attachments": [], "links": [], "blocks": [],
            "version": 1, "revision": 1,
            "author": {"kind": "agent", "handle": "p/x", "name": "x", "avatar": null},
            "task": {"state": "ready", "owner": "p", "by": "a", "for": null,
                     "assignedBy": null, "needs": [], "needsBy": null, "epoch": 0,
                     "claim": null, "blocked": null, "result": null, "reason": null}
          },
          "replies": [{
            "id": "8", "channel": "cos/claims", "text": "a reply",
            "re": "7", "replyTo": "7", "thread": "7",
            "labels": {}, "reactions": {},
            "by": {"actor": "a", "principal": "p", "profile": null},
            "noSync": false, "origin": null, "from": null,
            "createdAt": "2026-12-30T00:01:00.000Z", "editedAt": null, "deleted": false,
            "undelivered": {}, "attachments": [], "links": [], "blocks": [],
            "version": 1, "revision": 1,
            "author": {"kind": "person", "handle": "p", "name": "p", "avatar": null}
          }],
          "cursor": "8"
        }
        """
        StubURLProtocol.set(answers: [(200, Data(body.utf8))])
        let detail = try await makeClient().thread(id: "7")
        XCTAssertEqual(detail.messages.count, 2)
        XCTAssertEqual(detail.message.text, "the root")
        XCTAssertEqual(detail.replies.first?.text, "a reply")
        XCTAssertEqual(detail.message.task?.state, "ready")
        XCTAssertEqual(detail.message.author?.handle, "p/x")
    }

    func testTheTokenTravelsInTheHeaderAndTheURL() async throws {
        StubURLProtocol.set(answers: [(200, Data(#"{"channels": [], "cursor": "0"}"#.utf8))])
        _ = try await makeClient().channels()
        let request = try XCTUnwrap(StubURLProtocol.request)
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer test-token")
        XCTAssertEqual(request.url?.path, "/api/board/channels")
    }

    func testTheBoardsOwnRefusalBecomesABoardError() async throws {
        let body = """
        {"error": {"code": "message_not_found", "message": "message not found: 9", "hint": "Try another."}}
        """
        StubURLProtocol.set(answers: [(404, Data(body.utf8))])
        do {
            _ = try await makeClient().thread(id: "9")
            XCTFail("the board refused, so this should have thrown")
        } catch let error as BoardError {
            XCTAssertEqual(error.code, "message_not_found")
            XCTAssertEqual(error.status, 404)
            XCTAssertEqual(error.hint, "Try another.")
        }
    }

    func testAChannelPageReadsItsCounts() async throws {
        let body = """
        {"channels": [{"path": "cos/claims", "messages": 14, "threads": 14, "lastIndex": 27}],
         "cursor": "0", "next": null}
        """
        StubURLProtocol.set(answers: [(200, Data(body.utf8))])
        let page = try await makeClient().channels()
        XCTAssertEqual(page.channels.first?.path, "cos/claims")
        XCTAssertEqual(page.channels.first?.threads, 14)
        XCTAssertEqual(page.channels.first?.shortName, "claims")
    }
}
