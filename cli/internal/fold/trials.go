package fold

import (
	"fmt"
	"math"
	"regexp"
	"sort"
	"strings"
	"unicode/utf16"
)

// Aspirations worked out: whether a wish matches one already said, and how a
// pre-habit's rounds are going. The Go port of src/trials.js. Everything here is
// a pure function of an aspiration's rounds, its events and which day is
// "today"; nothing here is stored.

// The fixed rules (src/trials.js, RULES): the ones that are not settings.
const (
	ruleFloor    = 3       // a rate under a condition needs this many days on each side
	ruleDayStart = "03:00" // days are habit days
	dayMinutes   = 24 * 60
)

var (
	Anchors  = []string{"none", "place", "time", "cue", "either", "both"}
	Unlogged = []string{"missed", "skipped"}
	Stages   = []string{"wish", "prehabit", "habit", "dropped"}
	Outcomes = []string{"done", "missed"}
)

func pct(rate float64) string { return fmt.Sprintf("%s%%", formatNumber(jsRound(rate*100))) }

func capital(s string) string {
	// charAt(0) is one UTF-16 unit: half of a pair is left as it is.
	r := []rune(s)
	if len(r) == 0 || r[0] > 0xFFFF {
		return s
	}
	return jsUpper(string(r[0])) + string(r[1:])
}

func pluralWord(n int, word, many string) string {
	if many == "" {
		many = word + "s"
	}
	if n == 1 {
		return fmt.Sprintf("%d %s", n, word)
	}
	return fmt.Sprintf("%d %s", n, many)
}

func clockOf(m int) string { return fmt.Sprintf("%02d:%02d", m/60, m%60) }

func wrapMinutes(m int) int { return ((m % dayMinutes) + dayMinutes) % dayMinutes }

func daysFromTo(from, to string) int {
	return int(jsRound(float64(utcDay(to).UnixMilli()-utcDay(from).UnixMilli()) / 864e5))
}

// ---------- matching what was said ----------

// Words that say how a wish was put rather than what it is.
var filler = map[string]bool{}

func init() {
	for _, w := range strings.Fields(`i id im ive me my myself we would like love want wanna should could ought must
		need mean wish hope gonna going will really maybe just actually try trying to be
		start starting begin get getting go into do doing add make some more again regularly
		often every each daily habit habits a an the of in on at for with and it that`) {
		filler[w] = true
	}
}

var consonantPair = regexp.MustCompile(`([b-df-hj-np-tv-z])$`)

// stem is a light stemmer: enough that "typing", "types" and "type" are one
// word, and "faster" is "fast". Consistent rather than right.
func stem(word string) string {
	w := word
	was := w
	n := len16(w)
	switch {
	case n > 4 && strings.HasSuffix(w, "ies"):
		w = w[:len(w)-3] + "y"
	case n > 6 && strings.HasSuffix(w, "ation"):
		w = w[:len(w)-3]
	case n > 5 && strings.HasSuffix(w, "ing"):
		w = w[:len(w)-3]
	case n > 4 && strings.HasSuffix(w, "ed"):
		w = w[:len(w)-2]
	case n > 5 && (strings.HasSuffix(w, "er") || strings.HasSuffix(w, "ly")):
		w = w[:len(w)-2]
	case n > 3 && strings.HasSuffix(w, "s") && !strings.HasSuffix(w, "ss"):
		w = w[:len(w)-1]
	}
	// jogging -> jogg -> jog
	if w != was && len16(w) > 3 && len(w) >= 2 {
		last := w[len(w)-1]
		if w[len(w)-2] == last && consonantPair.MatchString(w) {
			w = w[:len(w)-1]
		}
	}
	if len16(w) > 3 && strings.HasSuffix(w, "e") {
		w = w[:len(w)-1]
	}
	return w
}

func len16(s string) int { return len(utf16.Encode([]rune(s))) }

var (
	apostrophes = regexp.MustCompile(`[’']`)
	nonWord     = regexp.MustCompile(`[^\p{L}\p{N}]+`)
)

// wordSet is a set of words that keeps the order they came in.
type wordSet struct {
	list []string
	has  map[string]bool
}

func (s *wordSet) add(w string) {
	if !s.has[w] {
		s.has[w] = true
		s.list = append(s.list, w)
	}
}

// wordsOf is the words of a wish that say what it is, stemmed.
func wordsOf(text string) *wordSet {
	plain := nonWord.ReplaceAllString(apostrophes.ReplaceAllString(jsLower(text), ""), " ")
	s := &wordSet{has: map[string]bool{}}
	for _, w := range strings.Split(plain, " ") {
		if w != "" && !filler[w] {
			s.add(stem(w))
		}
	}
	return s
}

type likeness struct {
	score float64
	match bool
}

// similarity is how alike two wordings are: Jaccard, matching at threshold.
func similarity(x, y *wordSet, threshold float64) likeness {
	if len(x.list) == 0 || len(y.list) == 0 {
		return likeness{}
	}
	shared := 0
	for _, w := range x.list {
		if y.has[w] {
			shared++
		}
	}
	score := float64(shared) / float64(len(x.list)+len(y.list)-shared)
	// One word inside another wording is too little to go on.
	least := min(len(x.list), len(y.list))
	contained := least >= 2 && shared == least
	return likeness{score: jsRound(score*1e4) / 1e4, match: score >= threshold-1e-9 || contained}
}

var stageOrder = map[string]int{"wish": 0, "prehabit": 0, "habit": 1, "dropped": 2}

func stageRank(s string) int {
	if r, ok := stageOrder[s]; ok {
		return r
	}
	return 3
}

type candidate struct {
	id    float64
	stage string
	texts []string
}

type match struct {
	id    float64
	stage string
	score float64
	text  string
}

// bestMatch is the aspiration a wording is best taken as, or nil. The closest
// wins; on a tie, one still in play beats one that graduated, which beats one
// put away, and then the oldest.
func bestMatch(text string, candidates []candidate, threshold float64) *match {
	words := wordsOf(text)
	var best *match
	for _, c := range candidates {
		for _, t := range c.texts {
			s := similarity(words, wordsOf(t), threshold)
			if !s.match {
				continue
			}
			better := best == nil || s.score > best.score ||
				(s.score == best.score && stageRank(c.stage) < stageRank(best.stage)) ||
				(s.score == best.score && stageOrder[c.stage] == stageOrder[best.stage] && hasStage(c.stage) == hasStage(best.stage) && c.id < best.id)
			if better {
				best = &match{c.id, c.stage, s.score, t}
			}
		}
	}
	return best
}

// hasStage: STAGE_ORDER[x] === STAGE_ORDER[y] in JavaScript is true for two
// unknown stages too (undefined === undefined).
func hasStage(s string) bool { _, ok := stageOrder[s]; return ok }

var titlePrefix = regexp.MustCompile(`(?i)^(i[’']?d (really )?(like|love) to|i would (really )?(like|love) to|i (really )?(want|need|mean|ought|have) to|i wanna|i should|i wish i (could|did)?|i must|i[’']?m going to|i[’']?m gonna)\s+`)
var titleEnd = regexp.MustCompile(`[.!]+$`)

// titleOf is how a wish reads as a title: what was said, less "I'd like to".
func titleOf(text string) string {
	t := strings.Join(strings.Fields(text), " ")
	t = titleEnd.ReplaceAllString(titlePrefix.ReplaceAllString(t, ""), "")
	return capital(t)
}

// saidDays is the different days something was said on within the window that
// ends today, counting from since (the day it last became a wish) if given.
func saidDays(expressions []*Obj, today string, since any, window int) []string {
	first := AddDays(today, -(window - 1))
	from := first
	if s, ok := since.(string); ok && s > first {
		from = s
	}
	seen := map[string]bool{}
	var out []string
	for _, e := range expressions {
		d := e.Str("day")
		if !seen[d] && d >= from && d <= today {
			seen[d] = true
			out = append(out, d)
		}
	}
	sort.Strings(out)
	return out
}

// ---------- rounds ----------

// indexAttempts is the attempts of a round that still stand, one per day: the
// latest logged, by when it happened and then by when it arrived.
func indexAttempts(events []*Obj) map[string]*Obj {
	undone := undoneSet(events)
	byDay := map[string]*Obj{}
	for _, e := range events {
		id, _ := e.Get("id").(float64)
		if e.Str("kind") != "attempt" || undone[id] {
			continue
		}
		was := byDay[e.Str("day")]
		if was == nil || e.Str("at") > was.Str("at") || (e.Str("at") == was.Str("at") && id > was.Num("id")) {
			byDay[e.Str("day")] = e
		}
	}
	return byDay
}

func perWeek(schedule *Obj) int {
	switch schedule.Str("kind") {
	case "daily":
		return 7
	case "days":
		return len(schedule.Arr("days"))
	}
	return schedule.Int("target")
}

func roundEnd(start string, plan *Obj) string { return AddDays(start, plan.Int("length")-1) }

// asks says whether a plan counted in days asks for a day. A plan counted in
// weeks asks for none in particular.
func asks(plan *Obj, day string) bool {
	s := plan.Obj("schedule")
	switch s.Str("kind") {
	case "daily":
		return true
	case "days":
		return containsStr(strs(s.Get("days")), weekdayOf(day))
	}
	return false
}

type row struct {
	day, state string
	attempt    *Obj
}

func dayRows(round *Obj, byDay map[string]*Obj, today, last string) []row {
	var rows []row
	plan := round.Obj("plan")
	weekly := plan.Obj("schedule").Str("kind") == "weekly"
	for day := round.Str("start"); day <= last; day = AddDays(day, 1) {
		a := byDay[day]
		var state string
		switch {
		case a != nil:
			state = a.Str("outcome")
		case !weekly && !asks(plan, day):
			state = "off"
		case day > today:
			state = "future"
		case weekly:
			if day == today {
				state = "open"
			} else {
				state = "none"
			}
		default:
			if day == today {
				state = "open"
			} else {
				state = "unlogged"
			}
		}
		rows = append(rows, row{day, state, a})
	}
	return rows
}

var rowCodes = map[string]string{"done": "d", "missed": "x", "unlogged": "u", "open": "o", "future": "_", "off": ".", "none": "."}

// unloggedRule is how a round counts a day asked for that ended with nothing
// logged: the rule in force when it started.
func unloggedRule(round *Obj) string {
	if t := round.Obj("tuning"); t != nil {
		if v, ok := t.Get("count.unlogged").(string); ok {
			return v
		}
	}
	return "missed"
}

// floorOf is the fewest days a round must count to graduate: the bar's floor,
// but never more than the days the round asks for.
func floorOf(bar *Obj, total int) int {
	n := 0
	if v, ok := bar.Get("minAttempts").(float64); ok {
		n = int(v)
	}
	return min(n, total)
}

type counts struct {
	asked, done, missed, missedLogged, unlogged, total int
	rate                                               any
	canMeet                                            bool
}

func tally(round *Obj, rows []row, today string) counts {
	plan := round.Obj("plan")
	minRate := plan.Obj("bar").Num("minRate")
	skip := unloggedRule(round) == "skipped"
	yesterday := AddDays(today, -1)
	done, missed, unlogged, total, possible := 0, 0, 0, 0, 0
	if plan.Obj("schedule").Str("kind") == "weekly" {
		n := plan.Obj("schedule").Int("target")
		for i := 0; i < len(rows); i += 7 {
			week := rows[i:min(i+7, len(rows))]
			countOf := func(f func(row) bool) int {
				c := 0
				for _, r := range week {
					if f(r) {
						c++
					}
				}
				return c
			}
			d := min(n, countOf(func(r row) bool { return r.state == "done" }))
			x := countOf(func(r row) bool { return r.state == "missed" })
			last := week[len(week)-1].day
			total += n
			if last < today {
				// A week that is over asked for n days, however many were logged.
				done += d
				missed += min(x, n-d)
				unlogged += max(0, n-d-x)
				possible += d
				if last == yesterday {
					possible += min(n-d, countOf(func(r row) bool { return r.day == yesterday && r.state == "none" }))
				}
			} else {
				done += d
				missed += min(x, n-d)
				free := countOf(func(r row) bool {
					return (r.day >= today && r.attempt == nil) || (r.day == yesterday && r.attempt == nil)
				})
				possible += d + min(n-d, free)
			}
		}
	} else {
		for _, r := range rows {
			if r.state == "off" {
				continue
			}
			total++
			switch r.state {
			case "done":
				done++
			case "missed":
				missed++
			case "unlogged":
				unlogged++
			}
			// What could still be done: today, the days to come, and yesterday.
			if r.state == "done" || r.state == "open" || r.state == "future" || (r.state == "unlogged" && r.day == yesterday) {
				possible++
			}
		}
	}
	asked := done + missed
	if !skip {
		asked += unlogged
	}
	open := possible - done
	var best float64
	most := total
	if skip {
		if v, ok := ratio(float64(done+open), float64(done+missed+open)).(float64); ok {
			best = v
		}
		most = done + missed + open
	} else if total > 0 {
		best = float64(possible) / float64(total)
	}
	floor := floorOf(plan.Obj("bar"), total)
	c := counts{asked: asked, done: done, missedLogged: missed, unlogged: unlogged, total: total}
	c.missed = missed
	if !skip {
		c.missed += unlogged
	}
	c.rate = ratio(float64(done), float64(asked))
	c.canMeet = total > 0 && best >= minRate-1e-9 && most >= floor
	return c
}

// ---------- what helped ----------

type side struct {
	done, of int
	rate     any
}

func sideOf(rows []row) side {
	d := 0
	for _, r := range rows {
		if r.state == "done" {
			d++
		}
	}
	return side{d, len(rows), ratio(float64(d), float64(len(rows)))}
}

func (s side) obj() *Obj {
	return NewObj("done", float64(s.done), "of", float64(s.of), "rate", s.rate)
}

func rateOf(v any) float64 { f, _ := v.(float64); return f }

var weekdayPlural = map[string]string{"sun": "Sundays", "mon": "Mondays", "tue": "Tuesdays", "wed": "Wednesdays", "thu": "Thursdays", "fri": "Fridays", "sat": "Saturdays"}

func sentence(kind, name string, w, wo side) string {
	a := fmt.Sprintf("%d of %d", w.done, w.of)
	b := fmt.Sprintf("%d of %d", wo.done, wo.of)
	switch kind {
	case "condition":
		return fmt.Sprintf("When “%s”: %s. Otherwise: %s.", name, a, b)
	case "tag":
		return fmt.Sprintf("Tagged %s: %s. Otherwise: %s.", name, a, b)
	case "place":
		return fmt.Sprintf("At %s: %s. Elsewhere: %s.", name, a, b)
	}
	return fmt.Sprintf("On %s: %s. Other days: %s.", weekdayPlural[name], a, b)
}

type finding struct {
	kind, name string
	with, wo   side
	diff       float64
	text       string
}

func (f finding) obj() *Obj {
	return NewObj("kind", f.kind, "name", f.name, "with", f.with.obj(), "without", f.wo.obj(), "diff", f.diff, "text", f.text)
}

// localeCompare orders text as String.prototype.localeCompare does for the
// names this sees: letters before case, then lower case first.
func localeCompare(a, b string) int {
	la, lb := jsLower(a), jsLower(b)
	if la != lb {
		if la < lb {
			return -1
		}
		return 1
	}
	switch {
	case a == b:
		return 0
	case a > b: // lower case sorts first, and is the higher byte
		return -1
	}
	return 1
}

// conditionalRates is the rate when something was so and when it wasn't, for
// each condition, tag, place and weekday: only where each side has enough
// days, biggest difference first.
func conditionalRates(round *Obj, rows []row) []finding {
	var logged []row
	for _, r := range rows {
		if r.attempt != nil {
			logged = append(logged, r)
		}
	}
	counted := []string{"done", "missed", "unlogged"}
	if unloggedRule(round) == "skipped" {
		counted = []string{"done", "missed"}
	}
	var decided []row
	for _, r := range rows {
		if containsStr(counted, r.state) {
			decided = append(decided, r)
		}
	}
	var found []finding
	consider := func(kind, name string, pool []row, has func(row) bool, known func(row) bool) {
		var w, wo []row
		for _, r := range pool {
			if known != nil && !known(r) {
				continue
			}
			if has(r) {
				w = append(w, r)
			} else {
				wo = append(wo, r)
			}
		}
		if len(w) < ruleFloor || len(wo) < ruleFloor {
			return
		}
		ws, wos := sideOf(w), sideOf(wo)
		found = append(found, finding{kind, name, ws, wos, jsRound((rateOf(ws.rate)-rateOf(wos.rate))*1e4) / 1e4, sentence(kind, name, ws, wos)})
	}
	conds := &wordSet{has: map[string]bool{}}
	for _, c := range strs(round.Obj("plan").Get("conditions")) {
		conds.add(c)
	}
	for _, r := range logged {
		for _, k := range r.attempt.Obj("conditions").Keys() {
			conds.add(k)
		}
	}
	for _, name := range conds.list {
		name := name
		consider("condition", name, logged,
			func(r row) bool { return r.attempt.Obj("conditions").Get(name) == true },
			func(r row) bool { _, ok := r.attempt.Obj("conditions").Get(name).(bool); return ok })
	}
	tags := &wordSet{has: map[string]bool{}}
	for _, r := range logged {
		for _, t := range strs(r.attempt.Get("tags")) {
			tags.add(t)
		}
	}
	for _, tag := range tags.list {
		tag := tag
		consider("tag", tag, logged, func(r row) bool { return containsStr(strs(r.attempt.Get("tags")), tag) }, nil)
	}
	var attempts []*Obj
	for _, r := range logged {
		attempts = append(attempts, r.attempt)
	}
	for _, place := range placeNames(attempts) {
		place := place
		consider("place", place, logged, func(r row) bool { return samePlace(r.attempt.Str("place"), place) }, nil)
	}
	pool := decided
	if round.Obj("plan").Obj("schedule").Str("kind") == "weekly" {
		pool = logged
	}
	days := &wordSet{has: map[string]bool{}}
	for _, r := range pool {
		days.add(weekdayOf(r.day))
	}
	for _, d := range days.list {
		d := d
		consider("weekday", d, pool, func(r row) bool { return weekdayOf(r.day) == d }, nil)
	}
	order := []string{"condition", "tag", "place", "weekday"}
	indexOfKind := func(k string) int {
		for i, x := range order {
			if x == k {
				return i
			}
		}
		return -1
	}
	// With two places (or two weekdays) each is the other's "otherwise": say it once.
	mirror := func(x, y finding) bool {
		return x.kind == y.kind && x.with.done == y.wo.done && x.with.of == y.wo.of && x.wo.done == y.with.done && x.wo.of == y.with.of
	}
	fuller := append([]finding(nil), found...)
	sort.SliceStable(fuller, func(i, j int) bool {
		if fuller[i].with.of != fuller[j].with.of {
			return fuller[i].with.of > fuller[j].with.of
		}
		return fuller[i].diff > fuller[j].diff
	})
	var kept []finding
	for i, x := range fuller {
		dup := false
		for _, y := range fuller[:i] {
			if mirror(x, y) {
				dup = true
				break
			}
		}
		if !dup {
			kept = append(kept, x)
		}
	}
	sort.SliceStable(kept, func(i, j int) bool {
		a, b := kept[i], kept[j]
		if math.Abs(a.diff) != math.Abs(b.diff) {
			return math.Abs(a.diff) > math.Abs(b.diff)
		}
		if indexOfKind(a.kind) != indexOfKind(b.kind) {
			return indexOfKind(a.kind) < indexOfKind(b.kind)
		}
		return localeCompare(a.name, b.name) < 0
	})
	return kept
}

// ---------- where and when it worked ----------

func samePlace(a, b string) bool {
	return a != "" && b != "" && jsLower(a) == jsLower(b)
}

// placeNames is place names as first written, one per place whatever the capitals.
func placeNames(attempts []*Obj) []string {
	seen := map[string]bool{}
	var out []string
	for _, a := range attempts {
		p := a.Str("place")
		if p != "" && !seen[jsLower(p)] {
			seen[jsLower(p)] = true
			out = append(out, p)
		}
	}
	return out
}

type placeCount struct {
	name  string
	count int
	share any
}

type places struct {
	total, placed int
	list          []placeCount
}

func placeConsistency(successes []*Obj) places {
	var list []placeCount
	for _, name := range placeNames(successes) {
		n := 0
		for _, a := range successes {
			if samePlace(a.Str("place"), name) {
				n++
			}
		}
		list = append(list, placeCount{name, n, ratio(float64(n), float64(len(successes)))})
	}
	sort.SliceStable(list, func(i, j int) bool {
		if list[i].count != list[j].count {
			return list[i].count > list[j].count
		}
		return localeCompare(list[i].name, list[j].name) < 0
	})
	placed := 0
	for _, a := range successes {
		if a.Str("place") != "" {
			placed++
		}
	}
	return places{len(successes), placed, list}
}

func (p places) top() *placeCount {
	if len(p.list) == 0 {
		return nil
	}
	return &p.list[0]
}

func (p places) obj() *Obj {
	list := []any{}
	for _, x := range p.list {
		list = append(list, NewObj("name", x.name, "count", float64(x.count), "share", x.share))
	}
	var top any
	if len(list) > 0 {
		top = list[0]
	}
	return NewObj("total", float64(p.total), "placed", float64(p.placed), "places", list, "top", top)
}

func clockDistance(a, b float64) float64 {
	d := math.Mod(math.Abs(a-b), dayMinutes)
	return math.Min(d, dayMinutes-d)
}

// hypot is Math.hypot as V8 works it out, so both reach the same last bit.
func hypot(x, y float64) float64 {
	ax, ay := math.Abs(x), math.Abs(y)
	m := math.Max(ax, ay)
	if m == 0 {
		return 0
	}
	sum, comp := 0.0, 0.0
	for _, v := range []float64{ax, ay} {
		n := v / m
		summand := n*n - comp
		prelim := sum + summand
		comp = (prelim - sum) - summand
		sum = prelim
	}
	return math.Sqrt(sum) * m
}

// circularMean is the mean of times on the clock face, and how tightly they gather.
func circularMean(points []float64) (mean, r float64) {
	x, y := 0.0, 0.0
	for _, p := range points {
		a := (2 * math.Pi * p) / dayMinutes
		x += math.Cos(a)
		y += math.Sin(a)
	}
	r = hypot(x, y) / float64(len(points))
	mean = float64(wrapMinutes(int(jsRound(snapMinute((math.Atan2(y, x) * dayMinutes) / (2 * math.Pi))))))
	return mean, r
}

// snapMinute: to a millionth of a minute, before rounding to a minute. Sin, cos
// and atan2 differ in their last bits between JavaScript, Go and Swift, which at
// half a minute would round two ways (src/trials.js, snap).
func snapMinute(m float64) float64 { return jsRound(m*1e6) / 1e6 }

// spread is the circular standard deviation of times of day, in minutes.
func spread(points []float64) any {
	if len(points) < 2 {
		if len(points) == 1 {
			return 0.0
		}
		return nil
	}
	_, r := circularMean(points)
	if r <= 1e-9 {
		return nil
	}
	return jsRound(snapMinute((math.Sqrt(-2*math.Log(math.Min(1, r))) * dayMinutes) / (2 * math.Pi)))
}

type window struct {
	centre, from, until float64
	members             []float64
}

// clusterTimes groups times of day into at most max windows of ±width minutes.
func clusterTimes(points []float64, width float64, most int) []window {
	left := append([]float64(nil), points...)
	var windows []window
	for len(left) > 0 && len(windows) < most {
		var best *window
		bestCost := 0.0
		for _, c := range left {
			var members []float64
			cost := 0.0
			for _, p := range left {
				if clockDistance(p, c) <= width {
					members = append(members, p)
				}
			}
			for _, p := range members {
				cost += clockDistance(p, c)
			}
			if best == nil || len(members) > len(best.members) || (len(members) == len(best.members) && cost < bestCost) {
				best = &window{centre: c, members: members}
				bestCost = cost
			}
		}
		mean, _ := circularMean(best.members)
		var again []float64
		for _, p := range left {
			if clockDistance(p, mean) <= width {
				again = append(again, p)
			}
		}
		if len(again) >= len(best.members) {
			best = &window{centre: mean, members: again}
		}
		best.from = float64(wrapMinutes(int(best.centre - width)))
		best.until = float64(wrapMinutes(int(best.centre + width)))
		windows = append(windows, *best)
		left = without(left, best.members)
	}
	return windows
}

// without is points less taken, counting repeats.
func without(points, taken []float64) []float64 {
	count := map[float64]int{}
	for _, p := range taken {
		count[p]++
	}
	var out []float64
	for _, p := range points {
		if count[p] == 0 {
			out = append(out, p)
			continue
		}
		count[p]--
	}
	return out
}

// minuteOf is when an attempt happened, as minutes from the start of its day;
// -1 when it was logged on another day than the one it counts for.
func minuteOf(a *Obj) int {
	zone := a.Str("zone")
	ms, ok := parseTime(a.Get("at"))
	if zone == "" || !ok || HabitDay(ms, zone, ruleDayStart) != a.Str("day") {
		return -1
	}
	_, clock := localParts(ms, zone)
	return wrapMinutes(minutesOfTime(clock) - minutesOfTime(ruleDayStart))
}

func atClock(m int) string { return clockOf(wrapMinutes(m + minutesOfTime(ruleDayStart))) }

type timeWindow struct {
	centre, from, until, first, last string
	count                            int
	share                            any
}

type times struct {
	total, untimed int
	windows        []timeWindow
	spread         any
	anchor         timeAnchor
}

type timeAnchor struct {
	met            bool
	windows, count int
	share          any
}

func timeConsistency(successes []*Obj, bar *Obj) times {
	var points []float64
	for _, a := range successes {
		if m := minuteOf(a); m >= 0 {
			points = append(points, float64(m))
		}
	}
	width := bar.Num("windowMinutes")
	var tw []timeWindow
	for _, w := range clusterTimes(points, width, bar.Int("maxWindows")) {
		// A centre on a five-minute mark, so a reminder made from it reads 08:35.
		centre := int(jsRound(w.centre/5) * 5)
		lo, hi := math.Inf(1), math.Inf(-1)
		for _, p := range w.members {
			d := float64(wrapMinutes(int(p - w.centre)))
			if d > dayMinutes/2 {
				d -= dayMinutes
			}
			lo = math.Min(lo, d)
			hi = math.Max(hi, d)
		}
		tw = append(tw, timeWindow{
			centre: atClock(centre), from: atClock(centre - int(width)), until: atClock(centre + int(width)),
			first: atClock(int(w.centre + lo)), last: atClock(int(w.centre + hi)),
			count: len(w.members), share: ratio(float64(len(w.members)), float64(len(points))),
		})
	}
	return times{len(points), len(successes) - len(points), tw, spread(points), anchorOf(tw, len(points), bar)}
}

// anchorOf is the fewest windows that hold anchorShare of the timed successes,
// or how close the most of them come.
func anchorOf(windows []timeWindow, total int, bar *Obj) timeAnchor {
	count := 0
	for k := 1; k <= len(windows); k++ {
		count += windows[k-1].count
		if total > 0 && float64(count)/float64(total) >= bar.Num("anchorShare") {
			return timeAnchor{true, k, count, ratio(float64(count), float64(total))}
		}
	}
	return timeAnchor{false, len(windows), count, ratio(float64(count), float64(total))}
}

func (t times) obj() *Obj {
	list := []any{}
	for _, w := range t.windows {
		list = append(list, NewObj("centre", w.centre, "from", w.from, "until", w.until, "first", w.first, "last", w.last, "count", float64(w.count), "share", w.share))
	}
	return NewObj("total", float64(t.total), "untimed", float64(t.untimed), "windows", list, "spread", t.spread,
		"anchor", NewObj("met", t.anchor.met, "windows", float64(t.anchor.windows), "count", float64(t.anchor.count), "share", t.anchor.share))
}

type cue struct {
	name      any
	count, of int
	share     any
}

func cueConsistency(successes []*Obj, name any) cue {
	n, ok := name.(string)
	if !ok || n == "" {
		return cue{nil, 0, len(successes), nil}
	}
	c := 0
	for _, a := range successes {
		if a.Obj("conditions").Get(n) == true {
			c++
		}
	}
	return cue{n, c, len(successes), ratio(float64(c), float64(len(successes)))}
}

// ---------- the graduation check ----------

func listed(items []string) string {
	if len(items) < 3 {
		return strings.Join(items, " and ")
	}
	return strings.Join(items[:len(items)-1], ", ") + " and " + items[len(items)-1]
}

// analysis is one round worked out (analyzeRound).
type analysis struct {
	n                      any
	start, end             string
	plan                   *Obj
	outcome, closedOn, why any
	day, left              int
	complete               bool
	counts
	calendar   string
	days       []any
	findings   []finding
	places     places
	times      times
	cue        cue
	check      *Obj
	met        bool
	suggested  *Obj
	suggestion any
}

// graduationCheck is each thing the bar asks for, met or not, with its numbers.
func graduationCheck(a *analysis) *Obj {
	bar := a.plan.Obj("bar")
	minRate := bar.Num("minRate")
	share := bar.Num("anchorShare")
	var list []*Obj
	length := a.plan.Int("length")
	text := fmt.Sprintf("The round is complete: day %d of %d.", a.day, length)
	if a.complete {
		text = fmt.Sprintf("The round is complete (%d days).", length)
	}
	list = append(list, NewObj("id", "complete", "met", a.complete, "day", float64(a.day), "length", a.plan.Get("length"), "text", text))
	rate, hasRate := a.rate.(float64)
	if hasRate {
		text = fmt.Sprintf("A rate of %s: %d of %d, %s.", pct(minRate), a.done, a.asked, pct(rate))
	} else {
		text = fmt.Sprintf("A rate of %s: nothing counted yet.", pct(minRate))
	}
	list = append(list, NewObj("id", "rate", "met", hasRate && rate >= minRate, "rate", a.rate, "minRate", bar.Get("minRate"), "done", float64(a.done), "asked", float64(a.asked), "text", text))
	if floor := floorOf(bar, a.total); floor > 0 {
		more := ""
		if a.asked < floor {
			more = " so far"
		}
		list = append(list, NewObj("id", "attempts", "met", a.asked >= floor, "asked", float64(a.asked), "need", float64(floor),
			"text", fmt.Sprintf("At least %d days counted: %d%s.", floor, a.asked, more)))
	}
	place := func() *Obj {
		top := a.places.top()
		met := top != nil && rateOf(top.share) >= share
		var name, sh any
		count := 0
		text := fmt.Sprintf("One place for %s of successes: no place logged yet.", pct(share))
		if top != nil {
			name, count, sh = top.name, top.count, top.share
			text = fmt.Sprintf("One place for %s of successes: %d of %d at %s.", pct(share), top.count, a.places.total, top.name)
		}
		return NewObj("id", "place", "met", met, "place", name, "count", float64(count), "of", float64(a.places.total), "share", sh, "need", bar.Get("anchorShare"), "text", text)
	}
	timeReq := func() *Obj {
		t := a.times.anchor
		var used []string
		for _, w := range a.times.windows[:min(t.windows, len(a.times.windows))] {
			used = append(used, w.centre)
		}
		within := fmt.Sprintf("within ±%s minutes of at most %s times", jsString(bar.Get("windowMinutes")), jsString(bar.Get("maxWindows")))
		if bar.Int("maxWindows") == 1 {
			within = fmt.Sprintf("within ±%s minutes of one time", jsString(bar.Get("windowMinutes")))
		}
		var text string
		if a.times.total > 0 {
			around := ""
			if len(used) > 0 {
				around = " around " + listed(used)
			}
			text = fmt.Sprintf("%s for %s of successes: %d of %d%s.", capital(within), pct(share), t.count, a.times.total, around)
		} else {
			text = fmt.Sprintf("%s for %s of successes: no times yet.", capital(within), pct(share))
		}
		return NewObj("id", "time", "met", t.met, "windows", float64(t.windows), "times", strList(used), "count", float64(t.count), "of", float64(a.times.total), "share", t.share, "need", bar.Get("anchorShare"), "text", text)
	}
	cueReq := func() *Obj {
		c := a.cue
		name, named := c.name.(string)
		met := named && c.of > 0 && rateOf(c.share) >= share
		var text string
		switch {
		case !named:
			text = fmt.Sprintf("A cue for %s of successes: the plan names no cue.", pct(share))
		case c.of > 0:
			text = fmt.Sprintf("After “%s” for %s of successes: %d of %d.", name, pct(share), c.count, c.of)
		default:
			text = fmt.Sprintf("After “%s” for %s of successes: no successes yet.", name, pct(share))
		}
		return NewObj("id", "cue", "met", met, "cue", c.name, "count", float64(c.count), "of", float64(c.of), "share", c.share, "need", bar.Get("anchorShare"), "text", text)
	}
	anchor := bar.Str("anchor")
	if anchor == "place" || anchor == "both" {
		list = append(list, place())
	}
	if anchor == "time" || anchor == "both" {
		list = append(list, timeReq())
	}
	if anchor == "cue" {
		list = append(list, cueReq())
	}
	if anchor == "either" {
		_, hasCue := a.cue.name.(string)
		kinds := []*Obj{place(), timeReq()}
		if hasCue {
			kinds = append(kinds, cueReq())
		}
		var hit *Obj
		for _, k := range kinds {
			if k.Bool("met") {
				hit = k
				break
			}
		}
		what := "A place or a time"
		if hasCue {
			what = "A place, a time or a cue"
		}
		var texts []string
		for _, k := range kinds {
			texts = append(texts, k.Str("text"))
		}
		text := strings.Join(texts, " ")
		if hit != nil {
			text = hit.Str("text")
		}
		req := NewObj("id", "anchor", "met", hit != nil, "place", kinds[0], "time", kinds[1])
		if hasCue {
			req.Set("cue", kinds[2])
		}
		req.Set("text", what+": "+text)
		list = append(list, req)
	}
	met, metNow := true, true
	reqs := []any{}
	for _, r := range list {
		reqs = append(reqs, r)
		if !r.Bool("met") {
			met = false
			if r.Str("id") != "complete" {
				metNow = false
			}
		}
	}
	return NewObj("met", met, "metNow", metNow, "requirements", reqs)
}

// ---------- suggestions ----------

var dayParts = []struct {
	from int
	name string
}{{5 * 60, "Morning"}, {12 * 60, "Afternoon"}, {17 * 60, "Evening"}, {21 * 60, "Night"}}

func partOfDay(clock string) string {
	m := minutesOfTime(clock)
	name := "Night"
	for _, p := range dayParts {
		if m >= p.from {
			name = p.name
		}
	}
	return name
}

// suggestHabit is the habit a round would graduate into: slots from the time
// windows that hold its successes; or, with no such times, the plan's number of
// days a week. The place and the bar go in the note.
func suggestHabit(title string, a *analysis) *Obj {
	plan := a.plan
	bar := plan.Obj("bar")
	share := bar.Num("anchorShare")
	var notes []string
	var schedule *Obj
	if a.times.anchor.met {
		names := map[string]int{}
		used := append([]timeWindow(nil), a.times.windows[:min(a.times.anchor.windows, len(a.times.windows))]...)
		sort.SliceStable(used, func(i, j int) bool { return minutesOfTime(used[i].from) < minutesOfTime(used[j].from) })
		slots := []any{}
		for _, w := range used {
			part := partOfDay(w.centre)
			names[part]++
			name := part
			if n := names[part]; n > 1 {
				name = fmt.Sprintf("%s %d", part, n)
			}
			slots = append(slots, NewObj("name", name, "remind", w.from, "from", w.from, "until", w.until))
		}
		s := plan.Obj("schedule")
		switch s.Str("kind") {
		case "days":
			schedule = NewObj("kind", "days", "days", Clone(s.Get("days")), "slots", slots)
		case "weekly":
			schedule = NewObj("kind", "weekly", "target", s.Get("target"), "remind", nil)
		default:
			schedule = NewObj("kind", "daily", "slots", slots)
		}
	} else {
		schedule = NewObj("kind", "weekly", "target", float64(perWeek(plan.Obj("schedule"))), "remind", nil)
	}
	if top := a.places.top(); top != nil && rateOf(top.share) >= share {
		notes = append(notes, fmt.Sprintf("At %s.", top.name))
	}
	if name, ok := a.cue.name.(string); ok && a.cue.of > 0 && rateOf(a.cue.share) >= share {
		notes = append(notes, fmt.Sprintf("After “%s”.", name))
	}
	if m := plan.Str("minimum"); m != "" {
		notes = append(notes, fmt.Sprintf("At least: %s.", m))
	}
	if r, ok := a.rate.(float64); ok {
		notes = append(notes, fmt.Sprintf("Round %s: %d of %d, %s; the bar was %s.", jsString(a.n), a.done, a.asked, pct(r), pct(bar.Num("minRate"))))
	}
	return NewObj("name", title, "schedule", schedule, "note", strings.Join(notes, " "))
}

func downsize(s *Obj) *Obj {
	switch s.Str("kind") {
	case "daily":
		return NewObj("kind", "weekly", "target", 4.0)
	case "days":
		if n := len(s.Arr("days")); n > 1 {
			return NewObj("kind", "weekly", "target", float64(n-1))
		}
		return nil
	}
	if t := s.Int("target"); t > 1 {
		return NewObj("kind", "weekly", "target", float64(t-1))
	}
	return nil
}

func lengthFor(schedule *Obj, length int) int {
	if schedule.Str("kind") == "weekly" {
		return max(7, int(math.Ceil(float64(length)/7))*7)
	}
	return length
}

// withField is a copy of a plan with one field changed, as { ...plan, k: v }.
func withField(plan *Obj, kv ...any) *Obj {
	out := NewObj()
	for _, k := range plan.Keys() {
		out.Set(k, plan.Get(k))
	}
	for i := 0; i+1 < len(kv); i += 2 {
		out.Set(kv[i].(string), kv[i+1])
	}
	return out
}

// suggestRevision is what to try next after a round that missed its bar: the
// condition, tag or place where it went best, else the time that worked, else
// smaller. A suggestion; never applied by itself.
func suggestRevision(a *analysis) *Obj {
	plan := a.plan
	minRate := plan.Obj("bar").Num("minRate")
	var helped []finding
	for _, c := range a.findings {
		if c.diff > 0 && c.kind != "weekday" && rateOf(c.with.rate) >= minRate {
			helped = append(helped, c)
		}
	}
	sort.SliceStable(helped, func(i, j int) bool {
		if rateOf(helped[i].with.rate) != rateOf(helped[j].with.rate) {
			return rateOf(helped[i].with.rate) > rateOf(helped[j].with.rate)
		}
		return helped[i].diff > helped[j].diff
	})
	if len(helped) > 0 {
		h := helped[0]
		if h.kind == "place" {
			return NewObj("kind", "place", "text", fmt.Sprintf("It went best at %s: %d of %d. Try it there.", h.name, h.with.done, h.with.of),
				"plan", withField(plan, "place", h.name), "basis", h.obj())
		}
		what := fmt.Sprintf("“%s”", h.name)
		if h.kind == "tag" {
			what = "tagged " + h.name
		}
		conds := &wordSet{has: map[string]bool{}}
		for _, c := range strs(plan.Get("conditions")) {
			conds.add(c)
		}
		if h.kind == "condition" {
			conds.add(h.name)
		}
		return NewObj("kind", h.kind, "text", fmt.Sprintf("It went best when %s: %d of %d. Plan for that.", what, h.with.done, h.with.of),
			"plan", withField(plan, "conditions", strList(conds.list)), "basis", h.obj())
	}
	if len(a.times.windows) > 0 {
		top := a.times.windows[0]
		if top.count >= ruleFloor && rateOf(top.share) >= 0.5 {
			basis := NewObj("centre", top.centre, "from", top.from, "until", top.until, "first", top.first, "last", top.last, "count", float64(top.count), "share", top.share)
			return NewObj("kind", "time", "text", fmt.Sprintf("%d of %d successes were around %s. Try it at %s.", top.count, a.times.total, top.centre, top.from),
				"plan", withField(plan, "time", top.from), "basis", basis)
		}
	}
	var next *Obj
	if smaller := downsize(plan.Obj("schedule")); smaller != nil {
		next = withField(plan, "schedule", smaller, "length", float64(lengthFor(smaller, plan.Int("length"))))
	} else {
		next = withField(plan, "length", float64(lengthFor(plan.Obj("schedule"), max(7, plan.Int("length")/2))))
	}
	return NewObj("kind", "smaller", "text", "Nothing stands out. Make it smaller: less each time, or fewer days.", "plan", next, "basis", nil)
}

// ---------- a round, worked out ----------

// analyzeRound is everything about one round as of now: its days, counts and
// rate, whether its bar is met or can still be, what helped, where and when it
// worked, the checklist and, where it applies, a suggestion. A round closed
// early has `stopped`, the last day it ran, and is read as of the day after.
func analyzeRound(round *Obj, events []*Obj, now, title string) *analysis {
	end := round.Str("end")
	last := end
	stopped, isStopped := round.Get("stopped").(string)
	if isStopped && stopped != "" && stopped < end {
		last = stopped
	}
	today := now
	if isStopped && stopped != "" && AddDays(stopped, 1) < now {
		today = AddDays(stopped, 1)
	}
	byDay := indexAttempts(events)
	plan := round.Obj("plan")
	rows := dayRows(round, byDay, today, last)
	c := tally(round, rows, today)
	complete := today > end
	length := plan.Int("length")
	day := length
	if !complete {
		day = min(length, max(0, daysFromTo(round.Str("start"), today)+1))
	}
	var successes []*Obj
	codes := ""
	days := []any{}
	for _, r := range rows {
		if r.state == "done" {
			successes = append(successes, r.attempt)
		}
		codes += rowCodes[r.state]
		d := NewObj("day", r.day, "state", r.state)
		if r.attempt != nil {
			d.Set("attempt", r.attempt.Get("id"))
		}
		days = append(days, d)
	}
	a := &analysis{
		n: round.Get("n"), start: round.Str("start"), end: end, plan: plan,
		closedOn: round.Get("closedOn"), why: round.Get("why"),
		day: day, complete: complete, counts: c, calendar: codes, days: days,
		findings: conditionalRates(round, rows),
		places:   placeConsistency(successes),
		times:    timeConsistency(successes, plan.Obj("bar")),
		cue:      cueConsistency(successes, plan.Get("cue")),
	}
	a.outcome = round.Get("outcome")
	if a.outcome == nil && complete {
		a.outcome = "ended"
	}
	if !complete {
		a.left = max(0, daysFromTo(today, end)+1)
	}
	a.check = graduationCheck(a)
	a.met = a.check.Bool("metNow")
	a.suggested = suggestHabit(title, a)
	// Only a round that has ended, or can no longer make it, needs a revision suggested.
	if (complete && !a.check.Bool("met")) || (!complete && !c.canMeet) {
		a.suggestion = suggestRevision(a)
	}
	return a
}

// roundLine is how a round's status reads: "Round 2 · day 6 of 14 · 83%".
func roundLine(a *analysis) string {
	parts := []string{"Round " + jsString(a.n)}
	if a.complete {
		parts = append(parts, "ended "+a.end)
	} else {
		parts = append(parts, fmt.Sprintf("day %d of %d", a.day, a.plan.Int("length")))
	}
	if r, ok := a.rate.(float64); ok {
		parts = append(parts, pct(r))
	}
	return strings.Join(parts, " · ")
}

// planLine is how a plan reads: "every day for 14 days", "4 times a week for 3 weeks".
func planLine(plan *Obj) string {
	s := plan.Obj("schedule")
	var how string
	switch s.Str("kind") {
	case "daily":
		how = "every day"
	case "days":
		var names []string
		for _, d := range strs(s.Get("days")) {
			names = append(names, capital(d))
		}
		how = "on " + listed(names)
	default:
		switch t := s.Int("target"); t {
		case 1:
			how = "once a week"
		case 2:
			how = "twice a week"
		default:
			how = fmt.Sprintf("%d times a week", t)
		}
	}
	length := plan.Num("length")
	long := pluralWord(int(length), "day", "")
	if s.Str("kind") == "weekly" {
		long = fmt.Sprintf("%s %s", formatNumber(length/7), map[bool]string{true: "week", false: "weeks"}[length/7 == 1])
	}
	return how + " for " + long
}

// obj is the analysis as the API shows it (a round in full).
func (a *analysis) obj() *Obj {
	findings := []any{}
	for _, f := range a.findings {
		findings = append(findings, f.obj())
	}
	o := NewObj(
		"n", a.n, "start", a.start, "end", a.end, "plan", a.plan, "outcome", a.outcome, "closedOn", a.closedOn, "why", a.why,
		"day", float64(a.day), "left", float64(a.left), "complete", a.complete,
		"asked", float64(a.asked), "done", float64(a.done), "missed", float64(a.missed), "missedLogged", float64(a.missedLogged),
		"unlogged", float64(a.unlogged), "total", float64(a.total), "rate", a.rate, "canMeet", a.canMeet,
		"calendar", a.calendar, "days", a.days, "conditions", findings,
		"places", a.places.obj(), "times", a.times.obj(),
		"cue", NewObj("name", a.cue.name, "count", float64(a.cue.count), "of", float64(a.cue.of), "share", a.cue.share),
		"check", a.check, "met", a.met, "suggestedHabit", a.suggested, "suggestion", a.suggestion,
	)
	return o
}

// summaryObj is the round summary a view shows (ROUND_SUMMARY, and its line).
func (a *analysis) summaryObj() *Obj {
	return NewObj("n", a.n, "start", a.start, "end", a.end, "day", float64(a.day), "left", float64(a.left), "complete", a.complete,
		"outcome", a.outcome, "asked", float64(a.asked), "done", float64(a.done), "missed", float64(a.missed),
		"unlogged", float64(a.unlogged), "total", float64(a.total), "rate", a.rate, "met", a.met, "canMeet", a.canMeet,
		"calendar", a.calendar, "line", roundLine(a))
}
