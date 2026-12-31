import BoardwalkKit

/// Where the app is: a channel, a thread in it, or the board's tasks.
public enum BoardRoute: Hashable, Sendable {
    case channel(Channel)
    case thread(String)
    case tasks
}
