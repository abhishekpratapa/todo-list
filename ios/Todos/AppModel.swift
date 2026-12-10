// The app's state: whether this iPhone is paired, the task list, the habits, the
// connection to the Mac, and every change the screens can make. Wishes and
// pre-habits are in AppModel+Aspirations.swift.
//
// This iPhone keeps its own copy of the list (TodosKit's DeviceList, docs/SYNC.md
// section 21): a log of its changes, and the Mac's history taken in at each sync,
// folded into the list shown. The screens read and change it through the same API v1
// calls as before, answered on the iPhone itself, so everything works offline; the
// list is synced with the Mac whenever it can be reached. A change is still saved
// first and sent second (TodosKit's LocalStore and SyncEngine), but it is sent to
// this iPhone's own list, at once.
//
// Until the first sync after the update from an app that kept no log, this iPhone's
// list has none of the Mac's history, so the app works as it did before (the list
// the Mac last sent, changes queued for it) and then switches; see DeviceList.isMigrating.

import Foundation
import Observation
import OSLog
import TodosKit

@MainActor
@Observable
final class AppModel {
    enum Phase {
        case launching, unpaired, paired
    }

    /// A short message shown over the screen for a few seconds.
    struct Notice: Identifiable, Equatable {
        let id = UUID()
        var text: String
        var isError = false
        /// A short list under the text: the Mac's answer to each of several wishes.
        var lines: [String] = []

        /// Long enough to read every line.
        var seconds: Double { isError ? 5 : min(3 + 1.5 * Double(max(lines.count - 1, 0)), 9) }
    }

    private(set) var phase = Phase.launching
    private(set) var address: HubAddress?
    /// The version of Todos running on the Mac, once it has said.
    private(set) var macVersion: String?
    /// The API revision the Mac speaks, once it has said this time the app ran.
    private(set) var macRevision: Int?

    /// Whether the Mac keeps dependencies, start dates, estimates, waiting and links (API
    /// revision 8), so they can be edited here. Before the Mac has said, a list that has
    /// any of them answers for it.
    var planningSupported: Bool {
        macRevision.map { $0 >= 8 } ?? tasks.contains { !$0.dependsOn.isEmpty || !$0.links.isEmpty || $0.startDate != nil || $0.estimateMinutes != nil || $0.waitingOn != nil }
    }

    /// The list as shown: what the Mac last sent, with this iPhone's waiting changes on top.
    private(set) var tasks: [TodoTask] = []
    /// The habits as shown: what the Mac last sent, with this iPhone's waiting check-ins on
    /// top and the days since then reckoned here (see TodosKit's HabitReckoning).
    private(set) var habits: [Habit] = []
    /// False when the Todos on the Mac is too old to have habits. Nil until it has said.
    private(set) var habitsSupported: Bool?
    /// Wishes, pre-habits, the habits they became and the ones put away, as shown: what the
    /// Mac last sent, with this iPhone's waiting attempts on top and the days since
    /// reckoned here (see TodosKit's AspirationReckoning). Only the Aspirations screen shows a wish.
    private(set) var aspirations: [Aspiration] = []
    /// How many wishes there are, for the quiet Aspirations row.
    private(set) var wishCount = 0
    /// False when the Todos on the Mac is too old to have aspirations. Nil until it has said.
    private(set) var aspirationsSupported: Bool?
    /// The feedback questions due, as the Mac last said. One answered leaves at once (AppModel+Aspirations.swift).
    var questions: [Question] = []
    /// Named places kept on this iPhone, for saying where a pre-habit was done.
    private(set) var places = PlaceBook()
    /// Pre-habits read in full (every round), as last fetched.
    private(set) var aspirationDetails: [Int: Aspiration] = [:]
    /// Changes made here that the Mac hasn't accepted yet, in the order they were made.
    private(set) var changes: [PendingChange] = []
    /// False until there is a list to show: fetched just now, or kept from last time.
    private(set) var hasLoaded = false
    /// When the list last came from the Mac.
    private(set) var lastSynced: Date?
    /// True while the live-update connection is open.
    private(set) var isLive = false
    /// True while waiting changes are being sent.
    private(set) var isSending = false
    /// Why the Mac can't be reached right now, if it can't.
    private(set) var issue: ConnectionIssue?
    /// How syncing with the Mac stands (docs/SYNC.md, section 15): nil until first asked.
    private(set) var syncStatus: HubSync.Status?
    /// Tasks deleted, newest first, as last asked for (Recently Deleted).
    var deletedTasks: [DeletedTask] = []
    /// True while a sync with the Mac is running.
    private(set) var isSyncing = false

    /// What the list shows and in what order. Kept on this iPhone between launches, all but
    /// the search (see TaskQuery's Codable conformance).
    var query = TaskQuery() {
        didSet {
            if query != oldValue { defaults.set(try? JSONEncoder().encode(query), forKey: Self.queryKey) }
        }
    }
    var notice: Notice?
    /// Set by any screen to show the Sync screen: what is waiting, and what needs a decision.
    var isShowingSync = false
    /// A task to open: set when a reminder or the widget is tapped.
    var requestedTask: Int?
    /// A habit to open, likewise.
    var requestedHabit: Int?
    /// The Habits tab to bring forward: set when the year widget is tapped.
    var requestedHabits = false
    /// A pre-habit to open: set when its reminder is tapped.
    var requestedAspiration: Int?

    @ObservationIgnored let credentials: any CredentialStore
    @ObservationIgnored private let makeClient: (HubCredentials) -> HubClient
    @ObservationIgnored private let makeDevice: DeviceMaker?
    @ObservationIgnored private let liveStates: (HubClient) -> AsyncStream<LiveState>
    @ObservationIgnored private let dataDirectory: URL
    @ObservationIgnored private let defaults: UserDefaults
    // Not private: AppModel+Aspirations.swift uses them.
    /// What the screens talk to: this iPhone's own list, or the Mac while migrating.
    @ObservationIgnored var client: HubClient?
    /// The Mac itself: for the version check and its live updates.
    @ObservationIgnored var network: HubClient?
    /// This iPhone's own list, synced with the Mac.
    @ObservationIgnored var device: DeviceList?
    @ObservationIgnored private var listening: UUID?
    @ObservationIgnored var store: LocalStore?
    @ObservationIgnored var engine: SyncEngine?
    @ObservationIgnored private var list = CachedList()
    @ObservationIgnored private var cachedHabits = CachedHabits()
    @ObservationIgnored var cachedAspirations = CachedAspirations()
    /// True while the app is on screen, where the answer to a wish said earlier can be told.
    @ObservationIgnored private var isOnScreen = false
    /// While a Shortcut waits to say what the Mac made of its wish, the app doesn't say it too.
    @ObservationIgnored var holdingSaid = false
    @ObservationIgnored private var live: Task<Void, Never>?
    @ObservationIgnored private var sending: Task<Void, Never>?
    @ObservationIgnored private var sendAgain = false
    @ObservationIgnored private var compatibilityChecked = false
    @ObservationIgnored private var isRefreshing = false
    @ObservationIgnored private var refreshQueued = false
    // Logs say what happened, never what a task says or what the token is.
    @ObservationIgnored private let log = Logger(subsystem: "com.abhishekpratapa.todos.ios", category: "sync")

    /// Opens this iPhone's list for a Mac's folder, with the credentials it was paired with.
    typealias DeviceMaker = (URL, HubCredentials, any CredentialStore) throws -> DeviceList

    /// The real one: the Keychain's token, kept up to date when the Mac gives this iPhone its own.
    static let realDevice: DeviceMaker = { folder, paired, credentials in
        try DeviceList(folder: folder, address: paired.address,
                       token: { (try? credentials.load())??.token },
                       saveToken: { token in try? credentials.save(HubCredentials(address: paired.address, token: token)) })
    }

    /// The defaults are the real thing: the Keychain, the network, the Mac's event stream,
    /// the shared container and this app's own settings. Tests replace them; with
    /// `makeDevice` nil, the iPhone keeps no list of its own and works against the Mac
    /// as the app did before it kept a log (as it still does until its first sync after the update).
    init(
        credentials: any CredentialStore = KeychainCredentialStore(),
        makeClient: @escaping (HubCredentials) -> HubClient = { HubClient(credentials: $0) },
        liveStates: @escaping (HubClient) -> AsyncStream<LiveState> = { LiveUpdates(client: $0).states() },
        dataDirectory: URL = SharedContainer.directory,
        defaults: UserDefaults = .standard,
        makeDevice: DeviceMaker? = AppModel.realDevice
    ) {
        self.credentials = credentials
        self.makeClient = makeClient
        self.makeDevice = makeDevice
        self.liveStates = liveStates
        self.dataDirectory = dataDirectory
        self.defaults = defaults
        // Anything that can't be read any more (a sort from a later version) is left as it starts.
        query = defaults.data(forKey: Self.queryKey).flatMap { try? JSONDecoder().decode(TaskQuery.self, from: $0) } ?? TaskQuery()
    }

    private static let queryKey = "taskQuery"

    /// Called whenever what is on screen has been worked out afresh, with the tasks and
    /// habits as shown. The app uses it to reschedule reminders and refresh the widgets.
    @ObservationIgnored var didReload: (@MainActor ([TodoTask], [Habit]) async -> Void)?

    // MARK: Pairing

    /// Loads the pairing and the list kept on this iPhone. It does not connect: `activate` does,
    /// when the app is on screen. Safe to call more than once.
    func start() async {
        guard phase == .launching else { return }
        let saved: HubCredentials?
        do {
            saved = try credentials.load()
        } catch {
            log.error("could not read the Keychain")
            saved = nil
        }
        guard let saved else {
            phase = .unpaired
            return
        }
        await adopt(saved, makeClient(saved))
    }

    /// Tries an address and token against the Mac, and keeps them only if they work.
    /// Returns what went wrong, or nil.
    func pair(_ new: HubCredentials) async -> ConnectionIssue? {
        let candidate = makeClient(new)
        do {
            let check = try await candidate.checkCompatibility()
            guard check.result == .compatible else { return ConnectionIssue(check.result) }
            try credentials.save(new)
            macVersion = check.meta?.app?.version
            macRevision = check.meta?.api.revision
        } catch let error as HubError {
            log.error("pairing failed: \(error.logName, privacy: .public)")
            return ConnectionIssue(error, tailscaleConnected: Tailscale.isConnected())
        } catch {
            log.error("pairing failed: could not save to the Keychain")
            return .other("The token couldn’t be saved on this iPhone.")
        }
        await adopt(new, candidate)
        compatibilityChecked = true
        await activate()
        return nil
    }

    /// Each Mac has a folder of its own, named after its address. Pairing again with
    /// the same Mac (after its token was rotated, say) finds the list and any waiting
    /// changes still there; pairing with a different Mac never sees them.
    private func adopt(_ new: HubCredentials, _ client: HubClient) async {
        let folder = SharedContainer.hubDirectory(for: new.address, in: dataDirectory)
        let store = LocalStore(directory: folder)
        SharedContainer.setCurrentHub(new.address, in: dataDirectory)
        network = client
        self.store = store
        if let listening { device?.stopListening(listening) }
        do {
            device = try makeDevice?(folder, new, credentials)
        } catch {
            log.error("could not open this iPhone's list")
            device = nil
        }
        listening = device?.listen { [weak self] fromMac in
            Task { @MainActor in await self?.deviceChanged(fromMac: fromMac) }
        }
        useClients()
        address = new.address
        issue = nil
        await reload()
        phase = .paired
    }

    /// Forgets the Mac's token. With `erasingData`, also removes the list kept here and any
    /// changes still waiting; without it they stay for when this Mac is paired again.
    func unpair(erasingData: Bool) async {
        stopLive()
        sending?.cancel()
        do {
            try credentials.clear()
        } catch {
            log.error("could not clear the Keychain")
        }
        if erasingData {
            await store?.erase()
            if let device { try? FileManager.default.removeItem(at: DeviceList.dataFolder(device.folder)) }
        }
        if let listening { device?.stopListening(listening) }
        listening = nil
        await device?.hub.stop()
        device = nil
        network = nil
        syncStatus = nil
        deletedTasks = []
        SharedContainer.setCurrentHub(nil, in: dataDirectory)
        client = nil
        store = nil
        engine = nil
        address = nil
        macVersion = nil
        macRevision = nil
        list = CachedList()
        cachedHabits = CachedHabits()
        cachedAspirations = CachedAspirations()
        changes = []
        tasks = []
        habits = []
        habitsSupported = nil
        aspirations = []
        aspirationDetails = [:]
        wishCount = 0
        aspirationsSupported = nil
        questions = []
        places = PlaceBook()
        hasLoaded = false
        lastSynced = nil
        issue = nil
        query = TaskQuery()
        compatibilityChecked = false
        phase = .unpaired
        await didReload?([], [])
    }

    // MARK: Connection

    /// The app came to the front: connect for live updates, send what is waiting, load the list.
    func activate() async {
        guard phase == .paired else { return }
        await store?.reloadChanges() // the share sheet or a widget may have added some while the app was away
        await store?.reloadHabits() // and a widget keeps what the Mac answered its check-in with
        await store?.reloadAspirations() // and a Shortcut keeps what the Mac answered its wish with
        isOnScreen = true
        // While the app is open, sync keeps itself going (and retries when the Mac comes back).
        if isLocal, let device { await device.hub.start() }
        await reload()
        startLive()
        await sync()
        await tellSaid()
    }

    /// A background refresh from iOS: bring the list up to date (and with it the reminders
    /// and the widget) without opening a live connection.
    func refreshInBackground() async {
        await start()
        guard phase == .paired else { return }
        await store?.reloadChanges()
        await store?.reloadHabits()
        await store?.reloadAspirations()
        compatibilityChecked = false
        await sync()
    }

    /// The app went to the background, where iOS would cut the connection anyway.
    func deactivate() {
        isOnScreen = false
        if let device { Task { await device.hub.stop() } }
        stopLive()
        compatibilityChecked = false
    }

    /// Whether the screens work on this iPhone's own list (rather than on the Mac's, as
    /// before the first sync after the update).
    var isLocal: Bool { device.map { !$0.isMigrating } ?? false }

    /// Points the screens at this iPhone's list, or at the Mac while migrating.
    private func useClients() {
        guard let store else { return }
        client = isLocal ? device?.client : network
        if let client { engine = SyncEngine(client: client, store: store) }
    }

    /// Sends waiting changes, loads the list and syncs with the Mac. Before this iPhone
    /// has its own list, it checks the Mac speaks a version this app understands (once
    /// each time the app comes to the front) and works against it, as before.
    func sync() async {
        if isLocal, let device {
            if device.catchUp() { log.info("took in changes made outside the app") }
            await send()
            await refresh()
            await syncWithMac()
            return
        }
        await syncAgainstMac()
        if device != nil { await syncWithMac() }
    }

    /// Syncs this iPhone's list with the Mac: setting sync up first, if it isn't yet,
    /// with the token kept from pairing. Quiet when the Mac can't be reached; the status says so.
    func syncWithMac() async {
        guard let device else { return }
        isSyncing = true
        defer { isSyncing = false }
        if !(await device.isSetUp()) {
            guard let paired = try? credentials.load() else { return }
            do {
                try await device.setUpIfNeeded(with: paired.token)
                // The Keychain now holds this iPhone's own token: talk to the Mac with it.
                if let mine = try? credentials.load() { restartNetwork(with: mine) }
            } catch {
                syncStatus = await device.status()
                return
            }
        }
        let wasMigrating = device.isMigrating
        let status = await device.sync()
        syncStatus = status
        if wasMigrating, !device.isMigrating {
            log.info("first sync after the update: now on this iPhone's own list")
            useClients()
            await send()
            await refresh()
        }
        if status.state == .ok, issue?.mayClearByItself == true { issue = nil }
    }

    /// Sync Now, from the Sync screen or a pull to refresh.
    func syncNow() async {
        guard isLocal else { return await retry() }
        await syncWithMac()
        await refresh()
    }

    private func restartNetwork(with paired: HubCredentials) {
        let fresh = makeClient(paired)
        network = fresh
        useClients()
        if live != nil {
            stopLive()
            startLive()
        }
    }

    /// The list changed: made here (by another process, or a sync's answer) or taken in from the Mac.
    private func deviceChanged(fromMac: Bool) async {
        if fromMac, let device { syncStatus = await device.status() }
        guard isLocal else { return }
        // A change made here goes to the Mac a moment later (several made together go as
        // one); in the background, where the loop is stopped, at once.
        if !fromMac, let device {
            if isOnScreen { await device.hub.poke() } else { Task { await device.sync() } }
        }
        await refresh()
    }

    /// As the app worked before it kept a list of its own: against the Mac.
    private func syncAgainstMac() async {
        guard let client else { return }
        if !compatibilityChecked {
            do {
                let check = try await client.checkCompatibility()
                macVersion = check.meta?.app?.version ?? macVersion
                macRevision = check.meta?.api.revision ?? macRevision
                guard check.result == .compatible else {
                    issue = ConnectionIssue(check.result)
                    stopLive()
                    return
                }
                compatibilityChecked = true
            } catch {
                report(error)
                return
            }
        }
        await send()
        await refresh()
    }

    /// Fetches the whole list (from this iPhone's own list, or the Mac while migrating).
    /// If a refresh is already running, one more runs after it.
    func refresh() async {
        guard let engine else { return }
        if isRefreshing {
            refreshQueued = true
            return
        }
        isRefreshing = true
        defer { isRefreshing = false }
        repeat {
            refreshQueued = false
            do {
                let fetched = try await engine.refresh()
                guard self.engine?.client.address == engine.client.address else { return } // unpaired meanwhile
                if issue?.mayClearByItself == true { issue = nil }
                log.info("list loaded: \(fetched.tasks.count, privacy: .public) tasks")
                try await loadHabits(with: engine)
                try await loadAspirations(with: engine)
                await reload()
            } catch {
                await reload()
                report(error)
                return
            }
        } while refreshQueued
    }

    /// "Try Again": for when the problem may have been fixed outside the app.
    func retry() async {
        guard phase == .paired else { return }
        stopLive()
        startLive()
        await sync()
    }

    private func startLive() {
        guard live == nil, let network else { return }
        let states = liveStates(network)
        live = Task { [weak self] in
            for await state in states {
                await self?.handle(state)
            }
        }
    }

    private func stopLive() {
        live?.cancel()
        live = nil
        isLive = false
    }

    private func handle(_ state: LiveState) async {
        switch state {
        case .connecting:
            break
        case .live(let version):
            isLive = true
            if issue?.mayClearByItself == true { issue = nil }
            if isLocal { await syncWithMac() }
            else if !compatibilityChecked || !hasLoaded || version != list.version || changes.contains(where: \.isWaiting) { await sync() }
        case .changed(let version):
            // The Mac's list changed: on this iPhone's own list that is a sync, which takes it in.
            if isLocal { await syncWithMac() } else if version != list.version { await refresh() }
        case .habitsChanged(let version):
            if isLocal { await syncWithMac() } else if version != cachedHabits.version { await refreshHabits() }
        case .aspirationsChanged(let version):
            if isLocal { await syncWithMac() } else if version != cachedAspirations.version { await refreshAspirations() }
        case .waiting(let error, _):
            isLive = false
            log.info("live updates waiting: \(error.logName, privacy: .public)")
            issue = ConnectionIssue(error, tailscaleConnected: Tailscale.isConnected())
        case .stopped(let error):
            isLive = false
            log.error("live updates stopped: \(error.logName, privacy: .public)")
            issue = ConnectionIssue(error, tailscaleConnected: Tailscale.isConnected())
        }
    }

    /// Turns a failure to reach the Mac into what the user sees.
    func report(_ error: Error) {
        guard let error = error as? HubError else { return } // cancellation
        log.error("request failed: \(error.logName, privacy: .public)")
        switch error {
        case .transport(.cancelled), .conflict, .habitConflict, .preconditionRequired, .notFound, .invalid:
            break // not about the connection
        case .rateLimited where hasLoaded:
            break // the queue waits and carries on by itself
        default:
            issue = ConnectionIssue(error, tailscaleConnected: Tailscale.isConnected())
            if error == .unauthorized { stopLive() }
        }
    }

    // MARK: Reading

    var sections: [TaskSection] {
        tasks.sections(for: query, today: .today())
    }

    var counts: Counts {
        tasks.counts(today: .today())
    }

    var projects: [String] {
        tasks.projects
    }

    var tags: [String] {
        tasks.tags
    }

    /// The open tasks by when they are due, as the widget has them. The Today tab shows the
    /// first two groups (`todaySections`), and its badge counts them (`dueNow`).
    var due: DueOverview {
        DueOverview(tasks: tasks, on: .today())
    }

    /// The list by id, which readiness is worked out from (see TodosKit's TaskIndex).
    var taskIndex: TaskIndex { TaskIndex(tasks) }

    /// A task as shown, with its history if that has been fetched.
    func task(_ id: Int) -> TodoTask? {
        tasks.first { $0.id == id }
    }

    /// Changes not sent yet, or that the Mac couldn't be reached for.
    var waiting: [PendingChange] {
        changes.filter(\.isWaiting)
    }

    /// Changes that can't go any further until the user decides something.
    var needingAttention: [PendingChange] {
        changes.filter(\.needsAttention)
    }

    /// New tasks on their way to the Mac: captured lines, and tasks being put back.
    var waitingAdditions: [PendingChange] {
        waiting.filter { $0.taskID == nil && $0.habitID == nil && !$0.isAboutAspirations }
    }

    func hasWaitingChanges(_ task: Int) -> Bool {
        changes.contains { $0.taskID == task && $0.isWaiting }
    }

    func needsAttention(_ task: Int) -> Bool {
        changes.contains { $0.taskID == task && $0.needsAttention }
    }

    /// The title of the task (or the name of the habit) a change is for, as this iPhone knows it.
    func title(for change: PendingChange) -> String? {
        if let name = change.habitName { return name }
        if let id = change.aspirationID, let known = cachedAspirations.aspirations.first(where: { $0.id == id }) { return known.title }
        if let name = change.aspirationName { return name }
        if case .taskDeleted(let last?) = change.state { return last.title }
        if case .conflict(let theirs) = change.state { return theirs.title }
        return change.taskID.flatMap { id in list.tasks.first { $0.id == id }?.title }
    }

    /// A detail screen opened: fetch the task's history if the Mac can be reached.
    func open(_ id: Int) async {
        guard let engine, issue == nil else { return }
        _ = try? await engine.fetch(id)
        await reload()
    }

    /// Reads the list and waiting changes back from the store and works out what to show.
    func reload() async {
        guard let store else { return }
        list = await store.list
        cachedHabits = await store.habits
        cachedAspirations = await store.aspirations
        changes = await store.changes
        tasks = list.tasks.applying(changes).inListOrder()
        habits = cachedHabits.habits.reckoned(with: changes)
        habitsSupported = cachedHabits.supported
        aspirations = cachedAspirations.aspirations.reckoned(with: changes)
        aspirationDetails = cachedAspirations.details.mapValues { $0.reckoned(with: changes) }
        wishCount = cachedAspirations.wishes
        aspirationsSupported = cachedAspirations.supported
        questions = cachedAspirations.questions?.due ?? []
        places = await store.places
        lastSynced = isLocal ? syncStatus?.lastSyncDate ?? list.syncedAt : list.syncedAt
        hasLoaded = list.syncedAt != nil
        await didReload?(tasks, habits)
    }

    // MARK: Habits

    /// Fetches the habits, and tells the Mac where this iPhone is if it has that wrong:
    /// "today" is told by the time zone the user is in.
    private func loadHabits(with engine: SyncEngine) async throws {
        var fetched = try await engine.refreshHabits()
        let here = TimeZone.current.identifier
        if fetched.supported == true, fetched.zone != here {
            try await engine.client.reportZone(here)
            fetched = try await engine.refreshHabits()
        }
        // The year so far, for the year widget: once a day. It is a picture of the past,
        // so if it can't be fetched the habits themselves are still fine.
        if fetched.supported == true, let today = fetched.habits.map(\.today.day).max() {
            try? await engine.refreshCalendar(today: today)
        }
    }

    /// Fetches just the habits: for when the Mac says they changed.
    func refreshHabits() async {
        guard let engine else { return }
        do {
            try await loadHabits(with: engine)
        } catch {
            report(error)
        }
        await reload()
    }

    /// Works the habits out again for the time it is now. A new day begins while the app
    /// is open, and nothing else would notice.
    func reckonHabits() {
        let now = cachedHabits.habits.reckoned(with: changes)
        if now != habits { habits = now }
        let shown = cachedAspirations.aspirations.reckoned(with: changes)
        if shown != aspirations { aspirations = shown }
    }

    func habit(_ id: Int) -> Habit? {
        habits.first { $0.id == id }
    }

    /// The day of a habit a change is for: today, or yesterday while it can still be logged.
    private func day(of habit: Habit, yesterday: Bool) -> Day {
        yesterday ? habit.yesterday.day : habit.today.day
    }

    /// Checks in a habit, or one slot of it. With no slot named it is the one still to do.
    /// It shows at once and is sent when the Mac can be reached.
    func checkIn(_ habit: Habit, slot: String? = nil, yesterday: Bool = false, source: HabitSource = .manual) async {
        let day = yesterday ? habit.yesterday : habit.today
        let chosen = habit.isWeekly ? nil : (slot ?? (yesterday ? day.remaining.first?.id : habit.slotToCheckIn()))
        guard habit.isWeekly ? day.state != .done : chosen != nil else { return } // nothing left to check in
        await make(.checkIn(habit: habit.id, name: habit.name, slot: chosen, day: day.day, at: Date(), zone: TimeZone.current.identifier, source: source, backfilled: yesterday))
    }

    /// Takes a check-in back: the ones the Mac has for that slot, and any made here that
    /// it may not have yet. Naming them means it can't remove one made somewhere else since.
    func undoCheckIn(_ habit: Habit, slot: String? = nil, yesterday: Bool = false) async {
        let day = day(of: habit, yesterday: yesterday)
        let onMac = cachedHabits.habits.first { $0.id == habit.id }.flatMap { [$0.today, $0.yesterday].first { $0.day == day } }
        let checkins = onMac.map { $0.isSession ? $0.checkins : $0.slots.filter { slot == nil || $0.id == slot }.flatMap(\.checkins) } ?? []
        // Leaving out whatever an undo that is still waiting has already named.
        var takenBack: Set<Int> = []
        var takenBackHere: Set<UUID> = []
        var keys: [UUID] = []
        for change in changes where change.habitID == habit.id && change.isWaiting {
            switch change.kind {
            case .undoCheckIn(_, _, _, _, let ids, let named, _):
                takenBack.formUnion(ids)
                takenBackHere.formUnion(named)
            case .checkIn(_, _, let itsSlot, day, _, _, _, _) where slot == nil || itsSlot == slot:
                keys.append(change.id)
            default:
                break
            }
        }
        let ids = checkins.filter { !takenBack.contains($0) }
        keys.removeAll(where: takenBackHere.contains)
        guard !ids.isEmpty || !keys.isEmpty else { return }
        await make(.undoCheckIn(habit: habit.id, name: habit.name, slot: slot, day: day, checkins: ids, keys: keys, at: Date()))
    }

    /// Marks today (or yesterday) as a rest day: it neither breaks the streak nor adds to it.
    func skip(_ habit: Habit, yesterday: Bool = false, reason: String? = nil) async {
        await make(.skipHabit(habit: habit.id, name: habit.name, day: day(of: habit, yesterday: yesterday), at: Date(), zone: TimeZone.current.identifier, reason: reason))
    }

    func undoSkip(_ habit: Habit, yesterday: Bool = false) async {
        await make(.undoSkip(habit: habit.id, name: habit.name, day: day(of: habit, yesterday: yesterday), at: Date(), zone: TimeZone.current.identifier))
    }

    enum OutsideCheckIn: Equatable {
        case checkedIn, alreadyDone, tooLate, notFound, notPaired
        /// The habit has no time of day by that name. These are the ones it has.
        case noSuchSlot([String])
    }

    /// A check-in from outside the app: the Done button on a reminder, a widget, a Shortcut.
    /// It goes through the same queue as one made in the app, so it is saved at once and
    /// waits if the Mac can't be reached. `day` is the habit day it is for; today, if nil.
    func checkInFromOutside(habit id: Int, slot: String?, day: Day? = nil, source: HabitSource) async -> OutsideCheckIn {
        await start()
        guard phase == .paired, let store else { return .notPaired }
        await store.reloadChanges() // a widget may have added some while the app was away
        await store.reloadHabits()
        await reload()
        guard let habit = habit(id) else { return .notFound }
        let day = day ?? habit.today.day
        guard day == habit.today.day || day == habit.yesterday.day else { return .tooLate }
        // A time of day may be given by its id or by its name ("Evening").
        var chosen = slot
        if let slot, !habit.isWeekly {
            let wanted = slot.trimmingCharacters(in: .whitespaces).lowercased()
            guard let match = habit.schedule.slots.first(where: { $0.id == wanted || $0.name.lowercased() == wanted }) else {
                return .noSuchSlot(habit.schedule.slots.map { $0.name.isEmpty ? $0.id : $0.name })
            }
            chosen = match.id
        } else if habit.isWeekly {
            chosen = nil
        }
        guard habit.isOpen(slot: chosen, on: day) else { return .alreadyDone }
        await checkIn(habit, slot: chosen, yesterday: day != habit.today.day, source: source)
        return .checkedIn
    }

    /// True while a change to this habit is waiting to be sent.
    func hasWaitingChanges(habit id: Int) -> Bool {
        changes.contains { $0.habitID == id && $0.isWaiting }
    }

    // Making and changing habits themselves needs the Mac: unlike a check-in, there is
    // nothing useful to show for a habit the Mac hasn't accepted. Each returns what
    // went wrong, in words for the user, or nil.

    /// Creates a habit, or saves an edit to one.
    func saveHabit(_ draft: HabitDraft, editing habit: Habit? = nil) async -> String? {
        await managing { client in
            if let habit {
                try await client.updateHabit(habit.id, rev: habit.rev, draft)
            } else {
                try await client.createHabit(draft, key: UUID())
            }
        }
    }

    func setHabit(_ habit: Habit, paused: Bool? = nil, archived: Bool? = nil) async -> String? {
        await managing { try await $0.setHabit(habit.id, paused: paused, archived: archived) }
    }

    func deleteHabit(_ habit: Habit) async -> String? {
        let failure = await managing { client in
            try await client.deleteHabit(habit.id)
            return nil
        }
        if failure == nil {
            await store?.forget(habit: habit.id)
            await reload()
        }
        return failure
    }

    private func managing(_ change: (HubClient) async throws -> Habit?) async -> String? {
        guard let client, let store else { return "This iPhone isn’t connected to a Mac." }
        do {
            if let habit = try await change(client) { await store.keep(habit) }
            await reload()
            return nil
        } catch HubError.habitConflict(let current) {
            await store.keep(current)
            await reload()
            return "“\(current.name)” was changed on your Mac while you were editing. It is shown as it is now; make your change again."
        } catch HubError.notFound {
            return "That habit is no longer on your Mac."
        } catch let error as HubError {
            if case .invalid(_, let message) = error { return message }
            report(error)
            return "Your Mac can’t be reached right now. Habits can be changed when it can; check-ins don’t need it."
        } catch {
            return nil // cancelled
        }
    }

    /// A habit's past for a calendar, if the Mac can be reached.
    func history(of habit: Habit) async -> HabitHistory? {
        try? await client?.habitHistory(habit.id)
    }

    // MARK: Changes

    /// Saves a change, shows it, and sends it if the Mac can be reached.
    @discardableResult
    func make(_ kind: PendingChange.Kind) async -> PendingChange? {
        guard let store else { return nil }
        let change = await store.add(kind)
        await reload()
        await send()
        return change
    }

    /// Sends waiting changes in order. If a send is already running, one more runs after it,
    /// and this call waits for that too.
    func send() async {
        if let sending {
            sendAgain = true
            await sending.value
            return
        }
        let run = Task { await self.runSend() }
        sending = run
        await run.value
        sending = nil
    }

    private func runSend() async {
        guard let engine else { return }
        repeat {
            sendAgain = false
            guard await engine.store.changes.contains(where: \.isWaiting) else { break }
            isSending = true
            let before = Set(changes.filter(\.needsAttention).map(\.id))
            let outcome = await engine.replay()
            isSending = false
            await reload()
            if case .interrupted(let error) = outcome {
                report(error)
                break
            }
            if issue?.mayClearByItself == true { issue = nil }
            let setAside = changes.filter { $0.needsAttention && !before.contains($0.id) }
            if let first = setAside.first {
                notice = Notice(text: setAside.count == 1 ? Self.attentionText(first) : "\(setAside.count) changes need your decision.", isError: true)
            } else {
                await tellSaid()
            }
        } while sendAgain
    }

    /// Tells what the Mac answered wishes said on this iPhone (perhaps by a Shortcut,
    /// perhaps while offline), once, and only while the app is on screen.
    private func tellSaid() async {
        guard isOnScreen, !holdingSaid, let store else { return }
        let said = await store.takeSaid()
        guard let first = said.first else { return }
        // One answer per wish, in the order they were said, so none said offline goes unheard.
        notice = said.count == 1 ? Notice(text: first) : Notice(text: "\(said.count) wishes reached your Mac", lines: said)
    }

    /// Whether the Mac takes wishes (API revision 9 or later). What it said this time the
    /// app ran comes first, then what was kept from last time; if neither has been heard
    /// (a Shortcut that started the app, say), it is asked. Nil if it can't be reached.
    func takesWishes() async -> Bool? {
        if let macRevision { return macRevision >= HubClient.aspirationsRevision }
        if let aspirationsSupported { return aspirationsSupported }
        guard let client, issue == nil, let check = try? await client.checkCompatibility(), let revision = check.meta?.api.revision else { return nil }
        macVersion = check.meta?.app?.version ?? macVersion
        macRevision = revision
        return revision >= HubClient.aspirationsRevision
    }

    /// Whether a line can be read as a wish, as quick capture shows it before it is sent.
    /// Until the Mac has said, it can: the line is checked again when it is said.
    var mayWish: Bool {
        macRevision.map { $0 >= HubClient.aspirationsRevision } ?? aspirationsSupported ?? true
    }

    private static func attentionText(_ change: PendingChange) -> String {
        switch change.state {
        case .conflict: "This task changed on your Mac too. Choose which version to keep."
        case .taskDeleted: "This task was deleted on your Mac. Your change is kept."
        case .rejected(let message): message
        case .waiting: ""
        }
    }

    /// Edits a task's fields. An edit made while an earlier one to the same task is still
    /// waiting joins it, so going offline and changing five things sends one change.
    func update(_ id: Int, _ patch: TaskPatch) async {
        guard !patch.isEmpty, let store, let shown = task(id), let cached = list.tasks.first(where: { $0.id == id }) else { return }
        let before = TaskPatch(of: shown, fields: patch.fields)
        if sending == nil, let last = changes.last(where: { $0.taskID == id }), last.isWaiting, case .update(_, let baseRev, let base, let earlier) = last.kind {
            let joined = PendingChange.Kind.update(task: id, baseRev: baseRev, base: before.merging(base), patch: earlier.merging(patch))
            await store.put(PendingChange(id: last.id, createdAt: last.createdAt, kind: joined))
            await reload()
            await send()
        } else {
            await make(.update(task: id, baseRev: cached.rev, base: before, patch: patch))
        }
    }

    func complete(_ id: Int) async {
        guard let task = task(id) else { return }
        let index = TaskIndex(tasks)
        let waitingForIt = tasks.filter { $0.status.isOpen && index.blockedBy($0) == [id] }
        await make(.complete(task: id))
        if task.repeats != nil, issue == nil, let next = tasks.first(where: { $0.title == task.title && $0.status == .todo && $0.repeats == task.repeats && $0.id > id }) {
            notice = Notice(text: "Done. The next one is due \(next.due?.label(relativeTo: .today()).lowercased() ?? "later").")
        } else if issue == nil {
            // The tasks that waited only for this one, and can now be worked on.
            let now = TaskIndex(tasks)
            let ready = waitingForIt.compactMap { self.task($0.id) }.filter { now.isReady($0, today: .today()) }
            if ready.count == 1 { notice = Notice(text: "“\(ready[0].title)” is ready now.") }
            else if ready.count > 1 { notice = Notice(text: "\(ready.count) tasks are ready now.") }
        }
    }

    func delete(_ id: Int) async {
        guard let cached = list.tasks.first(where: { $0.id == id }) else { return }
        await make(.delete(task: id, baseRev: cached.rev))
    }

    func addComment(_ id: Int, _ text: String) async {
        await make(.comment(task: id, text: text))
    }

    func addSubtask(_ id: Int, _ title: String) async {
        // A stand-in id, below any id this task's subtasks have, until the Mac assigns the real one.
        let localID = min(task(id)?.subtasks.map(\.id).min() ?? 0, 0) - 1
        await make(.addSubtask(task: id, title: title, localID: localID))
    }

    func setSubtask(_ id: Int, _ subtask: Int, done: Bool) async {
        await make(.setSubtask(task: id, subtask: subtask, done: done))
    }

    func renameSubtask(_ id: Int, _ subtask: Int, _ title: String) async {
        await make(.renameSubtask(task: id, subtask: subtask, title: title))
    }

    func removeSubtask(_ id: Int, _ subtask: Int) async {
        await make(.removeSubtask(task: id, subtask: subtask))
    }

    // MARK: Quick capture

    /// Adds a task from one line. The Mac reads the line, so offline it is kept as typed
    /// and shown as waiting until the Mac is reachable.
    func capture(_ line: String) async {
        guard let change = await make(.capture(line: line)) else { return }
        if let still = changes.first(where: { $0.id == change.id }) {
            if still.isWaiting { notice = Notice(text: "Saved. It will be added when your Mac can be reached.") }
        } else {
            notice = Notice(text: "Added")
        }
    }

    enum CaptureOutcome {
        case added, waiting, notPaired
        case refused(String)
    }

    /// Quick capture from outside the app (Shortcuts, Siri, the Action button). The line is
    /// saved at once; this then waits a few seconds to see whether it reached the Mac, so
    /// the answer can say which.
    func captureFromOutside(_ line: String, waitingAtMost seconds: Double = 8) async -> CaptureOutcome {
        await start()
        guard phase == .paired, let store else { return .notPaired }
        let change = await store.add(.capture(line: line))
        await reload()
        let sending = Task { await self.send() }
        let deadline = Date().addingTimeInterval(seconds)
        while Date() < deadline, changes.contains(where: { $0.id == change.id && $0.isWaiting }), issue == nil {
            try? await Task.sleep(for: .milliseconds(100))
        }
        _ = sending
        guard let still = changes.first(where: { $0.id == change.id }) else { return .added }
        if case .rejected(let message) = still.state { return .refused(message) }
        return .waiting
    }

    /// How the Mac would read a line, for showing while typing. Nil if it can't be asked.
    func preview(_ line: String) async -> ParsedCapture? {
        guard issue == nil else { return nil }
        return try? await client?.preview(line)
    }

    // MARK: Changes that were set aside

    /// A conflicted edit, decided: `mine` holds the fields to send after all, on top of the Mac's version.
    func resolveEdit(_ change: PendingChange, keeping mine: TaskPatch) async {
        await store?.resolveEdit(change.id, keeping: mine)
        await reload()
        await send()
    }

    func resolveDelete(_ change: PendingChange, deleteAnyway: Bool) async {
        await store?.resolveDelete(change.id, deleteAnyway: deleteAnyway)
        await reload()
        await send()
    }

    /// Puts back a task that was deleted on the Mac, with the changes that were waiting for it.
    func restoreTask(for change: PendingChange) async {
        await store?.restoreTask(for: change.id)
        await reload()
        await send()
    }

    /// Gives a change up. Only ever called because the user chose to.
    func discard(_ change: PendingChange) async {
        await store?.discard(change.id)
        await reload()
        await send() // changes that were waiting behind it can go now
    }

    /// Sends a refused change again.
    func tryAgain(_ change: PendingChange) async {
        await store?.retry(change.id)
        await reload()
        await send()
    }
}
