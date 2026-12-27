// The page that shows one request and takes the answer (ADR 0012). It is text
// inside the Worker, like the setup page.

const PAGE = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Phone gate: approve or deny</title>
<link rel="stylesheet" href="/approve.css">
<link rel="icon" href="/setup-icon-192.png">
<h1>Approve or deny</h1>
<div id="request" hidden>
<h2>Exactly what you would approve</h2>
<div id="action" class="text"></div>
<h2>The agent's own words, which may be wrong</h2>
<div id="summary" class="text"></div>
<p id="expires"></p>
<div id="buttons">
<p><button id="approved" type="button" disabled>Approve</button> <button id="denied" type="button" disabled>Deny</button></p>
<p>The buttons work after this page has been in front for one second. If they stay grey, tap this text.</p>
</div>
</div>
<p id="status" role="status">Looking for the alert.</p>
<p><button id="again" type="button" hidden>Try again</button></p>
<div id="others"></div>
<ul id="earlier"></ul>
<script src="/approve.js"></script>
</html>
`;

// Long lines wrap, and what continues a line is indented, so that no part of a
// long line can look like a line of its own. Spaces at the end of a line wrap too,
// so that a long run of them cannot be missed.
const STYLE = `body { font: 1.1rem/1.4 system-ui, sans-serif; margin: 1rem; max-width: 45rem; }
h2 { font-size: 1rem; margin-bottom: .3rem; }
.text { border: 1px solid; padding: .5rem; font-family: monospace; }
.text div { white-space: break-spaces; overflow-wrap: anywhere; padding-left: 2em; text-indent: -2em; }
button { font: inherit; padding: .8rem 1.2rem; margin: .3rem 1rem .3rem 0; }
#approved { background: #0b6b2e; color: #fff; }
#denied { background: #a01818; color: #fff; }
button:disabled { opacity: .4; }
#status { font-weight: bold; }
[hidden] { display: none; }
`;

const SCRIPT = String.raw`"use strict";
const LIMIT_SECONDS = 30;
const WAIT_MS = 1000;
const find = (id) => document.getElementById(id);
const say = (text) => { find("status").textContent = text; };
const time = (at) => new Date(at).toLocaleString();

// The data of the alert whose request is on the screen. It holds the signatures,
// so it is only ever here and in the alert, never in an address or in storage.
let current = null;
const sending = new Set(); // the requests whose answers are on their way
let expiresAt = 0; // when the request on the screen expires, by this phone's clock
let ready, expiry; // timers

const ENDED = {
  approved: "Recorded: APPROVED.",
  denied: "Recorded: DENIED. It will not run.",
  expired: "It expired without an answer, so it will not run.",
};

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
  find("again").onclick = () => show(data);
  say(before + "Loading the request.");
  listOthers();
  const answer = await call("/approve/show", data, data.view).catch(() => null);
  if (current !== data) return; // the owner has opened another one
  if (!answer || !answer.ok) {
    find("again").hidden = false;
    return say(before + (answer
      ? "The gate refused to show the request: " + answer.text + " (status " + answer.status + ")."
      : "The gate did not answer. Check the connection and try again."));
  }
  const { status, action, summary, expires, now, merge, running } = JSON.parse(answer.text);
  expiresAt = Date.now() + expires - now; // the phone's clock may be wrong
  showText("action", action);
  showText("summary", summary);
  find("expires").textContent = "Expires: " + time(expires);
  find("buttons").hidden = status !== "pending";
  find("request").hidden = false;
  wait();
  if (status === "pending") return say(before + "Nothing is decided until you press a button.");
  say(before + ENDED[status] + (merge ? " " + merge : ""));
  find("again").hidden = !running;
  if (!running) await end(data);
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
  wait();
  say("Sending your answer. If it starts a merge, this can take half a minute.");
  const answer = await call("/decide", data, data[decision], decision).catch(() => null);
  sending.delete(data.request);

  const result = !answer
    ? "The gate did not answer, so it may not have your answer. Check the connection and press again. Only one answer can count."
    // After a merge, the second line says how it ended.
    : answer.ok ? [ENDED[decision], ...answer.text.split("\n").slice(1)].join(" ")
    : answer.status === 409 ? "This press changed nothing: " + answer.text + "."
    : "NOT RECORDED: " + answer.text + " (status " + answer.status + ").";
  if (current !== data) {
    // The owner has opened another request, and this must not be lost.
    const item = document.createElement("li");
    item.textContent = "Your answer to the request that expires " + time(data.expires) + ": " + result;
    find("earlier").append(item);
  } else if (answer && answer.status === 409) {
    return show(data, result + " "); // it was answered before, or expired, or the setup is not active
  } else {
    say(result);
    find("buttons").hidden = Boolean(answer && answer.ok);
    wait();
  }
  if (answer && answer.ok) await end(data);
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
}

// After a reload, or if the page was opened without an alert.
async function look() {
  const waiting = await alerts();
  if (!current && waiting.length === 1) return show(waiting[0].data);
  if (!current) {
    say(waiting.length > 1
      ? "Several requests are waiting. Choose one, or tap its alert."
      : "There is no alert to show. If you see one on this phone, tap it. If it is gone, ask for a new request. A request without an answer never runs.");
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
