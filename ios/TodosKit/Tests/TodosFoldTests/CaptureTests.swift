// The shared cases for quick capture and the date words
// (test/fixtures/capture-cases.json), made by running the Node code. Ported from
// cli/internal/fold/capture_test.go.

import Foundation
import Testing
@testable import TodosFold

/// The repository's root: the nearest folder above this file (followed through
/// a symbolic link, if it is one) that holds test/fixtures.
func repositoryRoot(_ file: String = #filePath) -> URL {
    for start in [URL(fileURLWithPath: file), URL(fileURLWithPath: file).resolvingSymlinksInPath()] {
        var dir = start.deletingLastPathComponent()
        while dir.path != "/" {
            if FileManager.default.fileExists(atPath: dir.appendingPathComponent("test/fixtures").path) {
                return dir
            }
            dir = dir.deletingLastPathComponent()
        }
    }
    return URL(fileURLWithPath: file).deletingLastPathComponent()
}

@Suite struct CaptureTests {
    @Test func captureCases() throws {
        let raw = try Data(contentsOf: repositoryRoot().appendingPathComponent("test/fixtures/capture-cases.json"))
        let doc = try Decode(raw)
        let cases = (doc as! Obj).Arr("cases")
        try #require(cases.count >= 200, "only \(cases.count) cases")
        func run(_ f: () throws -> Any?) -> Obj {
            do {
                return Obj("ok", try f())
            } catch {
                return Obj("error", errorText(error))
            }
        }
        for x in cases {
            let c = x as! Obj
            let now = (try? GoParse(RFC3339Nano, c.Str("now"))) ?? zeroTime
            let loc = try #require(LoadLocation(c.Str("zone")), "no zone \(c.Str("zone"))")
            let clock = Clock(Now: now, Loc: loc)
            let got: Any?
            let what: String
            if c.Has("quickadd") {
                what = "quickadd " + c.Str("quickadd")
                let p = ParseQuickAdd(c.Str("quickadd"), clock)
                got = Obj("title", p.Title, "fields", p.Fields)
            } else if c.Has("due") {
                what = "due " + c.Str("due")
                got = run { try ParseDue(c.Get("due"), "due date", clock) }
            } else if c.Has("remind") {
                what = "remind " + c.Str("remind")
                got = run { try ParseRemind(c.Get("remind"), clock) }
            } else {
                let args = c.Arr("nextDue")
                let from = args[0] as? String ?? ""
                what = "nextDue " + from + " " + (args[1] as! String)
                got = run { try NextDue(from, args[1] as! String, clock.today()) }
            }
            #expect(Canonical(got) == Canonical(c.Get("expect")),
                    "\(what), at \(c.Str("now")) in \(c.Str("zone")):\n got \(Canonical(got))\nwant \(Canonical(c.Get("expect")))")
        }
    }
}
