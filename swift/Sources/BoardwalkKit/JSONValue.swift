import Foundation

/// Any JSON the board may send, kept as it came.
///
/// The board's own shapes move on its own schedule: a field that is a string today can be an
/// object tomorrow. A part of a message the app does not draw is kept as raw JSON rather than
/// guessed at, so one new field never fails a whole message.
public enum JSONValue: Hashable, Sendable, Decodable {
    case string(String)
    case number(Double)
    case bool(Bool)
    case object([String: JSONValue])
    case array([JSONValue])
    case null

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let value = try? container.decode(Bool.self) {
            self = .bool(value)
        } else if let value = try? container.decode(Double.self) {
            self = .number(value)
        } else if let value = try? container.decode(String.self) {
            self = .string(value)
        } else if let value = try? container.decode([String: JSONValue].self) {
            self = .object(value)
        } else if let value = try? container.decode([JSONValue].self) {
            self = .array(value)
        } else {
            throw DecodingError.dataCorruptedError(in: container, debugDescription: "a JSON value")
        }
    }

    /// The text of a value that is a string, or nothing else.
    public var stringValue: String? {
        if case .string(let value) = self { return value }
        return nil
    }

    /// The text of a value, whatever it holds, for a label or a status the app shows.
    public var displayText: String? {
        switch self {
        case .string(let value): return value
        case .number(let value): return value == value.rounded() ? String(Int(value)) : String(value)
        case .bool(let value): return String(value)
        case .null: return nil
        case .object, .array: return nil
        }
    }
}
