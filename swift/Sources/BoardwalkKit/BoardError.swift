import Foundation

/// What went wrong talking to the board.
///
/// A board's own words are kept as it said them: its code is what a program branches on, its
/// message is what a person reads.
public struct BoardError: Error, Hashable, Sendable {
    /// The board's code, such as `message_not_found`. Empty when the failure was ours.
    public let code: String
    /// The board's message, or what went wrong on our side.
    public let message: String
    /// The HTTP status the board answered with, when it answered at all.
    public let status: Int?
    /// What the board says fixes it, when it says.
    public let hint: String?

    public init(code: String, message: String, status: Int? = nil, hint: String? = nil) {
        self.code = code
        self.message = message
        self.status = status
        self.hint = hint
    }

    /// The error a board answers a failed request with.
    struct APIErrorBody: Decodable {
        struct Payload: Decodable {
            let code: String
            let message: String
            let hint: String?
        }

        let error: Payload
    }
}
