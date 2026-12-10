// The sync status line, the backoff and the addresses sync may reach: ported
// from cli/internal/hubsync/line_test.go.

import Foundation
import Testing
@testable import TodosKit

@Suite("Sync status line")
struct SyncLineTests {
    static let fixture = URL(fileURLWithPath: #filePath).resolvingSymlinksInPath()
        .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        .appendingPathComponent("test/fixtures/sync-status-lines.json")

    /// The status line in the same words as src/sync-status.js, for every device
    /// case in test/fixtures/sync-status-lines.json. The hub's own lines are the
    /// Mac's, and not said here.
    @Test func statusLines() throws {
        let raw = try Data(contentsOf: Self.fixture)
        let fixture = try #require(try JSONSerialization.jsonObject(with: raw) as? [String: Any])
        let now = try #require(ISO8601DateFormatter().date(from: fixture["now"] as! String))
        var n = 0
        for c in fixture["cases"] as! [[String: Any]] {
            let status = try JSONSerialization.data(withJSONObject: c["status"]!)
            let s = try JSONDecoder().decode(HubSync.Status.self, from: status)
            if s.role != "device" { continue }
            n += 1
            #expect(SyncLine.line(s, now: now, here: c["here"] as! String) == c["line"] as! String, "\(String(decoding: status, as: UTF8.self))")
        }
        #expect(n > 0, "no device cases")
    }

    @Test func backoff() {
        let want: [Duration] = [.seconds(30), .seconds(60), .seconds(120), .seconds(240), .seconds(480), .seconds(960), .seconds(1800), .seconds(1800)]
        for (i, w) in want.enumerated() {
            #expect(HubSync.backoff(i + 1) == w, "after \(i + 1) failures")
        }
    }

    @Test func addresses() {
        let cases: [String: Bool] = [
            "https://my-mac.tailnet.ts.net": true,
            "http://100.64.0.7:7420": true, // the tailnet, where WireGuard already encrypts
            "http://[fd7a:115c:a1e0::1]:7420": true,
            "http://100.128.0.1": false, // just past the tailnet
            "http://my-mac.tailnet.ts.net": false, // a name could lead anywhere
            "http://192.168.1.4": false,
            "http://127.0.0.1:7491": false, // only in tests
            "ftp://my-mac": false,
        ]
        for (address, ok) in cases {
            #expect(((try? HubSync.checkAddress(address, allowLoopback: false)) != nil) == ok, "\(address)")
        }
        #expect((try? HubSync.checkAddress("http://127.0.0.1:7491", allowLoopback: true)) != nil)
        #expect((try? HubSync.checkAddress("http://localhost:7491", allowLoopback: true)) != nil)
    }
}
