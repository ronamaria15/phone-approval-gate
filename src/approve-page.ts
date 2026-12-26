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
<p id="buttons"><button id="approved" type="button">Approve</button> <button id="denied" type="button">Deny</button></p>
</div>
<p id="status" role="status">Looking for the alert.</p>
<p><button id="again" type="button" hidden>Try again</button></p>
<div id="others"></div>
<ul id="earlier"></ul>
<script src="/approve.js"></script>
</html>
`;

// Long lines wrap, and what continues a line is indented, so that no part of a
// long line can look like a line of its own.
const STYLE = `body { font: 1.1rem/1.4 system-ui, sans-serif; margin: 1rem; max-width: 45rem; }
h2 { font-size: 1rem; margin-bottom: .3rem; }
.text { border: 1px solid; padding: .5rem; font-family: monospace; }
.text div { white-space: pre-wrap; overflow-wrap: anywhere; padding-left: 2em; text-indent: -2em; }
button { font: inherit; padding: .8rem 1.2rem; margin: .3rem 1rem .3rem 0; }
#approved { background: #0b6b2e; color: #fff; }
#denied { background: #a01818; color: #fff; }
button:disabled { opacity: .4; }
#status { font-weight: bold; }
[hidden] { display: none; }
`;

const SCRIPT = String.raw`"use strict";
const LIMIT_SECONDS = 30;
const find = (id) => document.getElementById(id);
const say = (text) => { find("status").textContent = text; };
const time = (at) => new Date(at).toLocaleString();

// The data of the alert whose request is on the screen. It holds the signatures,
// so it is only ever here and in the alert, never in an address or in storage.
let current = null;
const sending = new Set(); // the requests whose answers are on their way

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

// Puts one request on the screen. This decides nothing.
async function show(data, before = "") {
  if (sending.has(data.request)) return;
  current = data;
  find("request").hidden = true;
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
  const { status, action, summary, expires } = JSON.parse(answer.text);
  showText("action", action);
  showText("summary", summary);
  find("expires").textContent = "Expires: " + time(expires);
  find("buttons").hidden = status !== "pending";
  find("approved").disabled = find("denied").disabled = false;
  find("request").hidden = false;
  if (status === "pending") return say(before + "Nothing is decided until you press a button.");
  say(before + ENDED[status]);
  await end(data);
}

// The request has its answer or has expired, so its alert is not needed.
async function end(data) {
  await closeAlert(data.request);
  await listOthers();
}

async function press(decision) {
  const data = current;
  find("approved").disabled = find("denied").disabled = true;
  sending.add(data.request);
  say("Sending your answer.");
  const answer = await call("/decide", data, data[decision], decision).catch(() => null);
  sending.delete(data.request);

  const result = !answer
    ? "The gate did not answer, so it may not have your answer. Check the connection and press again. Only one answer can count."
    : answer.ok ? ENDED[decision]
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
    find("approved").disabled = find("denied").disabled = false;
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
