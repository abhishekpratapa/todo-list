# Aspirations: which settings matter

Aspirations started with a set of guesses: a wish becomes a pre-habit after 3 days within 60, a round is every day for 14 days, the bar is 80%, and so on. This page records which of those numbers really change what happens. It also says what follows for each one: a setting that feedback may propose changes to, a setting changed only by hand, or a fixed constant. The settings themselves are in `src/tuning.js`. The feedback loop that proposes changes is in `src/feedback.js`.

The sensitivity was measured, not guessed. `scripts/simulate-aspirations.js` lives a year with 200 simulated people. It runs them through the real rules (`bestMatch`, `saidDays` and `analyzeRound` from `src/trials.js`, the plan and round snapshot from `src/tuning.js`, `cleanPlan` from `src/aspirations.js`), then moves one setting at a time across its range. `test/simulate.test.js` runs some of the same people through the real store and checks that both end the same way.

To run it again: `node scripts/simulate-aspirations.js` (about 75 seconds), or `--people 60` for a quicker look. The full output of the run this page is based on is at the end.

## The simulated people

Each person has 8 topics they might take up, chosen from 14 (typing, running, walking the dog, reading, flossing and so on). 4 are real intentions and 4 are passing fancies. A topic comes up a few times a week (a fancy, less than once a week), each time in one of its wordings. Some wordings are near-misses of another topic: "type up my notes" beside "type faster", "walk to work" beside "walk the dog", "read the news" beside "read more books". Each person also says 10 one-off wishes once each.

Each attempt at a pre-habit succeeds with a chance that depends on:

- how able the person is at that topic (a real intention 45 to 85%, a fancy 20 to 60%);
- sleep: +12 points after a good night (65% of nights), −20 after a bad one;
- a planted place: 60% of people do better at home (+8 points there, −12 elsewhere);
- planted times: 70% of people have one time of day (30% of those have two) where it goes better (+8 points within 30 minutes of it, −10 otherwise). They attempt near it 75% of the time;
- how much is asked: +3 points for each day a week fewer than every day;
- a slow learning trend: +0.4 points per day practised, up to +20;
- load: −6 points for each other pre-habit running at the same time.

People forget to log 5 to 25% of their days. At the end of each round they graduate if the checklist is met. Otherwise they take the suggested revision, and after three rounds they give up until the topic comes up again. A passing fancy is dropped in its first week now and then.

A graduated habit is kept up at 30 and 60 days when its 30-day rate is at least 50%. That rate is the person's true rate times how automatic the habit has become, and automaticity grows with the days practised (habits take a median of 66 days to become automatic; Lally et al., 2010).

**What to trust and what not to.** Matching, counting, rates, anchors and the checklist are the real code. Who says what, how often, and how likely they are to succeed are assumptions. So are the size of the load from other trials and the survival model, and those two decide every number about life after graduation. Read the outcomes that depend on survival ("kept at 60 days", "real wishes kept") as the direction of an effect, not its size. Real 30- and 60-day survival is what the feedback loop collects (see "The outcome to optimize").

## The outcomes

| outcome | what it is |
| --- | --- |
| fancies promoted | share of passing fancies that became pre-habits: promotion too eager |
| wait | median days from first saying a topic to its pre-habit starting, queue included |
| pre-habits at once | how many run on an average day |
| graduated / person | habits made in the year |
| rounds to graduate | rounds tried before graduating, over every try at that topic |
| false graduations | graduations where the person's true rate was below the bar |
| missed graduations | topics tried whose true rate met the bar, but that didn't graduate |
| kept at 60 days | share of graduated habits still at 50% or more 60 days on |
| real wishes kept | share of the real intentions that became a habit still kept at 60 days: the outcome that matters most |
| times found | share of planted times that a time window (3 or more successes) found |

## How much each setting moves the outcomes

Each cell is how far the outcome moved across the sweep (largest minus smallest, in points for shares). The other settings stayed at their defaults.

| setting (values swept) | fancies promoted | wait (days) | graduated / person | false grads | missed grads | kept at 60 days | real wishes kept | times found |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `promote.days`: 1, 2, 3, 4, 5, 6 | 50 pts | 15 | 0.33 | 6 pts | 5 pts | 6 pts | 16 pts | 6 pts |
| `promote.window`: 15, 30, 60, 90, 180 | 30 pts | 9 | 0.24 | 4 pts | 4 pts | 1 pts | 8 pts | 4 pts |
| `queue.max`: 1, 2, 3, 5 | 18 pts | 103 | 2.28 | 5 pts | 10 pts | 8 pts | 34 pts | 17 pts |
| `queue.max` (with no load from other trials): 1, 2, 3, 5 | 18 pts | 103 | 2.48 | 10 pts | 14 pts | 5 pts | 39 pts | 3 pts |
| `round.length`: 7, 14, 21, 28, 42 | 37 pts | 101 | 4.57 | 48 pts | 40 pts | 42 pts | 43 pts | 69 pts |
| `round.perWeek`: 3, 4, 5, 7 | 2 pts | 8 | 2.94 | 21 pts | 14 pts | 28 pts | 19 pts | 38 pts |
| `bar.minRate`: 0.6, 0.7, 0.8, 0.9 | 2 pts | 12 | 4.21 | 23 pts | 11 pts | 29 pts | 47 pts | 12 pts |
| `bar.minAttempts`: 3, 5, 10, 15, 20 | 0 pts | 0 | 0 | 0 pts | 0 pts | 0 pts | 0 pts | 0 pts |
| `bar.minAttempts` (count.unlogged = skipped): 3, 5, 10, 14 | 3 pts | 7 | 3.10 | 19 pts | 26 pts | 13 pts | 42 pts | 3 pts |
| `count.unlogged` (bar.minRate = 0.85): missed, skipped | 2 pts | 1 | 0.90 | 5 pts | 6 pts | 3 pts | 16 pts | 0 pts |
| `round.length` (count.unlogged = skipped): 14, 21, 28 | 3 pts | 41 | 1.10 | 19 pts | 3 pts | 16 pts | 4 pts | 21 pts |
| `count.unlogged`: missed, skipped | 2 pts | 5 | 1.58 | 11 pts | 13 pts | 8 pts | 22 pts | 1 pts |
| `match.similarity`: 0.3, 0.4, 0.5, 0.6, 0.7, 0.8 | 4 pts | 8 | 1.04 | 8 pts | 8 pts | 6 pts | 15 pts | 1 pts |
| `bar.anchor`: none, place, time, either | 1 pts | 1 | 1.18 | 4 pts | 11 pts | 1 pts | 21 pts | 0 pts |
| `bar.anchorShare` (bar.anchor = time): 0.5, 0.7, 0.9 | 1 pts | 1 | 0.95 | 4 pts | 9 pts | 1 pts | 16 pts | 2 pts |
| `bar.windowMinutes` (bar.anchor = time): 15, 30, 60 | 1 pts | 0 | 0.16 | 4 pts | 6 pts | 3 pts | 5 pts | 12 pts |
| `bar.maxWindows` (bar.anchor = time): 1, 2, 3, 6 | 2 pts | 1 | 1.69 | 8 pts | 17 pts | 5 pts | 29 pts | 10 pts |
| `wish.fade`: 0, 60, 180 | 0 pts | 0 | 0 | 0 pts | 0 pts | 0 pts | 0 pts | 0 pts |

At the defaults, the year comes out as follows. Each person promotes 7.6 wishes (90% of their passing fancies among them) and graduates 3.0 habits. A topic waits a median of 54 days from first being said to its pre-habit starting. 23% of graduations are false and 19% of topics able to graduate don't. 88% of graduates are kept at 60 days, and 58% of real intentions end as a habit kept at 60 days. The trials find 72% of the planted times and 94% of the planted places.

## Each setting, and what follows

Each point of the owner's audit is marked **confirmed** or **overturned**, with the numbers behind it.

### Matter most

**The promotion threshold and its window, as one pair: confirmed, but the two are not equal partners.** Both decide one thing: how many passing fancies get tested. Going from 1 day to 6 cuts the fancies promoted from 100% to 50%. Fewer trials then run at once (1.93 down to 1.29), and real wishes kept rises from 50% to 66%, because the fancies stop taking up the two places in the queue. The cost is waiting: 43 to 58 days to a pre-habit. Moving the window from 15 days to 180 days moves the fancies promoted from 67% to 97%, about half the effect of the days. So the threshold (`promote.days`) is the setting feedback may change, from the promotion question, pre-habits dropped in their first week, and wishes made pre-habits by hand before reaching it. The window (`promote.window`) is changed by hand. The model leans towards 4 or 5 days, but that rests on how its fancies behave, so the default stays at 3 and the feedback loop decides.

**Round length and how often attempts are asked for: confirmed, and round length is the biggest lever of all.** From 7 days to 42:

- false graduations fall from 50% to 3%;
- missed graduations rise from 4% to 43%;
- graduates kept at 60 days rise from 58% to 100%;
- planted times found rise from 30% to 99%;
- the wait for a pre-habit grows from 29 days to 130, since a long round holds its place in the queue.

14 days sits in the middle: 23% false, 19% missed. 21 days halves the false graduations (12%) for 6 more points of missed ones. Asking 3 days a week instead of every day almost doubles the graduations (5.9 against 3.0), but 44% of them are false, only 60% are kept at 60 days, and only 33% of planted times are found, because there is less to learn from. Both are settings feedback may change: `round.length` from "Was 14 days the right length?", "Does this feel like a habit yet?", "Still doing it?" and graduated habits that collapse; `round.perWeek` from "How is the plan?" halfway through.

**The graduation rate: confirmed.** From 60% to 90%, graduations per person fall from 5.8 to 1.6, and graduates kept at 60 days rise from 62% to 90%. False graduations rise with the bar (12% to 35%), because they are counted against the bar: at 90%, few people's true rate is above it, and the ones who graduate were lucky. Feedback may change `bar.minRate`, from "Was the bar too high, or the plan wrong?" and rounds that miss narrowly.

**A minimum number of attempts before graduating: overturned as first built, confirmed in purpose.**

- A fixed floor of 10 made graduating impossible for any round asking for fewer than 10 days. The first sweep gave 0 graduations with 7-day rounds, with 3 or 4 times a week for 2 weeks, and with a floor of 15 or 20 on 14-day rounds. The floor is now capped at the days a round asks for (`floorOf` in `src/trials.js`).
- With empty days counted as missed (the default), a round that is complete counts every day, so the floor changes nothing at all: 0 points on every outcome.
- It matters only when empty days are left out of the rate. Then a floor of 3 rather than 14 means 41% false graduations rather than 21%, and 2% missed rather than 28%. 10 is a reasonable middle there (34% false, 6% missed).

So `bar.minAttempts` is changed by hand, and it belongs with the rule for empty days.

**Whether days with nothing logged count as missed or are left out: confirmed, among the largest.** Leaving them out takes graduations per person from 3.0 to 4.6 and missed graduations from 19% to 6%. It raises false graduations from 23% to 34% and lowers graduates kept at 60 days from 88% to 80%. Real wishes kept rise from 58% to 80%. With a bar of 85%, the gap shrinks to 16 points. `count.unlogged` is a setting feedback may change, from the "Yesterday: did it, didn't, or forgot to log?" question. That question also fixes the data: it turns a forgotten day into a logged one, so the more it is answered, the less the two rules differ. The default stays "missed", the cautious side, until the answers say forgetting is common.

### Added to the list

**At most how many pre-habits run at once: added (`queue.max`, default 2). The simulation does not support the reason for it.** From 1 to 5, the wait for a pre-habit falls from 121 days to 18, graduations per person rise from 1.9 to 4.2, and real wishes kept from 40% to 74%. Against that, planted times found fall from 77% to 59%, false graduations rise from 22% to 28%, and graduates kept at 60 days fall from 87% to 80%. Even with each other trial costing 6 points on every attempt, the cost of waiting outweighs the cost of trying several at once. That conclusion rests wholly on the assumed size of that cost, which nothing here measures. If several trials at once really do make them all fail, the cost is much larger than 6 points. The default stays at 2, as the owner asked, and it is changed by hand. Of all the settings, it is the one most worth a deliberate look after a few months of real use.

**A reminder for a pre-habit: added (`reminder.on`, on; `reminder.lead`, 0 minutes).** The model has no reminders, so nothing was measured. Changed by hand; the Mac and the phone use them from phase 3 on.

**How small the attempt is: added as part of the plan, not as a setting.** A plan has a `minimum`, "2 minutes of typing", which goes into the graduated habit's note. The model only captures how often attempts are asked for (3 points a day fewer), not how big each one is, so this was not measured. The plan form asks for it and suggests something small.

**Wish expiry: added (`wish.fade`, 60 days; 0 is never). It moves no outcome: 0 points on every one.** It decides only what the list of wishes shows. A faded wish is kept, still matches, and counts again when said. Changed by hand.

**A cue anchor: added, as the anchor kind `cue`.** A plan names its cue ("after coffee"), which is noted on each attempt as a condition. The bar can then require that a share of the successes came after it, or count it as one of the anchors under `either`. In the model, a cue behaves like sleeping well, so it was not swept separately.

### Second order

**Anchor share, window width and number of windows: confirmed second order, as long as no anchor is required.** They then move nothing, since nothing reads them. Requiring an anchor at all is not second order, though. Requiring a place takes real wishes kept from 58% to 37%; requiring a time takes them to 50%. Once a time anchor is required:

- allowing only 1 window keeps 28% of real wishes, against 57% with 6;
- an anchor share of 90% keeps 41%, against 56% at 50%;
- the window width trades finding against inventing: ±15 minutes finds 60% of planted times with 98% of its windows real, ±60 finds 72% with only 86% real, and ±30 finds 72% with 95% real.

All four (`bar.anchor`, `bar.anchorShare`, `bar.windowMinutes`, `bar.maxWindows`) are changed by hand. Requiring an anchor is a decision to take deliberately, not a tweak.

### Fixed constants

**Confirmed: these are constants, not settings.**

- **The 3-day floor for conditional rates** (`RULES.floor`). It decides which sentences are shown, and which conditions a revision can suggest. It is a statistical safeguard: a rate over 1 or 2 days says nothing.
- **The 200 m place radius** (`RULES.placeRadius`). Used by the phone to name a place. There is nothing to tune from the owner's side.
- **The 03:00 day start and logging until the end of the next day.** Shared with habits. Changing them here would make a pre-habit and a habit disagree about what day it is.

### Learned, not asked

**The wish-matching similarity: confirmed.** At 30%, 12% of wordings are counted towards the wrong wish. At 40% to 50% it is about 1%, and from 60% up it is 0%. Strict matching costs something too: at 60% and above, graduations per person fall from 3.0 to 2.6, as a topic said in different words is split and has to be said more often. Every value from 60% to 80% behaves the same, because above that the rule "one wording's words all in the other's" does the matching. `match.similarity` is learned only from corrections:

- "No, split them", on the question about a merge, votes for stricter;
- a wording the owner (or Claude) put with a wish by hand, when the matching would have kept it apart, votes for looser.

It is never the subject of a question.

## The outcome to optimize

The aim is not graduations. It is graduated habits still kept up 30 and 60 days later, and the share of wishes that get there. The sweep shows why the two differ: every change that graduates more also lowers the share kept at 60 days. A lower bar, a shorter round, fewer days a week, leaving empty days out, and more trials at once all do this. A 7-day round graduates almost twice as many as a 14-day one, but only 58% are kept at 60 days, against 88%.

The survival model is the weakest part of the simulation, and in it a habit graduated a little below its bar usually survives anyway. So the model's "real wishes kept" favours graduating early and often more than real life would. That is why the loop does not take survival from the model. `src/feedback.js` reads each graduated habit's own 30-day rate from `streaks.js`, 30 and 60 days after it graduated. A habit that falls below 50% counts as evidence that the round was too short, and the loop proposes a longer round from it ("2 of your 3 graduated habits fell below 50% within 60 days"). When the numbers are unclear (40% to 75%), it asks: "Still doing typing?"

## What the audit changed

- The attempt floor is capped at the days a round asks for (`floorOf` in `src/trials.js`), after the sweep found it could make graduating impossible.
- The settings registry in `src/tuning.js` holds exactly the parameters above. Each is marked `feedback` (proposals from answers and behaviour), `learned` (from corrections only) or `hand`, and says when a change takes effect: `round` (new rounds only; a round keeps the values it started with), `promotion` or `now`.
- The defaults stay at the owner's starting values. The sweep leans towards 21-day rounds (half the false graduations of 14), 4 or 5 days to promote, and leaving forgotten days out of the rate. But it leans on assumptions about survival and load that real use will test, and the feedback loop is built to propose exactly these changes when the evidence comes in.

## The full run

Simulated: 200 people × 365 days per setting value, seed 1. Shares are of the people's topics, graduations or judged topics as named.

#### At the defaults

| outcome | value |
| --- | --- |
| promoted / person | 7.61 |
| fancies promoted | 90% |
| days to pre-habit (median) | 54 |
| pre-habits at once | 1.74 |
| graduated / person | 2.99 |
| rounds to graduate | 5.58 |
| false graduations | 23% |
| missed graduations | 19% |
| graduates kept at 60 days | 88% |
| real wishes kept at 60 days | 58% |
| wordings misattributed | 1% |
| planted times found | 72% |
| time windows that are real | 92% |
| planted places found | 94% |

#### promote.days

How many different days a wish must be said on, within the window, before it becomes a pre-habit.

| outcome | 1 | 2 | 3 | 4 | 5 | 6 | moves by |
| --- | --- | --- | --- | --- | --- | --- | --- |
| promoted / person | 7.99 | 7.92 | 7.61 | 7.22 | 6.64 | 5.99 | 2.00 |
| fancies promoted | 100% | 98% | 90% | 81% | 66% | 50% | 50 pts |
| days to pre-habit (median) | 43 | 51 | 54 | 56 | 57 | 58 | 15.00 |
| pre-habits at once | 1.93 | 1.87 | 1.74 | 1.61 | 1.47 | 1.29 | 0.64 |
| graduated / person | 2.75 | 2.81 | 2.99 | 3.08 | 3.03 | 3.00 | 0.33 |
| rounds to graduate | 5.54 | 5.59 | 5.58 | 5.62 | 5.54 | 5.33 | 0.30 |
| false graduations | 23% | 24% | 23% | 21% | 18% | 21% | 6 pts |
| missed graduations | 22% | 20% | 19% | 17% | 17% | 17% | 5 pts |
| graduates kept at 60 days | 87% | 86% | 88% | 88% | 91% | 91% | 6 pts |
| real wishes kept at 60 days | 50% | 53% | 58% | 62% | 64% | 66% | 16 pts |
| wordings misattributed | 1% | 1% | 1% | 1% | 1% | 1% | 0 pts |
| planted times found | 70% | 69% | 72% | 72% | 73% | 75% | 6 pts |
| time windows that are real | 93% | 93% | 92% | 94% | 93% | 93% | 2 pts |
| planted places found | 95% | 94% | 94% | 95% | 95% | 95% | 1 pts |

#### promote.window

The days a wish was said on count only within this many days of today.

| outcome | 15 | 30 | 60 | 90 | 180 | moves by |
| --- | --- | --- | --- | --- | --- | --- |
| promoted / person | 6.67 | 7.32 | 7.61 | 7.76 | 7.88 | 1.21 |
| fancies promoted | 67% | 83% | 90% | 94% | 97% | 30 pts |
| days to pre-habit (median) | 49 | 51 | 54 | 56 | 58 | 9.00 |
| pre-habits at once | 1.49 | 1.66 | 1.74 | 1.78 | 1.80 | 0.31 |
| graduated / person | 3.15 | 3.17 | 2.99 | 2.94 | 2.96 | 0.24 |
| rounds to graduate | 5.54 | 5.72 | 5.58 | 5.65 | 5.53 | 0.19 |
| false graduations | 20% | 22% | 23% | 24% | 24% | 4 pts |
| missed graduations | 16% | 17% | 19% | 20% | 19% | 4 pts |
| graduates kept at 60 days | 88% | 88% | 88% | 87% | 88% | 1 pts |
| real wishes kept at 60 days | 65% | 62% | 58% | 57% | 57% | 8 pts |
| wordings misattributed | 1% | 1% | 1% | 1% | 1% | 0 pts |
| planted times found | 74% | 71% | 72% | 70% | 69% | 4 pts |
| time windows that are real | 92% | 93% | 92% | 94% | 94% | 2 pts |
| planted places found | 95% | 95% | 94% | 95% | 93% | 2 pts |

#### queue.max

At most this many pre-habits run at once. A wish promoted beyond that waits its turn, and starts when one finishes.

| outcome | 1 | 2 | 3 | 5 | moves by |
| --- | --- | --- | --- | --- | --- |
| promoted / person | 6.97 | 7.61 | 7.67 | 7.68 | 0.71 |
| fancies promoted | 75% | 90% | 92% | 92% | 18 pts |
| days to pre-habit (median) | 121 | 54 | 42 | 18 | 103.00 |
| pre-habits at once | 0.98 | 1.74 | 2.08 | 2.21 | 1.23 |
| graduated / person | 1.94 | 2.99 | 3.58 | 4.22 | 2.28 |
| rounds to graduate | 3.57 | 5.58 | 6.71 | 7.66 | 4.09 |
| false graduations | 22% | 23% | 24% | 28% | 5 pts |
| missed graduations | 23% | 19% | 15% | 13% | 10 pts |
| graduates kept at 60 days | 87% | 88% | 86% | 80% | 8 pts |
| real wishes kept at 60 days | 40% | 58% | 68% | 74% | 34 pts |
| wordings misattributed | 1% | 1% | 1% | 1% | 1 pts |
| planted times found | 77% | 72% | 66% | 59% | 17 pts |
| time windows that are real | 91% | 92% | 93% | 94% | 3 pts |
| planted places found | 97% | 94% | 93% | 91% | 6 pts |

#### queue.max (with no load from other trials)

At most this many pre-habits run at once. A wish promoted beyond that waits its turn, and starts when one finishes.

| outcome | 1 | 2 | 3 | 5 | moves by |
| --- | --- | --- | --- | --- | --- |
| promoted / person | 6.97 | 7.68 | 7.71 | 7.66 | 0.74 |
| fancies promoted | 75% | 92% | 93% | 92% | 18 pts |
| days to pre-habit (median) | 121 | 53 | 38 | 18 | 103.00 |
| pre-habits at once | 0.98 | 1.66 | 1.81 | 1.81 | 0.83 |
| graduated / person | 1.94 | 3.46 | 4.25 | 4.42 | 2.48 |
| rounds to graduate | 3.57 | 5.26 | 5.62 | 5.73 | 2.16 |
| false graduations | 22% | 27% | 32% | 33% | 10 pts |
| missed graduations | 23% | 13% | 10% | 9% | 14 pts |
| graduates kept at 60 days | 87% | 88% | 83% | 82% | 5 pts |
| real wishes kept at 60 days | 40% | 66% | 76% | 79% | 39 pts |
| wordings misattributed | 1% | 1% | 1% | 1% | 1 pts |
| planted times found | 77% | 77% | 74% | 76% | 3 pts |
| time windows that are real | 91% | 93% | 92% | 92% | 2 pts |
| planted places found | 97% | 96% | 97% | 97% | 0 pts |

#### round.length

How long a new pre-habit’s first round runs.

| outcome | 7 | 14 | 21 | 28 | 42 | moves by |
| --- | --- | --- | --- | --- | --- | --- |
| promoted / person | 7.61 | 7.61 | 7.52 | 7.16 | 6.01 | 1.60 |
| fancies promoted | 90% | 90% | 88% | 79% | 53% | 37 pts |
| days to pre-habit (median) | 29 | 54 | 75 | 93 | 130 | 101.00 |
| pre-habits at once | 0.76 | 1.74 | 1.90 | 1.95 | 1.95 | 1.19 |
| graduated / person | 5.72 | 2.99 | 2.08 | 1.41 | 1.15 | 4.57 |
| rounds to graduate | 5.33 | 5.58 | 4.02 | 3.29 | 2.73 | 2.85 |
| false graduations | 50% | 23% | 12% | 6% | 3% | 48 pts |
| missed graduations | 4% | 19% | 25% | 35% | 43% | 40 pts |
| graduates kept at 60 days | 58% | 88% | 97% | 99% | 100% | 42 pts |
| real wishes kept at 60 days | 71% | 58% | 47% | 33% | 28% | 43 pts |
| wordings misattributed | 2% | 1% | 1% | 1% | 1% | 1 pts |
| planted times found | 30% | 72% | 88% | 94% | 99% | 69 pts |
| time windows that are real | 98% | 92% | 84% | 75% | 62% | 37 pts |
| planted places found | 85% | 94% | 98% | 99% | 100% | 15 pts |

#### round.perWeek

How often a new pre-habit asks for an attempt: 7 is every day, fewer is that many days a week, whichever they are.

| outcome | 3 | 4 | 5 | 7 | moves by |
| --- | --- | --- | --- | --- | --- |
| promoted / person | 7.70 | 7.65 | 7.68 | 7.61 | 0.09 |
| fancies promoted | 92% | 91% | 92% | 90% | 2 pts |
| days to pre-habit (median) | 46 | 48 | 48 | 54 | 8.00 |
| pre-habits at once | 1.07 | 1.37 | 1.39 | 1.74 | 0.67 |
| graduated / person | 5.93 | 4.80 | 4.45 | 2.99 | 2.94 |
| rounds to graduate | 3.70 | 4.62 | 4.40 | 5.58 | 1.88 |
| false graduations | 44% | 34% | 31% | 23% | 21 pts |
| missed graduations | 4% | 9% | 9% | 19% | 14 pts |
| graduates kept at 60 days | 60% | 72% | 80% | 88% | 28 pts |
| real wishes kept at 60 days | 76% | 75% | 77% | 58% | 19 pts |
| wordings misattributed | 1% | 1% | 1% | 1% | 0 pts |
| planted times found | 33% | 49% | 63% | 72% | 38 pts |
| time windows that are real | 99% | 97% | 94% | 92% | 7 pts |
| planted places found | 83% | 90% | 93% | 94% | 11 pts |

#### bar.minRate

The share of the days asked for that must be done for a round to graduate.

| outcome | 0.6 | 0.7 | 0.8 | 0.9 | moves by |
| --- | --- | --- | --- | --- | --- |
| promoted / person | 7.67 | 7.67 | 7.61 | 7.59 | 0.08 |
| fancies promoted | 92% | 92% | 90% | 90% | 2 pts |
| days to pre-habit (median) | 43 | 48 | 54 | 55 | 12.00 |
| pre-habits at once | 1.06 | 1.33 | 1.74 | 1.90 | 0.84 |
| graduated / person | 5.78 | 5.03 | 2.99 | 1.56 | 4.21 |
| rounds to graduate | 3.31 | 4.23 | 5.58 | 6.60 | 3.30 |
| false graduations | 12% | 19% | 23% | 35% | 23 pts |
| missed graduations | 8% | 10% | 19% | 19% | 11 pts |
| graduates kept at 60 days | 62% | 74% | 88% | 90% | 29 pts |
| real wishes kept at 60 days | 74% | 79% | 58% | 33% | 47 pts |
| wordings misattributed | 1% | 1% | 1% | 1% | 0 pts |
| planted times found | 78% | 75% | 72% | 66% | 12 pts |
| time windows that are real | 92% | 92% | 92% | 95% | 3 pts |
| planted places found | 96% | 96% | 94% | 94% | 2 pts |

#### bar.minAttempts

A round can graduate only once at least this many days have counted: a rate over a few tries is noise.

| outcome | 3 | 5 | 10 | 15 | 20 | moves by |
| --- | --- | --- | --- | --- | --- | --- |
| promoted / person | 7.61 | 7.61 | 7.61 | 7.61 | 7.61 | 0.00 |
| fancies promoted | 90% | 90% | 90% | 90% | 90% | 0 pts |
| days to pre-habit (median) | 54 | 54 | 54 | 54 | 54 | 0.00 |
| pre-habits at once | 1.74 | 1.74 | 1.74 | 1.74 | 1.74 | 0.00 |
| graduated / person | 2.99 | 2.99 | 2.99 | 2.99 | 2.99 | 0.00 |
| rounds to graduate | 5.58 | 5.58 | 5.58 | 5.58 | 5.58 | 0.00 |
| false graduations | 23% | 23% | 23% | 23% | 23% | 0 pts |
| missed graduations | 19% | 19% | 19% | 19% | 19% | 0 pts |
| graduates kept at 60 days | 88% | 88% | 88% | 88% | 88% | 0 pts |
| real wishes kept at 60 days | 58% | 58% | 58% | 58% | 58% | 0 pts |
| wordings misattributed | 1% | 1% | 1% | 1% | 1% | 0 pts |
| planted times found | 72% | 72% | 72% | 72% | 72% | 0 pts |
| time windows that are real | 92% | 92% | 92% | 92% | 92% | 0 pts |
| planted places found | 94% | 94% | 94% | 94% | 94% | 0 pts |

#### bar.minAttempts (count.unlogged = skipped)

A round can graduate only once at least this many days have counted: a rate over a few tries is noise.

| outcome | 3 | 5 | 10 | 14 | moves by |
| --- | --- | --- | --- | --- | --- |
| promoted / person | 7.64 | 7.66 | 7.68 | 7.58 | 0.10 |
| fancies promoted | 91% | 91% | 92% | 90% | 3 pts |
| days to pre-habit (median) | 48 | 48 | 49 | 55 | 7.00 |
| pre-habits at once | 1.30 | 1.31 | 1.45 | 1.86 | 0.56 |
| graduated / person | 5.13 | 5.08 | 4.57 | 2.02 | 3.10 |
| rounds to graduate | 4.16 | 4.22 | 4.59 | 6.12 | 1.96 |
| false graduations | 41% | 40% | 34% | 21% | 19 pts |
| missed graduations | 2% | 3% | 6% | 28% | 26 pts |
| graduates kept at 60 days | 76% | 77% | 80% | 88% | 13 pts |
| real wishes kept at 60 days | 82% | 82% | 80% | 40% | 42 pts |
| wordings misattributed | 1% | 1% | 1% | 1% | 0 pts |
| planted times found | 73% | 73% | 73% | 71% | 3 pts |
| time windows that are real | 93% | 94% | 94% | 93% | 0 pts |
| planted places found | 94% | 94% | 92% | 94% | 2 pts |

#### count.unlogged (bar.minRate = 0.85)

Whether a day asked for that ends with nothing logged counts as missed, or is left out of the rate (skipped).

| outcome | missed | skipped | moves by |
| --- | --- | --- | --- |
| promoted / person | 7.63 | 7.69 | 0.07 |
| fancies promoted | 91% | 92% | 2 pts |
| days to pre-habit (median) | 54 | 53 | 1.00 |
| pre-habits at once | 1.77 | 1.67 | 0.11 |
| graduated / person | 2.71 | 3.60 | 0.90 |
| rounds to graduate | 5.78 | 5.42 | 0.36 |
| false graduations | 30% | 35% | 5 pts |
| missed graduations | 13% | 7% | 6 pts |
| graduates kept at 60 days | 93% | 90% | 3 pts |
| real wishes kept at 60 days | 57% | 72% | 16 pts |
| wordings misattributed | 1% | 1% | 0 pts |
| planted times found | 69% | 70% | 0 pts |
| time windows that are real | 94% | 95% | 1 pts |
| planted places found | 93% | 94% | 0 pts |

#### round.length (count.unlogged = skipped)

How long a new pre-habit’s first round runs.

| outcome | 14 | 21 | 28 | moves by |
| --- | --- | --- | --- | --- |
| promoted / person | 7.68 | 7.62 | 7.55 | 0.13 |
| fancies promoted | 92% | 91% | 89% | 3 pts |
| days to pre-habit (median) | 49 | 70 | 90 | 41.00 |
| pre-habits at once | 1.45 | 1.76 | 1.89 | 0.44 |
| graduated / person | 4.57 | 3.91 | 3.46 | 1.10 |
| rounds to graduate | 4.59 | 3.48 | 2.89 | 1.70 |
| false graduations | 34% | 25% | 15% | 19 pts |
| missed graduations | 6% | 8% | 9% | 3 pts |
| graduates kept at 60 days | 80% | 92% | 96% | 16 pts |
| real wishes kept at 60 days | 80% | 78% | 76% | 4 pts |
| wordings misattributed | 1% | 1% | 1% | 0 pts |
| planted times found | 73% | 89% | 94% | 21 pts |
| time windows that are real | 94% | 84% | 75% | 19 pts |
| planted places found | 92% | 99% | 99% | 7 pts |

#### count.unlogged

Whether a day asked for that ends with nothing logged counts as missed, or is left out of the rate (skipped).

| outcome | missed | skipped | moves by |
| --- | --- | --- | --- |
| promoted / person | 7.61 | 7.68 | 0.08 |
| fancies promoted | 90% | 92% | 2 pts |
| days to pre-habit (median) | 54 | 49 | 5.00 |
| pre-habits at once | 1.74 | 1.45 | 0.29 |
| graduated / person | 2.99 | 4.57 | 1.58 |
| rounds to graduate | 5.58 | 4.59 | 0.99 |
| false graduations | 23% | 34% | 11 pts |
| missed graduations | 19% | 6% | 13 pts |
| graduates kept at 60 days | 88% | 80% | 8 pts |
| real wishes kept at 60 days | 58% | 80% | 22 pts |
| wordings misattributed | 1% | 1% | 0 pts |
| planted times found | 72% | 73% | 1 pts |
| time windows that are real | 92% | 94% | 1 pts |
| planted places found | 94% | 92% | 2 pts |

#### match.similarity

How many of their words two wordings must share to count as the same wish. Learned from corrections, never asked about.

| outcome | 0.3 | 0.4 | 0.5 | 0.6 | 0.7 | 0.8 | moves by |
| --- | --- | --- | --- | --- | --- | --- | --- |
| promoted / person | 7.36 | 7.61 | 7.61 | 7.54 | 7.54 | 7.54 | 0.25 |
| fancies promoted | 87% | 90% | 90% | 89% | 89% | 89% | 4 pts |
| days to pre-habit (median) | 48 | 54 | 54 | 56 | 56 | 56 | 8.00 |
| pre-habits at once | 1.66 | 1.74 | 1.74 | 1.79 | 1.79 | 1.79 | 0.14 |
| graduated / person | 3.61 | 2.99 | 2.99 | 2.56 | 2.56 | 2.56 | 1.04 |
| rounds to graduate | 5.48 | 5.58 | 5.58 | 6.07 | 6.07 | 6.07 | 0.59 |
| false graduations | 25% | 23% | 23% | 17% | 17% | 17% | 8 pts |
| missed graduations | 13% | 19% | 19% | 21% | 21% | 21% | 8 pts |
| graduates kept at 60 days | 85% | 88% | 88% | 91% | 91% | 91% | 6 pts |
| real wishes kept at 60 days | 68% | 58% | 58% | 52% | 52% | 52% | 15 pts |
| wordings misattributed | 12% | 1% | 1% | 0% | 0% | 0% | 12 pts |
| planted times found | 72% | 72% | 72% | 72% | 72% | 72% | 1 pts |
| time windows that are real | 93% | 92% | 92% | 92% | 92% | 92% | 1 pts |
| planted places found | 94% | 94% | 94% | 95% | 95% | 95% | 1 pts |

#### bar.anchor

Whether graduating also needs the successes to share a place, a time, a cue, either one, or both a place and a time.

| outcome | none | place | time | either | moves by |
| --- | --- | --- | --- | --- | --- |
| promoted / person | 7.61 | 7.55 | 7.60 | 7.60 | 0.05 |
| fancies promoted | 90% | 89% | 90% | 90% | 1 pts |
| days to pre-habit (median) | 54 | 55 | 55 | 55 | 1.00 |
| pre-habits at once | 1.74 | 1.84 | 1.81 | 1.78 | 0.09 |
| graduated / person | 2.99 | 1.81 | 2.54 | 2.83 | 1.18 |
| rounds to graduate | 5.58 | 5.91 | 5.91 | 5.78 | 0.33 |
| false graduations | 23% | 19% | 21% | 21% | 4 pts |
| missed graduations | 19% | 30% | 23% | 20% | 11 pts |
| graduates kept at 60 days | 88% | 89% | 89% | 89% | 1 pts |
| real wishes kept at 60 days | 58% | 37% | 50% | 56% | 21 pts |
| wordings misattributed | 1% | 1% | 1% | 1% | 0 pts |
| planted times found | 72% | 72% | 72% | 72% | 0 pts |
| time windows that are real | 92% | 94% | 95% | 94% | 2 pts |
| planted places found | 94% | 94% | 93% | 94% | 1 pts |

#### bar.anchorShare (bar.anchor = time)

When an anchor is required, the share of successes it must hold.

| outcome | 0.5 | 0.7 | 0.9 | moves by |
| --- | --- | --- | --- | --- |
| promoted / person | 7.63 | 7.60 | 7.62 | 0.03 |
| fancies promoted | 91% | 90% | 91% | 1 pts |
| days to pre-habit (median) | 54 | 55 | 55 | 1.00 |
| pre-habits at once | 1.75 | 1.81 | 1.86 | 0.10 |
| graduated / person | 2.96 | 2.54 | 2.01 | 0.95 |
| rounds to graduate | 5.59 | 5.91 | 6.00 | 0.41 |
| false graduations | 23% | 21% | 19% | 4 pts |
| missed graduations | 19% | 23% | 28% | 9 pts |
| graduates kept at 60 days | 88% | 89% | 89% | 1 pts |
| real wishes kept at 60 days | 56% | 50% | 41% | 16 pts |
| wordings misattributed | 1% | 1% | 1% | 0 pts |
| planted times found | 72% | 72% | 70% | 2 pts |
| time windows that are real | 92% | 95% | 96% | 3 pts |
| planted places found | 94% | 93% | 91% | 3 pts |

#### bar.windowMinutes (bar.anchor = time)

How near one time successes must be to count as the same time of day.

| outcome | 15 | 30 | 60 | moves by |
| --- | --- | --- | --- | --- |
| promoted / person | 7.59 | 7.60 | 7.62 | 0.03 |
| fancies promoted | 90% | 90% | 91% | 1 pts |
| days to pre-habit (median) | 55 | 55 | 55 | 0.00 |
| pre-habits at once | 1.79 | 1.81 | 1.78 | 0.03 |
| graduated / person | 2.65 | 2.54 | 2.71 | 0.16 |
| rounds to graduate | 5.87 | 5.91 | 5.89 | 0.04 |
| false graduations | 25% | 21% | 21% | 4 pts |
| missed graduations | 26% | 23% | 20% | 6 pts |
| graduates kept at 60 days | 85% | 89% | 88% | 3 pts |
| real wishes kept at 60 days | 49% | 50% | 54% | 5 pts |
| wordings misattributed | 1% | 1% | 1% | 0 pts |
| planted times found | 60% | 72% | 72% | 12 pts |
| time windows that are real | 98% | 95% | 86% | 13 pts |
| planted places found | 93% | 93% | 95% | 2 pts |

#### bar.maxWindows (bar.anchor = time)

A time anchor may be spread over at most this many times of day.

| outcome | 1 | 2 | 3 | 6 | moves by |
| --- | --- | --- | --- | --- | --- |
| promoted / person | 7.54 | 7.60 | 7.60 | 7.63 | 0.08 |
| fancies promoted | 89% | 90% | 90% | 91% | 2 pts |
| days to pre-habit (median) | 55 | 55 | 55 | 54 | 1.00 |
| pre-habits at once | 1.89 | 1.84 | 1.81 | 1.75 | 0.14 |
| graduated / person | 1.32 | 2.16 | 2.54 | 3.01 | 1.69 |
| rounds to graduate | 6.26 | 5.89 | 5.91 | 5.60 | 0.66 |
| false graduations | 16% | 20% | 21% | 24% | 8 pts |
| missed graduations | 35% | 27% | 23% | 19% | 17 pts |
| graduates kept at 60 days | 92% | 89% | 89% | 87% | 5 pts |
| real wishes kept at 60 days | 28% | 43% | 50% | 57% | 29 pts |
| wordings misattributed | 1% | 1% | 1% | 1% | 0 pts |
| planted times found | 62% | 72% | 72% | 72% | 10 pts |
| time windows that are real | 96% | 96% | 95% | 92% | 4 pts |
| planted places found | 92% | 93% | 93% | 94% | 2 pts |

#### wish.fade

A wish not said again for this many days fades from the list of wishes. It is kept, not deleted, and saying it again brings it back. 0: never.

| outcome | 0 | 60 | 180 | moves by |
| --- | --- | --- | --- | --- |
| promoted / person | 7.61 | 7.61 | 7.61 | 0.00 |
| fancies promoted | 90% | 90% | 90% | 0 pts |
| days to pre-habit (median) | 54 | 54 | 54 | 0.00 |
| pre-habits at once | 1.74 | 1.74 | 1.74 | 0.00 |
| graduated / person | 2.99 | 2.99 | 2.99 | 0.00 |
| rounds to graduate | 5.58 | 5.58 | 5.58 | 0.00 |
| false graduations | 23% | 23% | 23% | 0 pts |
| missed graduations | 19% | 19% | 19% | 0 pts |
| graduates kept at 60 days | 88% | 88% | 88% | 0 pts |
| real wishes kept at 60 days | 58% | 58% | 58% | 0 pts |
| wordings misattributed | 1% | 1% | 1% | 0 pts |
| planted times found | 72% | 72% | 72% | 0 pts |
| time windows that are real | 92% | 92% | 92% | 0 pts |
| planted places found | 94% | 94% | 94% | 0 pts |
