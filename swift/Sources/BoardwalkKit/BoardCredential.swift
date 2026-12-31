import Foundation
#if canImport(Security)
import Security
#endif

/// The board's address and the credential that opens it.
///
/// The credential is read at runtime, never written into the app, and never part of a
/// description that a person or a log reads: the token is only ever a request header.
public struct BoardCredential: Sendable {
    /// Where the board is.
    public let url: URL
    /// The token that opens it.
    public let token: String
    /// Where the credential came from.
    public let source: Source

    /// Where a credential came from.
    public enum Source: Sendable, Equatable {
        /// The environment, the way the CLI honors `BOARD_TOKEN`.
        case environment
        /// A file the credential was read from.
        case file(URL)
        /// The keychain, on a device that has one for the app.
        case keychain
    }

    /// The board the CLI reaches when nothing else says.
    public static let defaultBoardURL = URL(string: "https://boardwalk.abbierman101.workers.dev")!

    public init(url: URL, token: String, source: Source = .environment) {
        self.url = url
        self.token = token
        self.source = source
    }

    /// A description that says where the credential came from, and never what it is.
    public var redactedDescription: String {
        "Boardwalk board at \(url.absoluteString) (token loaded, not shown)"
    }
}

/// Where the app keeps, and finds, the board's credential.
public enum BoardCredentialStore {
    /// The keychain service the app keeps a token in, on a device with one.
    public static let keychainService = "boardwalk.board-token"
    /// The keychain account the token is under.
    public static let keychainAccount = "board-token"

    /// Where a credential may live.
    ///
    /// The app reads the CLI's own token file when it runs on the CLI's machine, and keeps a
    /// token a person gave it in the app's own store. A test points both somewhere of its own.
    public struct Location: Sendable {
        /// The CLI's token file, where there is one.
        public var cliTokenFile: URL?
        /// The file the app keeps a token in.
        public var appTokenFile: URL
        /// The file the app keeps the board's address in.
        public var appURLFile: URL

        public init(cliTokenFile: URL?, appTokenFile: URL, appURLFile: URL) {
            self.cliTokenFile = cliTokenFile
            self.appTokenFile = appTokenFile
            self.appURLFile = appURLFile
        }

        /// Where the credential lives on this machine, as it is.
        public static func standard(fileManager: FileManager = .default) -> Location {
            Location(
                cliTokenFile: cliTokenFileURL(fileManager: fileManager),
                appTokenFile: appTokenFileURL(fileManager: fileManager),
                appURLFile: appURLFileURL(fileManager: fileManager)
            )
        }
    }

    /// What went wrong when the credential could not be found.
    public enum Failure: Error, CustomStringConvertible {
        /// No token anywhere.
        case noToken
        /// The token file could not be read.
        case unreadableTokenFile(String)
        /// The address is not a URL.
        case badURL(String)

        public var description: String {
            switch self {
            case .noToken:
                return "No board token yet. Add one in the app, or put one in the CLI's token file."
            case .unreadableTokenFile(let reason):
                return "Could not read the board token file: \(reason)"
            case .badURL(let value):
                return "Not a board URL: \(value)"
            }
        }
    }

    // MARK: - Where the credential lives

    /// The CLI's token file: the one the `vb` CLI reads.
    ///
    /// A phone has no home directory to keep it in, so it is macOS's file alone.
    public static func cliTokenFileURL(fileManager: FileManager = .default) -> URL? {
        #if os(macOS)
        return fileManager.homeDirectoryForCurrentUser
            .appendingPathComponent(".config", isDirectory: true)
            .appendingPathComponent("boardwalk", isDirectory: true)
            .appendingPathComponent("board-token", isDirectory: false)
        #else
        return nil
        #endif
    }

    /// The file the app keeps a token in, when a person gives it one.
    public static func appTokenFileURL(fileManager: FileManager = .default) -> URL {
        appDirectory(fileManager: fileManager)
            .appendingPathComponent("board-token", isDirectory: false)
    }

    /// The file the board's address is kept in, beside the app's token.
    public static func appURLFileURL(fileManager: FileManager = .default) -> URL {
        appDirectory(fileManager: fileManager)
            .appendingPathComponent("board-url", isDirectory: false)
    }

    /// The app's own directory: where it keeps what a person gives it.
    public static func appDirectory(fileManager: FileManager = .default) -> URL {
        #if os(macOS)
        let base = fileManager.homeDirectoryForCurrentUser
            .appendingPathComponent("Library", isDirectory: true)
            .appendingPathComponent("Application Support", isDirectory: true)
        #else
        let base = fileManager.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSTemporaryDirectory(), isDirectory: true)
        #endif
        return base.appendingPathComponent("Boardwalk", isDirectory: true)
    }

    // MARK: - Reading

    /// Reads the credential the way the CLI reads it, and a little further.
    ///
    /// The token comes from `BOARD_TOKEN` when it is set, from the CLI's token file when the
    /// app runs on the same machine as the CLI, and from the app's own store after that.
    /// The address comes from `BOARD_URL`, then from a file beside the token, and from the
    /// board the CLI reaches by default last.
    public static func load(
        environment: [String: String] = ProcessInfo.processInfo.environment,
        location: Location = .standard(),
        useKeychain: Bool = true,
        fileManager: FileManager = .default
    ) throws -> BoardCredential {
        let url = try resolveURL(environment: environment, location: location)
        let token = try resolveToken(
            environment: environment,
            location: location,
            useKeychain: useKeychain,
            fileManager: fileManager
        )
        return BoardCredential(url: url, token: token.token, source: token.source)
    }

    private static func resolveURL(
        environment: [String: String],
        location: Location
    ) throws -> URL {
        if let fromEnvironment = environment["BOARD_URL"], !fromEnvironment.isEmpty {
            guard let url = URL(string: fromEnvironment) else {
                throw Failure.badURL(fromEnvironment)
            }
            return url
        }
        if let text = try? String(contentsOf: location.appURLFile, encoding: .utf8) {
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty, let url = URL(string: trimmed) {
                return url
            }
        }
        return BoardCredential.defaultBoardURL
    }

    private static func resolveToken(
        environment: [String: String],
        location: Location,
        useKeychain: Bool,
        fileManager: FileManager
    ) throws -> (token: String, source: BoardCredential.Source) {
        if let fromEnvironment = environment["BOARD_TOKEN"], !fromEnvironment.isEmpty {
            return (
                fromEnvironment.trimmingCharacters(in: .whitespacesAndNewlines),
                .environment
            )
        }
        var candidates: [URL] = []
        if let cliFile = location.cliTokenFile {
            candidates.append(cliFile)
        }
        candidates.append(location.appTokenFile)
        for file in candidates {
            guard fileManager.fileExists(atPath: file.path) else { continue }
            guard let contents = try? String(contentsOf: file, encoding: .utf8) else { continue }
            // The file holds the token, and may hold the board's address with it: "url token".
            let fields = contents.split(whereSeparator: \.isWhitespace).map(String.init)
            guard let token = fields.last, !token.isEmpty else { continue }
            return (token, .file(file))
        }
        if useKeychain, let token = keychainToken() {
            return (token, .keychain)
        }
        throw Failure.noToken
    }

    // MARK: - Writing

    /// Keeps a token a person gave the app, in the app's own store.
    public static func save(
        token: String,
        url: URL?,
        location: Location = .standard(),
        fileManager: FileManager = .default
    ) throws {
        let trimmed = token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { throw Failure.noToken }
        try fileManager.createDirectory(
            at: location.appTokenFile.deletingLastPathComponent(),
            withIntermediateDirectories: true
        )
        try Data(trimmed.utf8).write(to: location.appTokenFile, options: [.atomic])
        // The token file is a secret: only the person who owns it may read it.
        try? fileManager.setAttributes(
            [.posixPermissions: 0o600],
            ofItemAtPath: location.appTokenFile.path
        )
        if let url {
            try Data(url.absoluteString.utf8).write(to: location.appURLFile, options: [.atomic])
        }
        #if canImport(Security)
        saveInKeychain(token: trimmed)
        #endif
    }

    /// Takes the token away again.
    public static func forget(location: Location = .standard(), fileManager: FileManager = .default) {
        try? fileManager.removeItem(at: location.appTokenFile)
        #if canImport(Security)
        deleteFromKeychain()
        #endif
    }

    // MARK: - The keychain

    private static func keychainToken() -> String? {
        #if canImport(Security)
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: keychainAccount,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var item: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess,
              let data = item as? Data,
              let text = String(data: data, encoding: .utf8),
              !text.isEmpty
        else { return nil }
        return text
        #else
        return nil
        #endif
    }

    private static func saveInKeychain(token: String) {
        #if canImport(Security)
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: keychainAccount,
        ]
        let attributes: [String: Any] = [
            kSecValueData as String: Data(token.utf8),
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlock,
        ]
        let status = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        if status == errSecItemNotFound {
            var insert = query
            insert.merge(attributes) { current, _ in current }
            SecItemAdd(insert as CFDictionary, nil)
        }
        #endif
    }

    private static func deleteFromKeychain() {
        #if canImport(Security)
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: keychainAccount,
        ]
        SecItemDelete(query as CFDictionary)
        #endif
    }
}