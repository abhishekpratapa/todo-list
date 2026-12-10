// What LocalAPI's /sync routes ask of whatever syncs this iPhone with the Mac. The
// app's DeviceList answers it with HubSync; with none, the routes say sync is off.

import Foundation
import TodosFold

public protocol LocalSync: Sendable {
    /// GET /sync/status: the status as the Go todosd writes it (HubSync.Status).
    func status() async -> HubSync.Status
    /// POST /sync: sync now, and say how it went.
    func syncNow() async -> HubSync.Status
    /// POST /sync/setup { address, token }.
    func setup(address: String, token: String) async throws -> HubSync.Status
    /// GET and POST /sync/repair: what it would do, or does with yes.
    func repair(yes: Bool) async throws -> HubSync.RepairResult
    /// POST /sync/off.
    func off() async -> HubSync.Status
    /// After a change that made something: sync, waiting at most this long for the
    /// Mac to number it (the Go's NumberWait). Returns at once when sync is off.
    func waitForNumbers(seconds: Double) async
}
