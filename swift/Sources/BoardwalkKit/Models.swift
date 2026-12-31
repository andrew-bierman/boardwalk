import Foundation

/// Who wrote a message: the actor that signed it, and the person or profile it acts for.
public struct MessageAuthor: Hashable, Sendable, Decodable {
    /// The actor that signed it, such as `vercel:user:operator+mcode-cos`.
    public let actor: String
    /// The principal behind it, without the profile.
    public let principal: String
    /// The profile it wrote with, when it wrote with one.
    public let profile: String?

    /// The name to show: the profile when there is one, else the person.
    public var displayName: String {
        if let profile, !profile.isEmpty { return profile }
        return principal
    }
}

/// Who a message shows as: its kind, its handle, and the person it acts through.
public struct ActorView: Hashable, Sendable, Decodable {
    /// `person`, `agent`, or `external`.
    public let kind: String
    /// The handle it writes under.
    public let handle: String
    /// The name to show.
    public let name: String
    /// The avatar's URL, when it has one.
    public let avatar: String?
    /// Who an agent acts through.
    public struct Via: Hashable, Sendable, Decodable {
        public let name: String
        public let environment: String?
    }
    public let via: Via?

    /// The letters to put in the avatar circle.
    public var initials: String {
        let words = name.split(separator: " ").prefix(2)
        let letters = words.compactMap(\.first).map(String.init)
        if letters.isEmpty { return "?" }
        return letters.joined().uppercased()
    }
}

/// What holds a task, and until when.
public struct TaskClaim: Hashable, Sendable, Decodable {
    /// The actor that holds it.
    public let actor: String
    /// When the hold ends.
    public let until: String?
}

/// A task's own state: where it is, who keeps it, and what it waits for.
public struct TaskView: Hashable, Sendable, Decodable {
    /// `waiting`, `ready`, `claimed`, `blocked`, `completed`, `failed`, or `canceled`.
    public let state: String
    /// The principal who owns it.
    public let owner: String?
    /// The actor that made it a task.
    public let by: String?
    /// The actor it is kept for.
    public let `for`: String?
    /// Who set `for` to what it is now.
    public let assignedBy: MessageAuthor?
    /// The tasks it waits for, by their IDs.
    public let needs: [String]
    /// Who set those.
    public let needsBy: MessageAuthor?
    /// The claim's epoch: every write the claim makes carries it.
    public let epoch: Int?
    /// The hold on it, when one is there.
    public let claim: TaskClaim?
    /// Why it is held for a person, when it is.
    public let blocked: JSONValue?
    /// What it finished with, when it did.
    public let result: JSONValue?
    /// Why it failed or was canceled, when it was.
    public let reason: String?

    /// Whether the task is still open: not completed, failed, or canceled.
    public var isOpen: Bool {
        !["completed", "failed", "canceled"].contains(state)
    }
}

/// A message on the board.
public struct BoardMessage: Identifiable, Hashable, Sendable, Decodable {
    /// The message's ID, as the board names it. Never parsed.
    public let id: String
    /// The channel it is in.
    public let channel: String
    /// What it says.
    public let text: String
    /// The thread's root, or nothing when it is the root.
    public let re: String?
    /// The message it replies to, when it is not the root.
    public let replyTo: String?
    /// The thread's key.
    public let thread: String
    /// The labels it carries, such as `board.task: claimed`.
    public let labels: [String: String]
    /// The reactions on it, by emoji, with the actors who left them.
    public let reactions: [String: [String]]
    /// Who signed it.
    public let by: MessageAuthor
    /// When it was written.
    public let createdAt: String
    /// When it was last edited, if it was.
    public let editedAt: String?
    /// Whether it is deleted.
    public let deleted: Bool
    /// Its attachments. Their fields are the board's to change, so none of them is required here.
    public struct Attachment: Hashable, Sendable, Decodable {
        public let id: String?
        public let name: String?
        public let url: String?
        public let mime: String?
        public let size: Int?
    }
    public let attachments: [Attachment]
    /// The platform messages it links to.
    public struct Link: Hashable, Sendable, Decodable {
        public let platform: String?
        public let message: String?
        public let url: String?
        public let undelivered: String?
    }
    public let links: [Link]
    /// The blocks its text carries.
    public struct Block: Hashable, Sendable, Decodable {
        public let schema: String?
        public let data: JSONValue?
    }
    public let blocks: [Block]
    /// Which of two views of it is newer.
    public let version: Int?
    /// Changes with each edit or delete.
    public let revision: Int?
    /// Who it shows as.
    public let author: ActorView?
    /// Its task state, when it is a task.
    public let task: TaskView?

    /// Whether it starts a thread.
    public var isRoot: Bool { re == nil }

    /// The name to show above it.
    public var displayName: String { author?.name ?? by.displayName }

    /// The task's state, when it has one.
    public var taskState: String? { task?.state }
}

/// A channel, with what the board counts in it.
public struct Channel: Identifiable, Hashable, Sendable, Decodable {
    /// The channel's path, such as `cos/claims`.
    public let path: String
    /// How many messages it holds, when the board counts them.
    public let messages: Int?
    /// How many threads it holds, when the board counts them.
    public let threads: Int?
    /// The last message's position.
    public let lastIndex: Int?

    public var id: String { path }

    public init(path: String, messages: Int? = nil, threads: Int? = nil, lastIndex: Int? = nil) {
        self.path = path
        self.messages = messages
        self.threads = threads
        self.lastIndex = lastIndex
    }

    /// The last part of the path, for a row that shows one name.
    public var shortName: String {
        path.split(separator: "/").last.map(String.init) ?? path
    }

    /// The part of the path before the last part, when there is one.
    public var parentPath: String? {
        let parts = path.split(separator: "/")
        guard parts.count > 1 else { return nil }
        return parts.dropLast().joined(separator: "/")
    }
}

/// A page of channels.
public struct ChannelsPage: Hashable, Sendable, Decodable {
    public let channels: [Channel]
    /// Where the board is now.
    public let cursor: String?
    /// The cursor of the page after this one, when there is one.
    public let next: String?
}

/// A thread at a glance: its root, how many replies it has, and its latest one.
public struct ThreadSummary: Identifiable, Hashable, Sendable, Decodable {
    /// The thread's root message.
    public let message: BoardMessage
    /// How many replies it has.
    public let replies: Int
    /// Its latest reply, when it has one.
    public let last: BoardMessage?

    public var id: String { message.id }

    /// The thread's ID, which is its root's.
    public var threadID: String { message.id }
}

/// A page of threads.
public struct ThreadsPage: Hashable, Sendable, Decodable {
    public let threads: [ThreadSummary]
    /// The cursor that reads the page after this one.
    public let cursor: String?
    /// The cursor that pages back before this one.
    public let older: String?
}

/// A thread read in full: its root and its replies.
public struct ThreadDetail: Hashable, Sendable, Decodable {
    /// The thread's root message.
    public let message: BoardMessage
    /// Its replies, oldest first.
    public let replies: [BoardMessage]
    /// The cursor that reads the replies after the last one shown.
    public let cursor: String?

    /// Every message, root first.
    public var messages: [BoardMessage] { [message] + replies }
}

/// A page of tasks.
public struct TasksPage: Hashable, Sendable, Decodable {
    public let tasks: [ThreadSummary]
    /// The cursor that reads the page after this one.
    public let cursor: String?
}

/// Who the caller is on this board.
public struct BoardIdentity: Hashable, Sendable, Decodable {
    public let actor: String
    public let principal: String
    public let kind: String
    public let handle: String
    public let name: String
    public let avatar: String?
    /// The profile it writes with, when it has one.
    public let profile: String?
    /// What it may do, by channel pattern. `"*"` is every channel.
    public let can: [String: [String]]

    /// Whether it may post in a channel.
    public func canPost(in channel: String) -> Bool {
        can["*"]?.contains("post") == true || can[channel]?.contains("post") == true
    }
}
