// What syncing with the Mac leaves for the owner to see and settle (docs/SYNC.md,
// sections 6, 14 and 15): conflict copies of a task's title or notes, tasks deleted
// elsewhere while edited here, and a sync that stopped and needs repairing.

import Foundation
import TodosKit

extension AppModel {
    /// Tasks with conflict copies waiting to be settled.
    var tasksWithCopies: [TodoTask] {
        tasks.filter { $0.copyCount > 0 }
    }

    /// The status line, as every device words it ("⇅ synced 3m ago").
    var syncLine: String? {
        guard let line = syncStatus?.line, !line.isEmpty else { return nil }
        return line
    }

    /// Makes copy `copy` the value of its field. Returns what went wrong, or nil.
    func keepCopy(_ task: TodoTask, _ copy: ConflictCopy) async -> String? {
        await settling(task) { try await $0.keepCopy(task.id, copy: copy.id) }
    }

    /// Drops one copy and keeps the value as it is.
    func dropCopy(_ task: TodoTask, _ copy: ConflictCopy) async -> String? {
        await settling(task) { try await $0.dropCopy(task.id, copy: copy.id) }
    }

    /// Keeps the field's current value and drops its copies.
    func keepCurrent(_ task: TodoTask, field: String) async -> String? {
        await settling(task) { try await $0.keepCurrent(task.id, field: field) }
    }

    private func settling(_ task: TodoTask, _ change: (HubClient) async throws -> TodoTask) async -> String? {
        guard let client, let store else { return "This iPhone isn’t connected to a Mac." }
        do {
            await store.keep(try await change(client))
            await reload()
            if let device { Task { await device.hub.poke() } }
            return nil
        } catch HubError.notFound {
            return "That copy has already been settled."
        } catch let error as HubError {
            if case .invalid(_, let message) = error { return message }
            report(error)
            return "This couldn’t be settled just now."
        } catch {
            return nil
        }
    }

    /// Reads the deleted tasks (Recently Deleted).
    func loadDeleted() async {
        guard let client else { return }
        deletedTasks = (try? await client.deletedTasks()) ?? deletedTasks
    }

    /// Brings a deleted task back, with any changes made to it elsewhere after it was deleted.
    func restore(_ deleted: DeletedTask) async -> String? {
        guard let client, let store else { return "This iPhone isn’t connected to a Mac." }
        do {
            await store.keep(try await client.restore(deleted.id))
            // Shown at once: a refresh already under way would only queue another.
            await reload()
            await loadDeleted()
            await refresh()
            if let device { Task { await device.hub.poke() } }
            return nil
        } catch HubError.notFound {
            await loadDeleted()
            return "That task is no longer deleted."
        } catch let error as HubError {
            if case .invalid(_, let message) = error { return message }
            return "It couldn’t be brought back just now."
        } catch {
            return nil
        }
    }

    /// What Repair would do (yes: false), or does it (yes: true). Nil and a message when it can't.
    func repair(yes: Bool) async -> (HubSync.RepairResult?, String?) {
        guard let device else { return (nil, "This iPhone keeps no list of its own yet.") }
        do {
            let result = try await device.hub.repair(yes: yes)
            if yes {
                // A copy that became a device of its own has a new token: keep it.
                if let token = result.token, let paired = try? credentials.load() {
                    try? credentials.save(HubCredentials(address: paired.address, token: token))
                }
                await syncWithMac()
                await refresh()
            }
            return (result, nil)
        } catch let error as SyncError {
            return (nil, error.message)
        } catch {
            return (nil, "Repair couldn’t reach your Mac.")
        }
    }
}
