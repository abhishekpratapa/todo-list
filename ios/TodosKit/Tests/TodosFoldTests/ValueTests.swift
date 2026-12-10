import Foundation
import Testing
@testable import TodosFold

@Suite struct ValueTests {
    @Test func numbersAsJavaScriptWritesThem() {
        let cases: [(Double, String)] = [(1, "1"), (-0.5, "-0.5"), (0.1, "0.1"), (1e21, "1e+21"), (1e20, "100000000000000000000"), (0.000001, "0.000001"), (1e-7, "1e-7"), (123.456, "123.456"), (1.5e300, "1.5e+300"), (2.5e-8, "2.5e-8"), (1796826000123, "1796826000123")]
        for (f, s) in cases { #expect(formatNumber(f) == s, "\(f)") }
    }

    @Test func goPercentV() {
        let cases: [(Double, String)] = [(1e6, "1e+06"), (123456789, "1.23456789e+08"), (123456, "123456"), (0.00001, "1e-05"), (-0.0001, "-0.0001"), (3, "3"), (0.5, "0.5")]
        for (f, s) in cases { #expect(formatG(f) == s, "\(f)") }
    }

    @Test func keepsKeyOrderAndSortsCanonically() throws {
        let v = try Decode(#"{"b":1,"a":[true,null,"xé\n"],"é":{"z":2,"y":1.5}}"#) as! Obj
        #expect(v.Keys() == ["b", "a", "é"])
        #expect(MarshalString(v) == #"{"b":1,"a":[true,null,"xé\n"],"é":{"z":2,"y":1.5}}"#)
        #expect(Canonical(v) == #"{"a":[true,null,"xé\n"],"b":1,"é":{"y":1.5,"z":2}}"#)
        let c = CloneObj(v)
        c.Obj("é")!.Set("z", 3.0)
        #expect(v.Obj("é")!.Num("z") == 2)
        let missing: Obj? = nil
        #expect(missing.Obj("x").Str("y") == "")
    }

    @Test func goTime() throws {
        let ny = TimeZone(identifier: "America/New_York")!
        // 2026-03-08 02:30 does not exist in New York; Go gives 01:30 EST, as below.
        let t = GoDate(2026, 3, 8, 2, 30, 0, 0, ny)
        #expect(t.Format(RFC3339) == "2026-03-08T01:30:00-05:00")
        #expect(GoDate(2026, 11, 1, 1, 30, 0, 0, ny).Format(RFC3339) == "2026-11-01T01:30:00-04:00")
        #expect(GoDate(2026, 13, 0, 0, 0, 0, 0, UTC).Format("2006-01-02") == "2026-12-31")
        #expect(GoDate(2024, 1, 31, 0, 0, 0, 0, UTC).AddDate(0, 1, 0).Format("2006-01-02") == "2024-03-02")
        let p = try GoParse(RFC3339Nano, "2026-12-09T14:20:00.123Z")
        #expect(p.UnixMilli() == 1796826000123)
        #expect(ISO(1796826000123) == "2026-12-09T14:20:00.123Z")
        #expect(p.In(ny).Format("2006-01-02 15:04") == "2026-12-09 09:20")
        #expect(p.Weekday() == 3)
        #expect((try? GoParse("2006-01-02", "2026-02-30")) == nil)
        let o = try GoParse(RFC3339Nano, "2026-12-09T14:20:00+05:30")
        #expect(o.UTC().Format(RFC3339) == "2026-12-09T08:50:00Z")
    }
}
