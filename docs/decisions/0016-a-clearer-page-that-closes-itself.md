# 0016: A clearer approval page that closes itself

- **Status:** Accepted when the owner merges this
- **Date:** 2026-12-28

## Context

The owner asked for a nicer approval page, and for the tab to close 10 seconds after the result shows. The page is where the owner decides, so nice must not cost clarity: a wrong green, or a page that closes over bad news, would be worse than a plain page.

## Decision

Only the page changes. What is signed, sent, checked, and recorded stays the same, and so do the headers and the wait of one second (ADR 0012).

### The look

1. **One card.** The request comes first, in full, then the agent's own words in a box with a dashed edge, then two buttons over the whole width. It follows the phone's light or dark mode.
2. **The top of the card is the result.** Green for approved or merged, red for denied, amber for everything else that ended or failed. A sign and words always say the same as the color. After a press, the page scrolls there.
3. **A thin rule separates the real lines of a request.** Together with the indent from ADR 0012, this shows which line is real. The text gets no other styling, because the page would have to guess what in it is a label.

### What the result means

4. **The page compares the gate's own fixed words, and adds no field.** `/decide` answers `recorded: approved` or `recorded: denied`, and after a merge a second line. The first line, `MERGED into main.`, and the line for a merge that still runs must match completely. `NOT merged: ` and `NOT KNOWN whether it was merged: ` must be the beginning, because a reason follows. Nothing from the request is in these answers. The tests use the words from `src/merge.ts`, so a change there without one here fails.
5. **Whatever the page does not know is a problem:** amber, and no closing. If even the first line is unknown, the buttons stay, because the gate may not have the answer and counts only one.
6. **If the owner presses one button and the gate already has the other answer, the top is amber,** never the color of that other answer.

### Closing

7. **The page counts down 10 seconds only after the owner's own press, and only if the gate's direct answer is denied, approved without a merge, or merged.** After a lost answer, a later look can show "Merged", but the page stays. **Keep open** stops the countdown.
8. **It does not close if anything else needs the owner:** another alert, another answer on its way, or an earlier answer listed below the card. A request that comes or is opened stops the countdown. The page looks at the alerts once more right before it closes.
9. **If the browser refuses, the page says "Done. You can close this."** A page may close itself only if a page or script opened it, or if its tab has a single entry in its history ([HTML standard, "script-closable"](https://github.com/whatwg/html/blob/main/source), read on 2026-12-28). The page cannot know this before it tries.

## What was tried

In Chromium 159 on Linux, on 2026-12-28, at the size of a phone, with the real gate in the simulator and a stand-in for GitHub:

- Waiting, merged, denied, not merged, and not known, in light mode, and waiting and merged in dark mode. Text has a contrast of at least 4.7 to 1, calculated from the colors.
- A page whose tab had one entry closed by itself. One whose tab had more stayed, with the sentence from point 9.
- A second alert during the countdown stopped it. Hostile text stayed text, inside its box.

**Not tried:** closing on a real Android phone, in Chrome or in the installed app, and a page that the service worker opened after a tap on a real alert.

## Consequences

- An old alert for another request, even an expired one, keeps the page open until the owner opens it or swipes it away.
- While the phone sleeps, the countdown can stand still, and then goes on.
- If a merge still runs when the gate answers a press, the page now shows the **Try again** button that its text speaks of, and keeps the alert until the end is known.

## Alternatives considered

- **A new field for the result in the gate's answers.** Not needed: the fixed words already tell the results apart.
- **Looking for words such as "MERGED" anywhere in the answer.** Rejected: "NOT merged" and reasons could match by accident.
- **Closing after every result.** Rejected: the owner could miss that nothing was merged.
- **Folding long details behind a tap.** Rejected: the owner must see all of what is approved.
- **Buttons that stay at the bottom of the screen.** Rejected: they would cover text, and make it easy to press before reading.
- **Fonts or icons from elsewhere.** Rejected: the content rules forbid them, and they stay as strict as they are.
