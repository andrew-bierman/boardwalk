import Foundation
import XCTest
@testable import BoardwalkKit

/// The credential is read the way the CLI reads it, and never says what it holds.
///
/// Every test reads and writes its own directory, so a test never touches the real token on
/// the machine it runs on, and never prints one.
final class BoardCredentialTests: XCTestCase {
    private var directory: URL!
    private var location: BoardCredentialStore.Location!

    override func setUpWithError() throws {
        directory = URL(fileURLWithPath: NSTemporaryDirectory())
            .appendingPathComponent("boardwalk-credential-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        location = BoardCredentialStore.Location(
            cliTokenFile: directory.appendingPathComponent("cli-board-token"),
            appTokenFile: directory.appendingPathComponent("app-board-token"),
            appURLFile: directory.appendingPathComponent("app-board-url")
        )
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: directory)
    }

    private func load(environment: [String: String] = [:]) throws -> BoardCredential {
        try BoardCredentialStore.load(
            environment: environment,
            location: location,
            useKeychain: false
        )
    }

    func testTheEnvironmentWinsOverEverything() throws {
        let credential = try load(environment: ["BOARD_TOKEN": "env-token"])
        XCTAssertEqual(credential.token, "env-token")
        XCTAssertEqual(credential.source, .environment)
    }

    func testTheAddressComesFromTheEnvironment() throws {
        let credential = try load(
            environment: ["BOARD_URL": "https://board.example.com/api/board", "BOARD_TOKEN": "t"]
        )
        XCTAssertEqual(credential.url.absoluteString, "https://board.example.com/api/board")
    }

    func testTheDefaultAddressIsTheBoardsOwn() throws {
        let credential = try load(environment: ["BOARD_TOKEN": "t"])
        XCTAssertEqual(credential.url, BoardCredential.defaultBoardURL)
    }

    func testTheCLIsTokenFileIsRead() throws {
        try "file-token".write(to: location.cliTokenFile!, atomically: true, encoding: .utf8)
        let credential = try load()
        XCTAssertEqual(credential.token, "file-token")
        XCTAssertEqual(credential.source, .file(location.cliTokenFile!))
    }

    func testATokenFileMayHoldTheAddressWithTheToken() throws {
        try "https://board.example.com/api/board file-token".write(
            to: location.appTokenFile,
            atomically: true,
            encoding: .utf8
        )
        let credential = try load()
        XCTAssertEqual(credential.token, "file-token")
        XCTAssertEqual(credential.source, .file(location.appTokenFile))
    }

    func testNoTokenAnywhereFails() throws {
        XCTAssertThrowsError(try load()) { error in
            guard case BoardCredentialStore.Failure.noToken = error else {
                return XCTFail("expected noToken, got \(error)")
            }
        }
    }

    func testTheDescriptionNeverCarriesTheToken() {
        let credential = BoardCredential(
            url: BoardCredential.defaultBoardURL,
            token: "super-secret-token"
        )
        XCTAssertFalse(credential.redactedDescription.contains("super-secret-token"))
    }

    func testASavedTokenIsReadBack() throws {
        try BoardCredentialStore.save(
            token: "saved-token",
            url: URL(string: "https://board.example.com"),
            location: location
        )
        let credential = try load()
        XCTAssertEqual(credential.token, "saved-token")
        XCTAssertEqual(credential.url.absoluteString, "https://board.example.com")
    }

    func testASavedTokenIsOnlyItsOwnerWhoMayReadIt() throws {
        try BoardCredentialStore.save(
            token: "saved-token",
            url: nil,
            location: location
        )
        let attributes = try FileManager.default.attributesOfItem(atPath: location.appTokenFile.path)
        let permissions = try XCTUnwrap(attributes[.posixPermissions] as? NSNumber)
        XCTAssertEqual(permissions.int16Value, 0o600)
    }

    func testTheTokenIsTakenAwayAgain() throws {
        try BoardCredentialStore.save(token: "saved-token", url: nil, location: location)
        BoardCredentialStore.forget(location: location)
        XCTAssertThrowsError(try load())
    }
}