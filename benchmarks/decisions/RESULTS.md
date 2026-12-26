# Que and Playwright with independent browser agents

The 26 December 2026 local evaluation used 40 independent Sol 6.2 sessions with medium reasoning. Twenty sessions identified problems, ten isolated two changes and ten tested both changes together. See the [protocol and reproduction guide](README.md).

## Final round with both options

**Both drivers completed 5/5 tasks.** Que used 5.6% fewer total model tokens, 48.1% fewer uncached input plus output tokens and 72.2% fewer browser tokens. Its interaction time was 8.4% lower. This is one fresh pair per task after tuning on the same five goals. Two Playwright locator timeouts account for about four seconds of the 5.4 second gap. The sample cannot establish a general cost or speed advantage.

Every pair lists **Que / Playwright**. Use `QUE_PAUSE_WINDOW_MS=100 QUE_RECAP_ON_CLOSE=1` for this Que configuration. Both options are off by default. All ten agents began with 16,163 cached tokens. Instructions specified that `reload` and `full` must be sent individually.

| Task | Decisions | Time (s) | Browser tokens | Total model tokens |
| --- | ---: | ---: | ---: | ---: |
| Preferences | 7 / 7 | 15.414 / 17.100 | 1,677 / 3,317 | 179,590 / 188,478 |
| Riot FM | 4 / 4 | 9.072 / 12.520 | 1,315 / 3,030 | 123,016 / 129,560 |
| Reschedule delivery | 5 / 5 | 11.857 / 14.436 | 1,012 / 6,251 | 141,255 / 163,374 |
| Fare change | 6 / 5 | 14.174 / 11.596 | 853 / 3,890 | 158,137 / 153,117 |
| Alert settings | 3 / 3 | 8.336 / 8.603 | 768 / 3,748 | 104,471 / 114,103 |
| **Total** | **25 / 24** | **58.853 / 64.255** | **5,625 / 20,236** | **706,469 / 748,632** |

Que recorded 40 usage updates, 690,780 cached input tokens, 13,834 fresh input tokens and 1,855 output tokens. Playwright recorded 39 updates, 718,393 cached input tokens, 28,374 fresh input tokens and 1,865 output tokens. The fare task still cost Que one extra decision. Its agent closed the dialog and selected the next fare in separate calls. Playwright's agent batched those actions.

The driver hash stayed at `93eed67c25cd012cb506859132f7db41f44e15d7dc387d3f0879598289cfe405`. The game ran on Chromium 161.0.8219.4 and the offline tasks on 156.0.8078.4, matched per pair. The final binary hash appears below.

## Earlier comparison before both options

Both drivers completed 10/10 tasks. Que returned 69.5% fewer browser tokens. Seven extra decisions outweighed that reduction in the total token count. Que took 7.3% longer and used 0.8% more tokens overall.

Every pair lists **Que / Playwright**. Each task has two attempts per driver. Rows show sums. Times run from the initial browser request through the final grade. They include the wait for each model decision. Two racing game scenarios used an external local fixture. The other three are [included here](tasks.mjs).

| Task | Decisions | Time (s) | Browser tokens | Total model tokens |
| --- | ---: | ---: | ---: | ---: |
| Preferences | 16 / 14 | 37.451 / 36.894 | 3,358 / 6,640 | 395,960 / 376,858 |
| Riot FM | 9 / 8 | 22.484 / 20.590 | 2,654 / 6,050 | 264,268 / 259,199 |
| Reschedule delivery | 10 / 10 | 22.636 / 24.514 | 2,588 / 12,502 | 284,594 / 326,021 |
| Fare change | 14 / 10 | 30.690 / 23.552 | 2,216 / 7,780 | 354,369 / 305,876 |
| Alert settings | 6 / 6 | 16.844 / 15.752 | 1,536 / 7,496 | 208,910 / 228,024 |
| **Total** | **55 / 48** | **130.105 / 121.302** | **12,352 / 40,468** | **1,508,101 / 1,495,978** |

Que returned an initial view, then changes and a short delivery marker. Playwright 1.64.1 used `getByRef` and an AI-mode accessibility snapshot after each decision. Other hosts can implement their own filtering, caching or diffing. Each pair used the same isolated Chromium shell. The agents received a goal and a small action grammar. They chose the actions and never saw application code. The grader checked the final visible app state. Browser tokens count ordinary `o200k_base` text delivered by the adapter, including the initial screen and markers. The model host supplied cumulative usage counters.

| Metric | Que | Playwright |
| --- | ---: | ---: |
| Model usage updates | 85 | 78 |
| Cached input | 1,474,842 | 1,419,645 |
| Uncached input | 29,340 | 72,685 |
| Output | 3,919 | 3,648 |
| Uncached input plus output | 33,259 | 76,333 |
| Total including cached input | 1,508,101 | 1,495,978 |
| Adapter time through last action | 1.172 s | 8.436 s |
| Failed attempts recovered | 2 | 3 |

Browser observations overlap model input. Never add the two measures. Model usage updates include the closing response. Actual cost depends on each category's price. The adapter times include two-second locator timeouts. Que stopped twice on later UI revisions before dispatch. Playwright recovered from three locator timeouts.

The first round was exploratory. The Que adapter gained `replan` after the first two pairs, and a single Playwright agent started with no cached input. In round two all ten agents had 16,163 cached tokens on their first request. Que used 16,947 uncached input plus output tokens against 30,036 for Playwright, 43.6% less. Totals including cache were 763,930 and 747,800 respectively. The second-round Que executable had SHA-256 `be52ad2f5c8731da46a7a76ca500a915494ffe742b639cd25731cf94a5c48576`.

## Separate experiments

Each follow-up used fresh agents and the final executable, SHA-256 `d54d5b9c78705bceeff1b5e16715679c6a093a24088f405001744792ef73e575`. These ten sessions are excluded from the main comparison.

### Late UI updates

In 64 scripted replays of Preferences and Riot FM, the browser could post a status after rendering the controls. The driver held one input in every case. After 400 ms the host requested a replacement plan. With the default zero wait, 13/16 runs required another decision. With `--pause-window 40` it was 1/16. With 100 or 200 ms it was 0/16 each. Median time to the pause was 3.3, 15.7, 38.6 and 27.8 ms respectively. All final states were correct. The optional window stops on the first update and can cost the entire wait on a quiet page.

One fresh pair per game task then tested `QUE_PAUSE_WINDOW_MS=100` against Playwright. Both drivers passed 2/2. Que took 11 decisions and 302,451 total model tokens. Playwright took 13 decisions and 358,007 tokens. The Playwright agents hit two locator timeouts and a command-format rejection. The Que radio agent used individual clicks and never triggered the window. The controlled replays give better evidence about the window itself.

### Returning from a dialog

In the main fare task, both Que agents requested a full view after a dialog closed. The [optional local view](../../NODE.md#keep-references-when-a-panel-closes) can return the remaining action IDs with their current row labels when an observation contains only removals. It makes no additional browser request. Six more agents ran two independent three-way comparisons with the same initial cache count and zero pause window. Each row sums two sessions.

| Configuration | Passed | Decisions | Explicit full requests | Time (s) | Browser tokens | Total model tokens |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Que changes only | 2/2 | 14 | 2 | 30.435 | 2,216 | 354,799 |
| Que with `QUE_RECAP_ON_CLOSE=1` | 2/2 | 12 | 0 | 26.299 | 1,706 | 316,181 |
| Playwright | 2/2 | 12 | 0 | 28.022 | 8,946 | 350,644 |

Both Que runs with the action list avoided a full refresh. This reduced total model tokens by 10.9% against Que alone and 9.8% against Playwright on this task. The sample is small and tests a single interaction pattern.

## Scripted checks on the same final binary

The external game suite used a different Playwright version (1.66.1) and Chrome for Testing 161.0.8219.4. A fixed game build at `6dac2d0468` ran ten scenarios in four alternating rounds with fresh contexts. Both engines passed 40/40. The median complete round was 31.693 s for Que and 58.514 s for Playwright, including rendering and application waits. Que used 1,391 requests and reported 212 new UI pauses. All 112 expected screens matched. A separate host policy reviewed two changes of a known four-button toolbar and resumed one unsent step each time. There were no coordinate fallbacks.

Each pair below compares the same scenario in the same round. The timer ran from navigation through the final checks in a fresh context. It excluded browser launch, context setup, teardown and model inference. The external game fixture is separate from the three offline tasks in this repository.

| Round | Que | Playwright | Pairs where Que finished first |
| --- | ---: | ---: | ---: |
| 1 | 30.973 s | 58.657 s | 10/10 |
| 2 | 31.656 s | 58.179 s | 10/10 |
| 3 | 31.730 s | 58.986 s | 10/10 |
| 4 | 32.918 s | 58.370 s | 10/10 |
| **Total** | **127.277 s** | **234.192 s** | **40/40** |

The reduction in summed trial time was **45.7%** (`1 − 127.277 / 234.192`). This comparison applies to the final scripted run. The agent trials above include model decisions and use a different Playwright version.

The original review measured 40.511 s and 60.187 s, 2,504 Que requests and 321 new UI pauses. Its Sol 6.1 agents orchestrated scripts. The scripts made zero model calls. Those usage totals cannot establish autonomous agent savings.

A further game round with screen declarations and one without passed 10/10 each. Declarations reduced pauses from 80 to 53 while increasing local command tokens from 3,958 to 7,012. Store known screen definitions in the host to avoid asking the model to repeat them.

In [the local fixtures](../README.md), Que passed 54/54 four-worker iframe trials and 24/24 parent-interruption cases. Playwright passed 51/54 iframe trials, with three scaled cross-site frame timeouts. Both passed 120/120 delayed receipt tasks. These tests measure the implementations on these fixtures. Agent behavior and networked sites can differ.
