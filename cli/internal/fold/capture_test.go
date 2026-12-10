package fold

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

// The shared cases for quick capture and the date words
// (test/fixtures/capture-cases.json), made by running the Node code.
func TestCaptureCases(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "test", "fixtures", "capture-cases.json"))
	if err != nil {
		t.Fatal(err)
	}
	doc, err := Decode(raw)
	if err != nil {
		t.Fatal(err)
	}
	cases := doc.(*Obj).Arr("cases")
	if len(cases) < 200 {
		t.Fatalf("only %d cases", len(cases))
	}
	run := func(v any, err error) *Obj {
		if err != nil {
			return NewObj("error", err.Error())
		}
		return NewObj("ok", v)
	}
	for _, x := range cases {
		c := x.(*Obj)
		now, _ := time.Parse(time.RFC3339Nano, c.Str("now"))
		loc, err := time.LoadLocation(c.Str("zone"))
		if err != nil {
			t.Fatal(err)
		}
		clock := Clock{Now: now, Loc: loc}
		var got any
		var what string
		switch {
		case c.Has("quickadd"):
			what = "quickadd " + c.Str("quickadd")
			p := ParseQuickAdd(c.Str("quickadd"), clock)
			got = NewObj("title", p.Title, "fields", p.Fields)
		case c.Has("due"):
			what = "due " + c.Str("due")
			got = run(ParseDue(c.Get("due"), "due date", clock))
		case c.Has("remind"):
			what = "remind " + c.Str("remind")
			got = run(ParseRemind(c.Get("remind"), clock))
		default:
			args := c.Arr("nextDue")
			from, _ := args[0].(string)
			what = "nextDue " + from + " " + args[1].(string)
			got = run(NextDue(from, args[1].(string), clock.today()))
		}
		if Canonical(got) != Canonical(c.Get("expect")) {
			t.Errorf("%s, at %s in %s:\n got %s\nwant %s", what, c.Str("now"), c.Str("zone"), Canonical(got), Canonical(c.Get("expect")))
		}
	}
}
