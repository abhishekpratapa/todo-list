// This iPhone's own copy of the list (docs/SYNC.md, section 21): its log and the
// logs it has taken in from the Mac, folded (TodosFold's Store); answered to the app
// as API v1 in-process (LocalAPI), so every screen, widget and Shortcut reads and
// changes it through the same HubClient calls as before; and synced with the Mac
// (HubSync), quietly, whenever the Mac can be reached.
//
// One folder per Mac, as before (SharedContainer.hubDirectory): the log and its sync
// state are in its `data/` folder, beside the files the widgets read (list.json,
// habits.json, aspirations.json), which the app now writes from the fold.
//
// The app, the widget's check-in button, Shortcuts and the share extension are
// separate processes that may each open a DeviceList on the same folder; the store
// appends under a lock and takes in whatever another process appended first.

import Foundation
import TodosFold

public final class DeviceList: @unchecked Sendable {
    /// The Mac's folder.
    public let folder: URL
    public let address: HubAddress
    public let store: Store
    public let api: LocalAPI
    /// API v1 on this iPhone's own list.
    public let client: HubClient
    public let hub: HubSync
    private let saveToken: @Sendable (String) -> Void
    private let lock = NSLock()
    private var listeners: [UUID: @Sendable (Bool) -> Void] = [:]

    /// The data folder under a Mac's folder.
    public static func dataFolder(_ folder: URL) -> URL { folder.appendingPathComponent("data", isDirectory: true) }

    /// Opens (or makes) the list kept for the Mac at `address`. `token` reads the token
    /// kept in the Keychain; `saveToken` keeps the device token the Mac gives this
    /// iPhone in place of the shared one. The rest are for tests.
    public init(folder: URL, address: HubAddress, clientName: String = HubClient.defaultClientName,
                token: @escaping @Sendable () -> String?, saveToken: @escaping @Sendable (String) -> Void,
                transport: HubSync.Transport? = nil, headers: [String: String] = [:], allowLoopback: Bool = false) throws {
        self.folder = folder
        self.address = address
        self.saveToken = saveToken
        let data = Self.dataFolder(folder)
        let isNew = !FileManager.default.fileExists(atPath: data.appendingPathComponent("sync/device.json").path)
        store = try Open(data.path, "iPhone")
        // A new list has none of the Mac's history until it first syncs: until then the
        // app works against the Mac as before (see isMigrating). That covers an iPhone
        // updated from the app that kept no log, with its list and changes waiting, and
        // one paired with a Mac whose Todos can't sync yet, which then just goes on as before.
        if isNew {
            try? Data().write(to: Self.migratingFlag(folder))
        }
        api = LocalAPI(store: store)
        client = HubClient(local: api, clientName: clientName)
        let box = Box()
        hub = HubSync(store: store, words: .iPhone, token: token, transport: transport, headers: headers, allowLoopback: allowLoopback,
                      onSynced: { box.list?.tell(fromMac: true) })
        box.list = self
        api.sync = HubLocalSync(hub: hub)
        api.onChange = { [weak self] _ in self?.tell(fromMac: false) }
    }

    private final class Box: @unchecked Sendable {
        weak var list: DeviceList?
    }

    // MARK: Telling the app

    /// Calls `f` after each change: with true when it came from the Mac (a sync took
    /// something in), false when it was made here. Returns a token for `stopListening`.
    @discardableResult
    public func listen(_ f: @escaping @Sendable (Bool) -> Void) -> UUID {
        let id = UUID()
        lock.withLock { listeners[id] = f }
        return id
    }

    public func stopListening(_ id: UUID) {
        lock.withLock { _ = listeners.removeValue(forKey: id) }
    }

    private func tell(fromMac: Bool) {
        let all = lock.withLock { Array(listeners.values) }
        for f in all { f(fromMac) }
    }

    /// Takes in what another process (the widget, the share extension) appended, and
    /// says whether anything changed.
    @discardableResult
    public func catchUp() -> Bool {
        let touched = (try? store.Do { try store.Refresh() }) ?? []
        return !touched.isEmpty
    }

    // MARK: Syncing

    /// Whether sync with the Mac is set up: this iPhone has its own device token.
    public func isSetUp() async -> Bool { await hub.isOn() }

    /// Sets sync up with the token kept from pairing, if it isn't yet: the Mac gives
    /// this iPhone a device token of its own for it (docs/SYNC.md, section 12), which
    /// is kept in place of the shared one. The phone stays paired; nothing is asked
    /// of the owner. Throws when the Mac can't be reached or refuses.
    public func setUpIfNeeded(with token: String) async throws {
        guard !(await hub.isOn()) else { return }
        let done = try await hub.setup(address.url.absoluteString, token: token)
        saveToken(done.token)
    }

    /// Syncs now, and says how it went.
    @discardableResult
    public func sync() async -> HubSync.Status {
        let status = await hub.sync()
        if status.lastSync != nil { await finishMigrating() }
        return status
    }

    public func status() async -> HubSync.Status { await hub.status() }

    // MARK: The update from the old app

    static func migratingFlag(_ folder: URL) -> URL { dataFolder(folder).appendingPathComponent("sync/migrating") }

    /// True from the update (or from pairing) until this iPhone has first synced with
    /// the Mac. Until then its own log has none of the Mac's tasks, so the app shows the
    /// list it keeps of the Mac's and queues changes as the old app did; the first sync brings the
    /// Mac's history, and the changes queued are then made here, in order, each with
    /// its key (so one the Mac already had is not made twice).
    public var isMigrating: Bool { FileManager.default.fileExists(atPath: Self.migratingFlag(folder).path) }

    private func finishMigrating() async {
        guard isMigrating else { return }
        // The old outbox's changes are sent to this iPhone's own list, by the code
        // that used to send them to the Mac.
        let legacy = LocalStore(directory: folder)
        await legacy.reloadChanges()
        _ = await SyncEngine(client: client, store: legacy).replay()
        try? FileManager.default.removeItem(at: Self.migratingFlag(folder))
        tell(fromMac: true)
    }
}

/// LocalAPI's sync routes, answered by HubSync.
struct HubLocalSync: LocalSync {
    let hub: HubSync

    func status() async -> HubSync.Status { await hub.status() }
    func syncNow() async -> HubSync.Status { await hub.sync() }
    func setup(address: String, token: String) async throws -> HubSync.Status { try await hub.setup(address, token: token).status }
    func repair(yes: Bool) async throws -> HubSync.RepairResult { try await hub.repair(yes: yes) }
    func off() async -> HubSync.Status { await hub.off() }

    func waitForNumbers(seconds: Double) async {
        guard await hub.isOn() else { return }
        // A sync can't be cut short, so it runs on by itself; this waits for it only so long.
        let done = Flag()
        let hub = self.hub
        Task { _ = await hub.sync(); await done.set() }
        let end = Date().addingTimeInterval(seconds)
        while Date() < end, !(await done.isSet) { try? await Task.sleep(for: .milliseconds(25)) }
    }
}

private actor Flag {
    var isSet = false
    func set() { isSet = true }
}

public extension HubSync.Status {
    /// When this iPhone last synced with the Mac.
    var lastSyncDate: Date? { lastSync.flatMap(HubJSON.parseDate) }
}

// MARK: Writers outside the app

public extension DeviceList {
    /// For the widget's check-in button and the share extension: the list this iPhone
    /// keeps for the paired Mac, once it keeps one (the app has opened it and synced
    /// since the update). Nil before then, or when not paired: they send to the Mac as before.
    static func forWriter(folder: URL?, credentials: any CredentialStore) -> DeviceList? {
        guard let folder, let paired = try? credentials.load(),
              FileManager.default.fileExists(atPath: dataFolder(folder).appendingPathComponent("sync/device.json").path),
              !FileManager.default.fileExists(atPath: migratingFlag(folder).path) else { return nil }
        return try? DeviceList(folder: folder, address: paired.address,
                               token: { (try? credentials.load())??.token },
                               saveToken: { try? credentials.save(HubCredentials(address: paired.address, token: $0)) })
    }

    /// Sends what was just made to the Mac, waiting at most `seconds`: a widget or a
    /// share sheet can't stay up long, and the app sends the rest when it next runs.
    func send(within seconds: Double) async {
        await HubLocalSync(hub: hub).waitForNumbers(seconds: seconds)
    }
}
