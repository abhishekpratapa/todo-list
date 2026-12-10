// The routes of API revision 10 for settling what syncing kept: conflict copies of a
// task's title or notes, and tasks deleted elsewhere (docs/SYNC.md, section 6). The
// Mac serves them too, and so does this iPhone's own LocalAPI.

import Foundation

extension HubClient {
    /// Makes copy `copy` the task's value for its field, settling that field.
    public func keepCopy(_ id: Int, copy: Int) async throws -> TodoTask {
        try await taskAnswer("POST", "/tasks/\(Self.path(id))/conflicts/\(copy)", ["keep": true])
    }

    /// Drops one copy, leaving the value as it is.
    public func dropCopy(_ id: Int, copy: Int) async throws -> TodoTask {
        try await taskAnswer("POST", "/tasks/\(Self.path(id))/conflicts/\(copy)", ["drop": true])
    }

    /// Keeps the field's current value and drops all its copies.
    public func keepCurrent(_ id: Int, field: String) async throws -> TodoTask {
        try await taskAnswer("POST", "/tasks/\(Self.path(id))/conflicts", ["field": .string(field), "keep": "current"])
    }

    public struct DeletedList: Decodable, Sendable {
        public var deleted: [DeletedTask]
        public var total: Int
    }

    /// The deleted tasks, newest first.
    public func deletedTasks() async throws -> [DeletedTask] {
        let list: DeletedList = try await get("/tasks", query: ["deleted": "true"])
        return list.deleted
    }

    /// Brings a deleted task back, with the changes made to it elsewhere after it was deleted.
    public func restore(_ id: Int) async throws -> TodoTask {
        try decode(await send("POST", "/tasks/\(Self.path(id))/restore").data, as: TaskResult.self).task
    }

    /// A task not yet numbered by the Mac is named "~4" in a path.
    static func path(_ id: Int) -> String { id < 0 ? "~\(-id)" : String(id) }

    private func taskAnswer(_ method: String, _ path: String, _ body: [String: AnyJSON]) async throws -> TodoTask {
        try decode(await send(method, path, body: body).data, as: TaskResult.self).task
    }

    func decode<T: Decodable>(_ data: Data, as: T.Type) throws -> T { try decode(data) }
}

/// The few JSON values a body here needs.
enum AnyJSON: Encodable, Sendable, ExpressibleByBooleanLiteral, ExpressibleByStringLiteral {
    case bool(Bool)
    case string(String)

    init(booleanLiteral value: Bool) { self = .bool(value) }
    init(stringLiteral value: String) { self = .string(value) }

    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .bool(let b): try c.encode(b)
        case .string(let s): try c.encode(s)
        }
    }
}
