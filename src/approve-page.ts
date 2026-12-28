// The page that shows one request and takes the answer (ADR 0012). It is text
// inside the Worker, like the setup page.

const PAGE = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Phone gate: approve or deny</title>
<link rel="stylesheet" href="/approve.css">
<link rel="icon" href="/setup-icon-192.png">
<main id="card" data-kind="ask">
<header>
<h1 id="title">Approve or deny</h1>
<p id="status" role="status">Looking for the alert.</p>
<div id="closing" hidden>
<p id="left"></p>
<button id="keep" type="button">Keep open</button>
</div>
<button id="again" type="button" hidden>Try again</button>
</header>
<div id="request" hidden>
<section id="pull" hidden>
<h2 id="heading"></h2>
<div id="facts" class="text"></div>
<a id="ask" target="_blank" rel="noopener noreferrer">Ask Claude about this</a>
<p>Opens Claude, with your own plan. Its answer can be wrong, and it decides nothing. Only the buttons on this page do.</p>
</section>
<h2>Exact details</h2>
<div id="action" class="text"></div>
<h2>The agent's own words, which may be wrong</h2>
<div id="summary" class="text"></div>
<p id="expires"></p>
<div id="buttons">
<button id="approved" type="button" disabled>Approve</button>
<button id="denied" type="button" disabled>Deny</button>
<p>The buttons work after this page has been in front for one second. If they stay grey, tap this text.</p>
</div>
</div>
</main>
<div id="others"></div>
<ul id="earlier"></ul>
<script src="/approve.js"></script>
</html>
`;

// Long lines wrap, and what continues a line is indented, so that no part of a
// long line can look like a line of its own. A rule between the real lines says
// the same. Spaces at the end of a line wrap too, so that a long run of them
// cannot be missed.
//
// The top of the card has the color of the result. A sign and words say the same,
// for whoever cannot tell the colors apart.
const STYLE = `:root { color-scheme: light dark; --back: #eef0f4; --card: #fff; --box: #f5f6f9; --line: #d3d7e0; --ink: #1a1d24; --soft: #545b69; }
@media (prefers-color-scheme: dark) {
  :root { --back: #0f1115; --card: #1c1f26; --box: #13151a; --line: #3b414e; --ink: #eceef3; --soft: #adb4c2; }
}
* { box-sizing: border-box; }
body { font: 1.05rem/1.45 system-ui, sans-serif; margin: 0 auto; padding: .75rem; max-width: 40rem; background: var(--back); color: var(--ink); }
#card { background: var(--card); border: 1px solid var(--line); border-radius: 1.1rem; overflow: hidden; }
header { padding: 1.1rem; border-bottom: 1px solid var(--line); }
h1 { font-size: 1.6rem; line-height: 1.2; margin: 0; }
h2 { font-size: .9rem; margin: 0 0 .4rem; color: var(--soft); }
#status { margin: .4rem 0 0; }
[data-kind=good] header { background: #0b6b2e; color: #fff; }
[data-kind=denied] header { background: #a01818; color: #fff; }
[data-kind=problem] header { background: #ffc94d; color: #2b1d00; }
[data-kind=good] h1::before { content: "✓ "; }
[data-kind=denied] h1::before { content: "✕ "; }
[data-kind=problem] h1::before { content: "! "; }
#closing { margin-top: .9rem; padding-top: .9rem; border-top: 1px solid; }
#left { margin: 0; }
#request { padding: 1.1rem; }
.text { background: var(--box); border: 1px solid var(--line); border-radius: .7rem; padding: 0 .8rem; margin-bottom: 1.1rem; font: .95rem/1.45 monospace; }
.text div { padding: .5rem 0 .5rem 2em; text-indent: -2em; white-space: break-spaces; overflow-wrap: anywhere; }
.text div + div { border-top: 1px solid var(--line); }
#heading { font-size: 1.3rem; line-height: 1.25; margin-bottom: .8rem; color: var(--ink); }
#facts { font: inherit; }
#summary { border-style: dashed; }
#expires { margin: 0 0 1.1rem; }
#buttons p, #pull p { margin: .9rem 0 0; font-size: .9rem; color: var(--soft); }
#pull p { margin: .6rem 0 1.6rem; }
button, #ask { display: block; width: 100%; min-height: 3.2rem; padding: .6rem 1rem; margin-top: .8rem; font: inherit; font-weight: 600; border: 1px solid; border-radius: .8rem; background: transparent; color: inherit; }
#ask { padding: .8rem 1rem; text-align: center; text-decoration: none; }
#approved, #denied { min-height: 3.8rem; font-size: 1.2rem; border: 0; color: #fff; }
#approved { background: #0b6b2e; }
#denied { background: #a01818; }
#approved:disabled, #denied:disabled { background: var(--line); color: var(--soft); }
#earlier:empty { display: none; }
[hidden] { display: none !important; }
`;

const SCRIPT = String.raw`"use strict";
const LIMIT_SECONDS = 30;
const WAIT_MS = 1000;
const CLOSE_SECONDS = 10;
const find = (id) => document.getElementById(id);
// The top of the card: words for the result, their color, and a sentence.
const say = (text, { kind = "ask", title = "Approve or deny" } = {}) => {
  find("status").textContent = text;
  find("title").textContent = title;
  find("card").dataset.kind = kind;
};
const time = (at) => new Date(at).toLocaleString();

// The data of the alert whose request is on the screen. It holds the signatures,
// so it is only ever here and in the alert, never in an address or in storage.
let current = null;
const sending = new Set(); // the requests whose answers are on their way
// The owner's last answer to each request. If another one counted, every later
// look at the request must say so, and not show that one as a success.
const pressed = new Map();
let expiresAt = 0; // when the request on the screen expires, by this phone's clock
let ready, expiry; // timers

const ENDED = {
  approved: "Recorded: APPROVED.",
  denied: "Recorded: DENIED. It will not run.",
  expired: "It expired without an answer, so it will not run.",
};

// What the gate's answer means. Only its own fixed words count, as src/merge.ts
// has them, and nothing from the request is in them. Whatever this page does not
// know is a problem. Only a clear end lets the page close.
function resultOf(status, merge) {
  if (status === "approved" && merge !== undefined) {
    if (merge === "MERGED into main.") return { kind: "good", title: "Merged", clear: true };
    if (merge.startsWith("NOT merged: ")) return { kind: "problem", title: "Not merged" };
    if (merge.startsWith("NOT KNOWN whether it was merged: ")) return { kind: "problem", title: "Not known" };
    if (merge === "The merge is still running. Tap Try again in a few seconds.") return { kind: "problem", title: "Still merging", again: true };
  } else if (status === "approved") return { kind: "problem", title: "Approved, but no merge" };
  else if (status === "denied") return { kind: "denied", title: "Denied", clear: true };
  else if (status === "expired") return { kind: "problem", title: "Expired" };
  return { kind: "problem", title: "Not known", again: true };
}

let counting = null; // the countdown that runs, if one does
function keepOpen() {
  counting = null;
  find("closing").hidden = true;
}
find("keep").onclick = keepOpen;

// Closes the page, unless something stops the countdown before its end.
async function countDown() {
  const mine = counting = {};
  find("keep").hidden = find("closing").hidden = false;
  for (let left = CLOSE_SECONDS; left > 0; left--) {
    find("left").textContent = "This page closes in " + left + (left === 1 ? " second." : " seconds.");
    await new Promise((resolve) => setTimeout(resolve, 1000));
    if (counting !== mine) return;
  }
  await listOthers(); // stops it if another request waits by now
  if (counting !== mine) return;
  counting = null;
  // Chrome may refuse to close a page that no script opened. Then this stays.
  find("keep").hidden = true;
  find("left").textContent = "Done. You can close this.";
  close();
}

async function call(path, { request, expires, setup }, sig, decision) {
  const fields = new URLSearchParams({ request, expires, setup, sig });
  if (decision) fields.set("decision", decision);
  const res = await fetch(path, {
    method: "POST",
    headers: { Authorization: "Signed " + fields },
    redirect: "error",
    signal: AbortSignal.timeout(LIMIT_SECONDS * 1000),
  });
  return { ok: res.ok, status: res.status, text: await res.text() };
}

async function alerts() {
  const registration = await navigator.serviceWorker.getRegistration("/");
  return registration ? (await registration.getNotifications()).filter((alert) => alert.data) : [];
}

async function closeAlert(request) {
  for (const alert of await alerts()) if (alert.data.request === request) alert.close();
}

function showText(id, text) {
  find(id).replaceChildren(...text.split("\n").map((line) => {
    const item = document.createElement("div");
    item.textContent = line;
    return item;
  }));
}

// Another site can put this page under the second tap of a double tap, and so can
// a button of this page. So the buttons work only after the request has been in
// front of the owner for WAIT_MS without a break. This starts that wait again. It
// also ends the request when its time is over, as timers stand still while a phone
// sleeps.
function wait() {
  clearTimeout(ready);
  clearTimeout(expiry);
  find("approved").disabled = find("denied").disabled = true;
  if (!current || find("request").hidden || find("buttons").hidden || sending.has(current.request)) return;
  const left = expiresAt - Date.now();
  // The gate says how it ended. An answer that seemed lost may have counted.
  if (left <= 0) return show(current, "The time to answer is over. ");
  expiry = setTimeout(wait, left);
  if (document.visibilityState !== "visible" || !document.hasFocus()) return;
  ready = setTimeout(() => { find("approved").disabled = find("denied").disabled = false; }, WAIT_MS);
}
document.addEventListener("visibilitychange", wait);
addEventListener("focus", wait);
addEventListener("blur", wait);

// Puts one request on the screen. This decides nothing.
async function show(data, before = "") {
  keepOpen();
  if (sending.has(data.request)) {
    if (data.request !== current.request) {
      say("When you opened it, your answer to the request that expires " + time(data.expires)
        + " was still being sent. Its result comes in the list below. This page still shows another request.");
    }
    return;
  }
  current = data;
  find("request").hidden = true;
  wait();
  find("again").hidden = true;
  find("again").onclick = () => show(data, before);
  say(before + "Loading the request.");
  listOthers();
  const answer = await call("/approve/show", data, data.view).catch(() => null);
  if (current !== data) return; // the owner has opened another one
  if (!answer || !answer.ok) {
    find("again").hidden = false;
    return answer
      ? say(before + "The gate refused to show the request: " + answer.text + " (status " + answer.status + ").", { kind: "problem", title: "Not shown" })
      : say(before + "The gate did not answer. Check the connection and try again.", { kind: "problem", title: "No answer" });
  }
  let shown = null;
  try { shown = JSON.parse(answer.text); } catch { /* the next line sees that nothing came */ }
  if (typeof shown?.action !== "string" || typeof shown.summary !== "string") {
    find("again").hidden = false;
    return say(before + "This page does not know what the gate's answer means.", resultOf());
  }
  const { status, action, summary, expires, now, merge, pull } = shown;
  // Only the gate says that a request is a merge. One from before the gate only
  // merged has the plain text alone, and can only be denied (ADR 0019).
  const { heading, facts, exact, ask } = pull ?? { heading: "", facts: "", exact: action, ask: "" };
  expiresAt = Date.now() + expires - now; // the phone's clock may be wrong
  find("pull").hidden = !pull;
  find("heading").textContent = heading;
  showText("facts", facts);
  find("ask").href = ask;
  showText("action", exact);
  showText("summary", summary);
  find("expires").textContent = "Expires: " + time(expires);
  find("buttons").hidden = status !== "pending";
  find("approved").hidden = !pull; // the gate would refuse it
  find("request").hidden = false;
  wait();
  const mine = pressed.get(data.request);
  if (status === "pending" && !pull) {
    return say(before + "The gate only merges pull requests, so this request cannot be approved. Deny it, or let it expire.", { kind: "problem", title: "Cannot be approved" });
  }
  if (status === "pending") {
    return say(before + "Nothing is decided until you press a button.", mine ? { kind: "problem", title: "Not recorded" } : {});
  }
  const result = resultOf(status, merge);
  say(before + (ENDED[status] ?? "This page does not know how it ended.") + (merge ? " " + merge : ""),
    // Never the color of a success after the owner pressed the other button.
    mine && mine !== status ? { kind: "problem", title: "Already " + status } : result);
  find("again").hidden = !result.again;
  if (!result.again) await end(data);
}

// The request has its answer or has expired, so its alert is not needed.
async function end(data) {
  await closeAlert(data.request);
  await listOthers();
}

async function press(decision) {
  if (find(decision).disabled) return;
  const data = current;
  sending.add(data.request);
  pressed.set(data.request, decision);
  wait();
  say("Sending your answer. If it starts a merge, this can take half a minute.", { title: "Sending" });
  scrollTo(0, 0); // the result shows at the top
  const answer = await call("/decide", data, data[decision], decision).catch(() => null);
  sending.delete(data.request);

  // The first line says what was recorded. After a merge, the second says how it ended.
  const [first, ...more] = answer && answer.ok ? answer.text.split("\n") : [];
  const recorded = first === "recorded: " + decision;
  const result = recorded ? resultOf(decision, more.length > 0 ? more.join("\n") : undefined)
    : { kind: "problem", title: answer && !answer.ok && answer.status < 500 ? "Not recorded" : "Not known" };
  const text = !answer
    ? "The gate did not answer, so it may not have your answer. Check the connection and press again. Only one answer can count."
    : recorded ? [ENDED[decision], ...more].join(" ")
    : answer.ok ? "This page does not know what the gate's answer means, so the gate may not have yours. Press again. Only one answer can count."
    : answer.status === 409 ? "This press changed nothing: " + answer.text + "."
    // The gate records an answer before it merges, so an error can come after that.
    : answer.status >= 500 ? "The gate had a problem, so it is not known whether it has your answer. Press again. Only one answer can count. If this is a merge, you can also look at the pull request on GitHub. It said: " + answer.text + " (status " + answer.status + ")."
    : "NOT RECORDED: " + answer.text + " (status " + answer.status + ").";
  if (current !== data) {
    // The owner has opened another request, and this must not be lost.
    const item = document.createElement("li");
    item.textContent = "Your answer to the request that expires " + time(data.expires) + ": " + text;
    find("earlier").append(item);
  } else if (answer && answer.status === 409) {
    return show(data, text + " "); // it was answered before, or expired, or the setup is not active
  } else {
    say(text, result);
    find("buttons").hidden = recorded;
    find("again").hidden = !(recorded && result.again);
    wait();
  }
  if (!recorded || result.again) return;
  await end(data);
  // Only if nothing else is open, waits, is on its way, or is there to read.
  if (result.clear && current === data && sending.size + find("others").children.length + find("earlier").children.length === 0) {
    countDown().catch(keepOpen);
  }
}
find("approved").onclick = () => press("approved");
find("denied").onclick = () => press("denied");

// One button for each alert that waits, other than the one on the screen.
async function listOthers() {
  const others = (await alerts()).filter(({ data }) => !current || data.request !== current.request);
  find("others").replaceChildren(...others.map(({ data }) => {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = "Show the other request, which expires " + time(data.expires);
    button.onclick = () => show(data);
    return button;
  }));
  if (others.length > 0) keepOpen();
}

// After a reload, or if the page was opened without an alert.
async function look() {
  const waiting = await alerts();
  if (!current && waiting.length === 1) return show(waiting[0].data);
  if (!current) {
    if (waiting.length > 1) say("Several requests are waiting. Choose one, or tap its alert.");
    else say("There is no alert to show. If you see one on this phone, tap it. If it is gone, ask for a new request. A request without an answer never runs.", { title: "Nothing to answer" });
  }
  await listOthers();
}

// The service worker sends the data of an alert that was tapped, or says that a
// new alert is there. Only the gate's own service worker can send these.
navigator.serviceWorker.onmessage = ({ data }) => {
  if (data && data.request) show(data);
  else look();
};
look();
`;

export const APPROVE_FILES: Record<string, { type: string; body: string }> = {
  "/approve": { type: "text/html; charset=utf-8", body: PAGE },
  "/approve.css": { type: "text/css; charset=utf-8", body: STYLE },
  "/approve.js": { type: "text/javascript; charset=utf-8", body: SCRIPT },
};
