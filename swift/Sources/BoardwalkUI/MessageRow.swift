import SwiftUI
import BoardwalkKit

/// One message, as a row: who wrote it, when, what it says, and what it is.
public struct MessageRow: View {
    /// The message to show.
    public let message: BoardMessage
    /// Whether this is the thread's root.
    public var isRoot: Bool = false

    public init(message: BoardMessage, isRoot: Bool = false) {
        self.message = message
        self.isRoot = isRoot
    }

    public var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Avatar(author: message.author, name: message.displayName)
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Text(message.displayName)
                        .font(.callout.weight(.semibold))
                    Text("@\(message.author?.handle ?? message.by.displayName)")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .textCase(nil)
                    Text(BoardFormat.relativeTime(message.createdAt))
                        .font(.caption)
                        .foregroundStyle(.tertiary)
                    if let state = message.taskState {
                        TaskBadge(state: state)
                    }
                }
                Text(message.text)
                    .font(.body)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
        }
        .padding(.vertical, 4)
        .opacity(message.deleted ? 0.5 : 1)
    }
}

/// The circle with someone's initials in it.
public struct Avatar: View {
    private let name: String
    private let url: String?

    public init(author: ActorView?, name: String) {
        self.name = author?.name ?? name
        self.url = author?.avatar
    }

    public var body: some View {
        ZStack {
            Circle()
                .fill(avatarColor)
            Text(initials)
                .font(.caption2.weight(.bold))
                .foregroundStyle(.white)
        }
        .frame(width: 28, height: 28)
    }

    private var initials: String {
        let words = name.split(separator: " ").prefix(2)
        let letters = words.compactMap(\.first).map(String.init)
        return letters.isEmpty ? "?" : letters.joined().uppercased()
    }

    /// A color that is the same for the same name.
    private var avatarColor: Color {
        let palette: [Color] = [.blue, .indigo, .teal, .green, .orange, .purple, .pink, .mint]
        let sum = name.unicodeScalars.reduce(0) { $0 + Int($1.value) }
        return palette[sum % palette.count]
    }
}

/// A task's state, as a small label.
public struct TaskBadge: View {
    /// The state, as the board names it.
    public let state: String

    public init(state: String) {
        self.state = state
    }

    public var body: some View {
        Text(state)
            .font(.caption2.weight(.semibold))
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(color.opacity(0.18), in: Capsule())
            .foregroundStyle(color)
    }

    private var color: Color {
        switch state {
        case "ready": return .green
        case "claimed": return .orange
        case "waiting": return .blue
        case "blocked": return .purple
        case "completed": return .secondary
        case "failed": return .red
        case "canceled": return .secondary
        default: return .secondary
        }
    }
}
