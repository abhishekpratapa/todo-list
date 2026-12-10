// A device's history on disk: its own log and its copies of every other device's,
// the fold of all of them, and making a change (docs/SYNC.md, sections 2, 3 and 8).
// Ported from cli/internal/store/log.go (the Go port of src/log.js).
//
//	data/sync/device.json         { id, name, role, layout, created }
//	data/sync/logs/<device>.jsonl one per device, this one's included; one event per line
//	data/sync/lock                held while appending
//
// On the iPhone several processes append to the same logs (the app, the widget,
// the share extension, Shortcuts), each under the lock. So a log can also read
// what another process appended since it last looked (ReadMore), which the Go,
// with a single writer, never needs.

import CryptoKit
import Foundation

/// One device's log: a file of events, one to a line, that only that device ever
/// appends to. A sync copies other devices' logs here the same way, keeping their
/// lines exactly as they were written: the hash of a log is of its lines, so every
/// copy of it must hold the same bytes.
public final class Log {
    public let Device: String
    public let File: String
    public internal(set) var Events: [Event] = []
    var lines: [String] = []
    var hashes: [String] = [] // hashes[i] is the hash up to and including line i
    var bytes: Int64 = 0 // how much of the file has been read, in whole lines
    var inode: UInt64 = 0 // the file read, to notice one replaced by another process (Swift only)

    init(Device: String, File: String) {
        self.Device = Device
        self.File = File
    }
}

/// chain is the hash of a log up to a line: h(i) = sha256(h(i-1) ‖ line i).
func chain(_ prev: String, _ line: String) -> String {
    var h = SHA256()
    h.update(data: Data(prev.utf8))
    h.update(data: Data(line.utf8))
    return h.finalize().map { String(format: "%02x", $0) }.joined()
}

public func NewLog(_ dir: String, _ device: String) -> Log {
    Log(Device: device, File: (dir as NSString).appendingPathComponent(device + ".jsonl"))
}

extension Log {
    public func Count() -> Int { Events.count }

    /// Hash is the hash of the whole log ("" for none).
    public func Hash() -> String { HashAt(hashes.count) }

    /// HashAt is the hash of the first n lines ("" for none).
    public func HashAt(_ n: Int) -> String {
        if n <= 0 || n > hashes.count { return "" }
        return hashes[n - 1]
    }

    /// Lines are lines from+1 to to (counting from 1), exactly as written.
    public func Lines(_ from: Int, _ to: Int) -> [String] {
        let to = min(to, lines.count)
        if to <= from { return [] }
        return Array(lines[from..<to])
    }

    /// Read reads the log from the start. A last line without its newline is a
    /// write a crash cut short: it is left, and cut off before the next append.
    public func Read() throws {
        Events = []
        lines = []
        hashes = []
        bytes = 0
        inode = 0
        guard let raw = FileManager.default.contents(atPath: File) else {
            if FileManager.default.fileExists(atPath: File) { throw GoError("open \(File): can't be read") }
            return
        }
        inode = fileNumber(File)
        guard let end = raw.lastIndex(of: 0x0A) else { return }
        for part in raw[raw.startIndex..<end].split(separator: 0x0A, omittingEmptySubsequences: false) {
            let ev: Event
            do {
                ev = try ParseEvent(Data(part))
            } catch {
                throw GoError("line \(Events.count + 1) of \(File) is not an event")
            }
            try check(ev, Events.count)
            // Known difference: a line that isn't valid UTF-8 (which no implementation
            // writes) can't be kept byte for byte in a Swift String, as Go keeps it.
            take(String(decoding: part, as: UTF8.self), ev)
        }
        bytes = Int64(end - raw.startIndex + 1)
    }

    func check(_ ev: Event, _ at: Int) throws {
        if ev.D != Device {
            throw GoError("line \(at + 1) of \(File) is from device \(ev.D), not \(Device)")
        }
        if ev.S != at + 1 {
            throw GoError("line \(at + 1) of \(File) has sequence number \(ev.S)")
        }
    }

    func take(_ line: String, _ ev: Event) {
        hashes.append(chain(Hash(), line))
        lines.append(line)
        Events.append(ev)
    }

    /// trim cuts off a last line a crash left without its newline.
    func trim() throws {
        guard let size = fileSize(File), size != bytes else { return }
        if truncate(File, off_t(bytes)) != 0 { throw posixError("truncate", File) }
    }

    /// Append writes events of this log's device, which must carry on from its
    /// last one, in one write, and syncs it to disk.
    public func Append(_ events: [Event]) throws {
        let lines = events.map { String(decoding: $0.Line(), as: UTF8.self) }
        try AppendLines(lines, events)
    }

    /// AppendLines is Append for lines another device wrote, kept exactly.
    public func AppendLines(_ lines: [String], _ events: [Event]) throws {
        if events.isEmpty { return }
        try trim()
        var b = ""
        for (i, ev) in events.enumerated() {
            do {
                try check(ev, Events.count + i)
            } catch {
                throw GoError("event \(ev.UID()) doesn't carry on \(Device)'s log at \(Events.count)")
            }
            if lines[i].utf8.contains(where: { $0 == 0x0D || $0 == 0x0A }) {
                throw GoError("event \(ev.UID()) is not one line")
            }
            b += lines[i]
            b += "\n"
        }
        try FileManager.default.createDirectory(atPath: (File as NSString).deletingLastPathComponent, withIntermediateDirectories: true,
                                                attributes: [.posixPermissions: 0o700])
        let fd = open(File, O_WRONLY | O_APPEND | O_CREAT | O_CLOEXEC, 0o600)
        if fd < 0 { throw posixError("open", File) }
        let data = Array(b.utf8)
        var done = 0
        while done < data.count {
            let n = data[done...].withUnsafeBytes { write(fd, $0.baseAddress, $0.count) }
            if n < 0 {
                if errno == EINTR { continue }
                let e = posixError("write", File)
                close(fd)
                throw e
            }
            done += n
        }
        // F_FULLFSYNC, as Go's File.Sync does on Apple's systems: fsync alone leaves it in the drive's cache.
        if fcntl(fd, F_FULLFSYNC) != 0, fsync(fd) != 0 {
            let e = posixError("sync", File)
            close(fd)
            throw e
        }
        if close(fd) != 0 { throw posixError("close", File) }
        if inode == 0 { inode = fileNumber(File) }
        for (i, ev) in events.enumerated() {
            take(lines[i], ev)
            bytes += Int64(lines[i].utf8.count + 1)
        }
    }

    /// Cut cuts the log back to its first n events. Only repair does this, and only
    /// to events of this device's own that never left it.
    public func Cut(_ n: Int) throws {
        if n >= Events.count { return }
        var size: Int64 = 0
        for line in lines[..<n] {
            size += Int64(line.utf8.count + 1)
        }
        if truncate(File, off_t(size)) != 0 { throw posixError("truncate", File) }
        Events = Array(Events[..<n])
        lines = Array(lines[..<n])
        hashes = Array(hashes[..<n])
        bytes = size
    }

    /// ReadMore reads the whole lines another process appended since this log was
    /// last read or written, and returns their events. It returns nil when the file
    /// no longer carries on from what was read (cut, rewritten or replaced by a
    /// repair in another process): then everything must be read again. (Swift only:
    /// the Go has one writer.)
    func ReadMore() throws -> [Event]? {
        guard let size = fileSize(File) else {
            return bytes == 0 ? [] : nil
        }
        if size < bytes { return nil }
        if bytes > 0, fileNumber(File) != inode { return nil }
        if size == bytes, bytes == 0 { return [] }
        guard let h = FileHandle(forReadingAtPath: File) else { return nil }
        defer { try? h.close() }
        // From the start of the last line read, to check it is still there.
        let last = lines.last.map { Array($0.utf8) + [0x0A] } ?? []
        let from = UInt64(bytes) - UInt64(last.count)
        try h.seek(toOffset: from)
        let raw = try h.readToEnd() ?? Data()
        guard raw.count >= last.count, raw.prefix(last.count).elementsEqual(last) else { return nil }
        let rest = raw.dropFirst(last.count)
        guard let end = rest.lastIndex(of: 0x0A) else { return [] }
        if inode == 0 { inode = fileNumber(File) }
        var fresh: [Event] = []
        for part in rest[rest.startIndex..<end].split(separator: 0x0A, omittingEmptySubsequences: false) {
            guard let ev = try? ParseEvent(Data(part)), (try? check(ev, Events.count)) != nil else { return nil }
            take(String(decoding: part, as: UTF8.self), ev)
            bytes += Int64(part.count + 1)
            fresh.append(ev)
        }
        return fresh
    }
}

/// ListLogs is the logs in a folder, by device id.
public func ListLogs(_ dir: String) throws -> [String] {
    let names: [String]
    do {
        names = try FileManager.default.contentsOfDirectory(atPath: dir)
    } catch let e as CocoaError where e.code == .fileReadNoSuchFile {
        return []
    }
    var out: [String] = []
    for name in names where name.hasSuffix(".jsonl") {
        out.append(String(name.dropLast(".jsonl".count)))
    }
    SliceStable(&out, goLess)
    return out
}

func fileSize(_ file: String) -> Int64? {
    var st = stat()
    guard stat(file, &st) == 0 else { return nil }
    return Int64(st.st_size)
}

func fileNumber(_ file: String) -> UInt64 {
    var st = stat()
    guard stat(file, &st) == 0 else { return 0 }
    return UInt64(st.st_ino)
}

func posixError(_ op: String, _ file: String) -> GoError {
    GoError("\(op) \(file): \(String(cString: strerror(errno)))")
}

// MARK: The lock

/// WithLock runs fn holding a lock folder, as every copy of Todos takes its
/// locks: made to take it, removed to give it back, and taken over when it is
/// ten seconds old (a writer that died). On the iPhone the app, the widget, the
/// share extension and Shortcuts each take it in their own process.
@discardableResult
public func WithLock<T>(_ dir: String, _ fn: () throws -> T) throws -> T {
    try FileManager.default.createDirectory(atPath: (dir as NSString).deletingLastPathComponent, withIntermediateDirectories: true,
                                            attributes: [.posixPermissions: 0o700])
    let deadline = Date().addingTimeInterval(5)
    while true {
        if mkdir(dir, 0o700) == 0 { break }
        if errno != EEXIST { throw posixError("mkdir", dir) }
        var st = stat()
        if stat(dir, &st) == 0 {
            let modified = Double(st.st_mtimespec.tv_sec) + Double(st.st_mtimespec.tv_nsec) / 1e9
            if Date().timeIntervalSince1970 - modified > 10 {
                rmdir(dir)
                continue
            }
        }
        if Date() > deadline {
            throw GoError("timed out waiting for the todo store lock")
        }
        usleep(15_000)
    }
    defer { try? FileManager.default.removeItem(atPath: dir) }
    return try fn()
}
