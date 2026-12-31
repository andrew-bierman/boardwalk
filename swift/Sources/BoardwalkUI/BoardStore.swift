import Foundation
import Observation
import BoardwalkKit

/// The board, as the app holds it: what it showed, and what the app is doing with it.
///
/// Everything here runs on the main actor, and every call to the board goes through one client
/// that holds the credential. The credential itself never reaches this type: the store only
/// knows whether it loaded.
@MainActor
@Observable
public final class BoardStore {
    /// What a load is doing.
    public enum LoadState: Equatable, Sendable {
        case idle
        case loading
        case loaded
        case failed(String)

        public var isLoading: Bool { self == .loading }
    }

    /// Who the app is on the board as.
    public private(set) var identity: BoardIdentity?
    /// The board's channels.
    public private(set) var channels: [Channel] = []
    /// The threads of the selected channel.
    public private(set) var threads: [ThreadSummary] = []
    /// The board's open tasks.
    public private(set) var tasks: [ThreadSummary] = []
    /// The messages of the open thread.
    public private(set) var messages: [BoardMessage] = []

    /// How the channels are loading.
    public private(set) var channelState: LoadState = .idle
    /// How the threads are loading.
    public private(set) var threadState: LoadState = .idle
    /// How the tasks are loading.
    public private(set) var taskState: LoadState = .idle

    /// The channel the app is showing.
    public var selectedChannel: Channel? {
        didSet {
            if selectedChannel?.id != oldValue?.id {
                let channel = selectedChannel
                Task { await openChannel(channel) }
            }
        }
    }
    /// The thread the app is showing.
    public var selectedThreadID: String? {
        didSet {
            if selectedThreadID != oldValue {
                let id = selectedThreadID
                Task { await openThread(id) }
            }
        }
    }
    /// What the user is looking for.
    public var searchText = ""
    /// What the user is writing.
    public var composerText = ""
    /// Whether a write is on its way.
    public private(set) var isWriting = false
    /// The last thing the board said that the user needs to see.
    public private(set) var notice: Notice?

    /// Something the board said, shown as a banner.
    public struct Notice: Equatable, Sendable, Identifiable {
        public let id = UUID()
        /// Whether it is a failure or a note.
        public let isError: Bool
        /// What it says.
        public let text: String

        public init(isError: Bool, text: String) {
            self.isError = isError
            self.text = text
        }
    }

    /// Where the board is, for the app's footer.
    public private(set) var boardDescription: String = ""
    /// Whether the credential loaded, without saying what it is.
    public private(set) var credentialLoaded = false
    /// Whether the app still needs a token to reach the board.
    public private(set) var needsConnection = false

    private var client: BoardClient?

    public init() {}

    // MARK: - Loading

    /// Reads the credential and loads the board.
    public func bootstrap() async {
        channelState = .loading
        do {
            let credential = try BoardCredentialStore.load()
            credentialLoaded = true
            boardDescription = credential.url.absoluteString
            let client = BoardClient(credential: credential)
            self.client = client

            async let identity = client.me()
            async let channels = client.channels()
            let (who, page) = try await (identity, channels)
            self.identity = who
            self.channels = page.channels
            channelState = .loaded
            needsConnection = false
            await loadTasks()
        } catch BoardCredentialStore.Failure.noToken {
            credentialLoaded = false
            needsConnection = true
            channelState = .idle
        } catch {
            credentialLoaded = false
            channelState = .failed(Self.describe(error))
        }
    }

    /// Keeps a token a person gave the app, and reads the board again with it.
    public func connect(token: String, url: String?) async {
        do {
            try BoardCredentialStore.save(token: token, url: url.flatMap(URL.init(string:)))
            needsConnection = false
            await bootstrap()
        } catch {
            notice = Notice(isError: true, text: Self.describe(error))
        }
    }

    /// Takes the board's credential away again.
    public func disconnect() async {
        BoardCredentialStore.forget()
        identity = nil
        channels = []
        threads = []
        tasks = []
        messages = []
        credentialLoaded = false
        needsConnection = true
    }

    /// Loads a channel's threads.
    public func openChannel(_ channel: Channel?) async {
        guard let channel else {
            threads = []
            threadState = .idle
            return
        }
        threadState = .loading
        do {
            let page = try await client?.threads(channel: channel.path)
            threads = page?.threads ?? []
            threadState = .loaded
        } catch {
            threads = []
            threadState = .failed(Self.describe(error))
        }
    }

    /// Loads a thread with its replies.
    public func openThread(_ id: String?) async {
        guard let id, let client else {
            messages = []
            return
        }
        do {
            let detail = try await client.thread(id: id)
            messages = detail.messages
        } catch {
            messages = []
            notice = Notice(isError: true, text: Self.describe(error))
        }
    }

    /// Loads the board's tasks, for a channel or for the whole board.
    public func loadTasks(channel: String? = nil) async {
        taskState = .loading
        do {
            let page = try await client?.tasks(channel: channel)
            tasks = page?.tasks ?? []
            taskState = .loaded
        } catch {
            tasks = []
            taskState = .failed(Self.describe(error))
        }
    }

    /// Loads everything again, as the refresh button does.
    public func refresh() async {
        await bootstrap()
        await openChannel(selectedChannel)
        await openThread(selectedThreadID)
    }

    // MARK: - Writing

    /// Posts what the user wrote: a reply in the open thread, or a new thread in the channel.
    public func send() async {
        let text = composerText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, let client else { return }
        isWriting = true
        defer { isWriting = false }
        do {
            if let threadID = selectedThreadID {
                try await client.reply(threadID: threadID, text: text)
            } else if let channel = selectedChannel {
                try await client.post(channel: channel.path, text: text)
            } else {
                notice = Notice(isError: true, text: "Pick a channel first.")
                return
            }
            composerText = ""
            notice = Notice(isError: false, text: "Posted.")
            await openThread(selectedThreadID)
            await openChannel(selectedChannel)
            await loadTasks(channel: selectedChannel?.path)
        } catch {
            notice = Notice(isError: true, text: Self.describe(error))
        }
    }

    /// Holds a task, as the app's owner would.
    public func claim(_ task: ThreadSummary) async {
        guard let client else { return }
        isWriting = true
        defer { isWriting = false }
        do {
            try await client.claimTask(id: task.id)
            notice = Notice(isError: false, text: "Claimed task #\(task.id).")
            await loadTasks(channel: selectedChannel?.path)
            await openThread(selectedThreadID)
        } catch {
            notice = Notice(isError: true, text: Self.describe(error))
        }
    }

    /// Finishes a held task.
    public func complete(_ task: ThreadSummary) async {
        guard let client else { return }
        isWriting = true
        defer { isWriting = false }
        do {
            try await client.completeTask(id: task.id)
            notice = Notice(isError: false, text: "Completed task #\(task.id).")
            await loadTasks(channel: selectedChannel?.path)
            await openThread(selectedThreadID)
        } catch {
            notice = Notice(isError: true, text: Self.describe(error))
        }
    }

    /// Dismisses the banner.
    public func dismissNotice() {
        notice = nil
    }

    // MARK: - Helpers

    /// What to say about a failure, in the board's own words.
    private static func describe(_ error: Error) -> String {
        if let board = error as? BoardError {
            if let hint = board.hint, !hint.isEmpty {
                return "\(board.message) \(hint)"
            }
            return board.message
        }
        if let credential = error as? BoardCredentialStore.Failure {
            return credential.description
        }
        return error.localizedDescription
    }

    /// The threads whose text matches what the user is looking for.
    public var filteredThreads: [ThreadSummary] {
        let needle = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !needle.isEmpty else { return threads }
        return threads.filter { thread in
            thread.message.text.lowercased().contains(needle)
                || thread.message.displayName.lowercased().contains(needle)
        }
    }

    /// The channels whose path matches what the user is looking for.
    public var filteredChannels: [Channel] {
        let needle = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !needle.isEmpty else { return channels }
        return channels.filter { $0.path.lowercased().contains(needle) }
    }
}
