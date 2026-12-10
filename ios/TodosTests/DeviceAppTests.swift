// The app on this iPhone's own list (docs/SYNC.md, section 21): before its first sync
// it goes on against the Mac exactly as before; after it, every change is made in its
// own list at once, kept across launches, and deleted tasks can be brought back.
// Syncing with a real hub is in TodosKit's SyncIntegrationTests; here the Mac can't be
// reached for syncing at all, so what is tested is the app on its own.

import Foundation
import Testing
@testable import Todos
@testable import TodosKit

@MainActor
@Suite("The app on this iPhone's own list")
struct DeviceAppTests {
    let mac = FakeMac()
    let keychain = KeychainCredentialStore(service: "com.abhishekpratapa.todos.tests.\(UUID().uuidString)")
    let credentials = try! HubCredentials(address: HubAddress("my-mac.tail1234.ts.net"), token: "test-token-\(UUID().uuidString)")
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("todos-device-tests-\(UUID().uuidString)", isDirectory: true)
    let settings = "com.abhishekpratapa.todos.tests.\(UUID().uuidString)"
    var defaults: UserDefaults { UserDefaults(suiteName: settings)! }
    private let channel = AsyncStream.makeStream(of: LiveState.self)

    /// The real DeviceList, but its sync never reaches anything.
    static let device: AppModel.DeviceMaker = { folder, paired, credentials in
        try DeviceList(folder: folder, address: paired.address,
                       token: { (try? credentials.load())??.token },
                       saveToken: { try? credentials.save(HubCredentials(address: paired.address, token: $0)) },
                       transport: { _ in throw URLError(.notConnectedToInternet) })
    }

    func launch() -> AppModel {
        AppModel(credentials: keychain, makeClient: { [mac] in mac.client($0) }, liveStates: { [channel] _ in channel.stream },
                 dataDirectory: directory, defaults: defaults, makeDevice: Self.device)
    }

    func cleanUp() {
        try? keychain.clear()
        try? FileManager.default.removeItem(at: directory)
        defaults.removePersistentDomain(forName: settings)
    }

    var folder: URL { SharedContainer.hubDirectory(for: credentials.address, in: directory) }

    /// What the first sync after the update does to the app's mode, without a hub:
    /// the list has synced once, so the phone works on its own list from then on.
    func syncedOnce() throws {
        try FileManager.default.removeItem(at: DeviceList.dataFolder(folder).appendingPathComponent("sync/migrating"))
    }

    @Test("until its first sync, the app works against the Mac as it did before")
    func beforeFirstSync() async throws {
        defer { cleanUp() }
        mac.add("Renew passport")
        let model = launch()
        #expect(await model.pair(credentials) == nil)
        #expect(model.device != nil && !model.isLocal)
        #expect(model.tasks.map(\.title) == ["Renew passport"])
        await model.capture("Buy milk")
        #expect(mac.all.map(\.title).contains("Buy milk"), "sent to the Mac, as before")
    }

    @Test("after it, a change is made on the iPhone at once, as ~n, and is still there at the next launch")
    func ownList() async throws {
        defer { cleanUp() }
        let first = launch()
        #expect(await first.pair(credentials) == nil)
        try syncedOnce()

        let model = launch()
        await model.start()
        #expect(model.isLocal)
        await model.capture("Buy milk")
        let made = try #require(model.tasks.first { $0.title == "Buy milk" })
        #expect(made.id < 0 && made.label == "~\(-made.id)")
        #expect(mac.all.isEmpty, "nothing went to the Mac's API: it goes by sync")

        let again = launch()
        await again.start()
        #expect(again.tasks.map(\.title) == ["Buy milk"])
    }

    @Test("a deleted task is in Recently Deleted, and Restore brings it back")
    func deleteAndRestore() async throws {
        defer { cleanUp() }
        let first = launch()
        #expect(await first.pair(credentials) == nil)
        try syncedOnce()
        let model = launch()
        await model.start()
        await model.capture("Paint the fence")
        let task = try #require(model.tasks.first)
        await model.delete(task.id)
        #expect(model.tasks.isEmpty)
        await model.loadDeleted()
        let deleted = try #require(model.deletedTasks.first)
        #expect(deleted.title == "Paint the fence")
        #expect(await model.restore(deleted) == nil)
        #expect(model.tasks.map(\.title) == ["Paint the fence"])
        #expect(model.deletedTasks.isEmpty)
    }
}
