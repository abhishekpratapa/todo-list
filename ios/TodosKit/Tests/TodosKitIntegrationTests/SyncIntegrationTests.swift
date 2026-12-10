// The iPhone's own list syncing with a real hub: the Mac app's server code, in a
// temporary folder (docs/SYNC.md, sections 11, 12 and 21). The phone's list is a
// DeviceList in a temporary folder of its own; nothing here touches real data.

#if os(macOS)
import Foundation
import Testing
@testable import TodosKit

@Suite("The iPhone's own list, syncing with a real hub", .enabled(if: TestHub.node != nil, "Node.js is needed to run the Todos server"))
struct SyncIntegrationTests {
    let hub: TestHub
    let folder: URL
    let saved: Saved

    /// What the phone keeps in the Keychain, here in memory.
    final class Saved: @unchecked Sendable {
        private let lock = NSLock()
        private var value: String?
        init(_ token: String) { value = token }
        var token: String? { lock.withLock { value } }
        func set(_ token: String) { lock.withLock { value = token } }
    }

    init() throws {
        hub = try TestHub()
        folder = FileManager.default.temporaryDirectory.appendingPathComponent("todoskit-sync-\(UUID().uuidString)", isDirectory: true)
        saved = Saved(hub.token)
    }

    func cleanUp() { try? FileManager.default.removeItem(at: folder) }

    /// The phone's list, as the app opens it: the Mac's address, the token from the Keychain.
    func open() throws -> DeviceList {
        let saved = self.saved
        return try DeviceList(folder: folder, address: HubAddress(loopbackPort: hub.port), clientName: "Todos iPhone",
                              token: { saved.token }, saveToken: { saved.set($0) },
                              headers: hub.relayHeaders(), allowLoopback: true)
    }

    func macTitles() async throws -> [String] {
        try await hub.phone().tasks().tasks.map(\.title).sorted()
    }

    @Test("pairing with the shared token: the phone trades it for a device token of its own, and stays paired")
    func tradesToken() async throws {
        defer { cleanUp() }
        let phone = try open()
        #expect(await !phone.isSetUp())
        try await phone.setUpIfNeeded(with: hub.token)
        #expect(saved.token?.hasPrefix("tdv1_") == true)
        #expect(await phone.isSetUp())
        let status = await phone.sync()
        #expect(status.problem == nil)
        #expect(status.lastSync != nil)
        // The shared token still works for everything else (an old app, Shortcuts on the Mac).
        _ = try await hub.phone().tasks()
    }

    @Test("a task made on the phone with no connection is there at once, as ~n, and gets its number when it syncs")
    func offlineThenNumbered() async throws {
        defer { cleanUp() }
        _ = try hub.macCreate(["title": "Made on the Mac"])
        let phone = try open()
        try await phone.setUpIfNeeded(with: hub.token)
        #expect(await phone.sync().problem == nil)
        #expect(try await phone.client.tasks().tasks.map(\.title) == ["Made on the Mac"])

        // The Mac can't be reached: the change is made here all the same.
        _ = try hub.command("listening", ["on": false])
        let made = try await phone.client.capture("Buy paint tomorrow")
        let task = made.task
        #expect(task.id < 0 && task.label.hasPrefix("~"))
        #expect(task.due != nil, "capture is read on the phone")
        let off = await phone.sync()
        // Unreachable is not a problem to fix, only a state that passes.
        #expect(off.state == .offline && off.problem == nil && off.toSend == 1 && off.unnumbered == 1, "\(off)")
        let here = try await phone.client.tasks().tasks
        #expect(Set(here.map(\.title)) == ["Made on the Mac", "Buy paint"], "\(here.map { ($0.id, $0.title) })")

        _ = try hub.command("listening", ["on": true])
        #expect(await phone.sync().problem == nil)
        let numbered = try #require(try await phone.client.tasks().tasks.first { $0.title == "Buy paint" })
        #expect(numbered.id > 0)
        #expect(try await macTitles() == ["Buy paint", "Made on the Mac"])
        // The old name still finds it.
        #expect(try await phone.client.task(task.id).id == numbered.id)
    }

    @Test("the same title changed on the Mac and on the phone: both kept, and settling one settles it everywhere")
    func copiesSettle() async throws {
        defer { cleanUp() }
        let created = try hub.macCreate(["title": "Paint"])
        let phone = try open()
        try await phone.setUpIfNeeded(with: hub.token)
        await phone.sync()

        _ = try hub.command("listening", ["on": false])
        let mine = try await phone.client.task(created.id)
        _ = try await phone.client.update(created.id, rev: mine.rev, TaskPatch(title: "Paint the door"))
        _ = try hub.command("listening", ["on": true])
        _ = try hub.macUpdate(created.id, ["title": "Paint the fence"])
        await phone.sync()

        let both = try await phone.client.task(created.id)
        #expect(both.copyCount == 1)
        #expect(Set([both.title] + both.conflicts.map(\.value)) == ["Paint the door", "Paint the fence"])
        let copy = try #require(both.conflicts.first)
        let settled = try await phone.client.keepCopy(created.id, copy: copy.id)
        #expect(settled.title == copy.value && settled.copyCount == 0)
        await phone.sync()
        let onMac = try await hub.phone().task(created.id)
        #expect(onMac.title == copy.value && onMac.copyCount == 0)
    }

    @Test("a task deleted on the Mac is in Recently Deleted on the phone, and restoring it brings it back on both")
    func deletedAndRestored() async throws {
        defer { cleanUp() }
        let created = try hub.macCreate(["title": "Keep me"])
        let phone = try open()
        try await phone.setUpIfNeeded(with: hub.token)
        await phone.sync()
        try hub.macDelete(created.id)
        await phone.sync()
        #expect(try await phone.client.tasks().tasks.isEmpty)
        let deleted = try await phone.client.deletedTasks()
        #expect(deleted.map(\.title) == ["Keep me"])
        _ = try await phone.client.restore(created.id)
        await phone.sync()
        #expect(try await macTitles() == ["Keep me"])
    }

    @Test("updating from the old app: what was waiting is made once, after the first sync brings the Mac's history")
    func outboxMovesOver() async throws {
        defer { cleanUp() }
        let created = try hub.macCreate(["title": "Water plants"])
        // The old app: the Mac's list kept on disk, and two changes waiting, one of
        // which (the key says) already reached the Mac before the update.
        let old = LocalStore(directory: folder)
        let page = try await hub.phone().tasks()
        await old.replaceList(page.tasks, version: page.version)
        let reached = await old.add(.add(title: "Call the plumber", notes: ""))
        // It reached the Mac, with its key, but the answer was lost: it is still waiting.
        _ = try await hub.phone().create(like: TodoTask(id: 0, title: "Call the plumber"), key: reached.id)
        await old.add(.update(task: created.id, baseRev: created.rev, base: TaskPatch(of: created, fields: TaskPatch(title: "x").fields), patch: TaskPatch(title: "Water the plants")))

        let phone = try open()
        #expect(phone.isMigrating)
        try await phone.setUpIfNeeded(with: hub.token)
        #expect(await phone.sync().problem == nil)
        #expect(!phone.isMigrating)
        await phone.sync()
        #expect(try await macTitles() == ["Call the plumber", "Water the plants"])
        // Syncing again makes nothing twice.
        await phone.sync()
        #expect(try await macTitles() == ["Call the plumber", "Water the plants"])
        #expect(await LocalStore(directory: folder).changes.isEmpty)
    }
}
#endif
