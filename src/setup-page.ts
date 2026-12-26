// The setup page, its script, its service worker, and what Chrome needs to
// install it (ADR 0011). They are text inside the Worker, because a deploy
// uploads one file.

const PAGE = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Phone gate setup</title>
<link rel="manifest" href="/setup.webmanifest">
<link rel="icon" href="/setup-icon-192.png">
<h1>Set up this phone</h1>
<p><strong>Only go on if you opened this page from your own Home screen icon or bookmark. Never from a link, not even one in a chat with Claude.</strong> Whoever gets this secret can approve in your place.</p>
<p><label>OWNER_CREDENTIAL<br><input id="secret" type="password" autocomplete="off" autocapitalize="off" spellcheck="false"></label></p>
<p><button id="set-up" type="button">Set up this phone</button></p>
<p><button id="list" type="button">Only show the setups</button></p>
<p id="host"></p>
<p id="status" role="status"></p>
<p id="alert" role="status"></p>
<h2>Every setup, newest first</h2>
<p>Enter the secret to see them. If there is one you did not make, someone else has your secret. Stop the gate, as the setup guide says.</p>
<ul id="setups"></ul>
<p>Requests still reach you through ntfy. Setting up this phone does not change that yet.</p>
<script src="/setup.js"></script>
</html>
`;

const SCRIPT = String.raw`"use strict";
const LIMIT_SECONDS = 30;
const find = (id) => document.getElementById(id);
const say = (text) => { find("status").textContent = text; };
const time = (at) => new Date(at).toLocaleString();

// Some calls never end when the phone cannot reach the other side.
async function within(work, tooLate) {
  let timer;
  const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(tooLate)), LIMIT_SECONDS * 1000); });
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}

async function call(path, secret, body) {
  const res = await fetch(path, {
    method: "POST",
    headers: { Authorization: "Bearer " + secret },
    body: body && JSON.stringify(body),
    redirect: "error",
  });
  const text = await res.text();
  if (!res.ok) throw new Error("The gate refused: " + text + " (status " + res.status + ").");
  return JSON.parse(text);
}

// Every answer has the whole list, so the page always shows the newest one.
async function ask(path, secret, body) {
  const answer = await within(call(path, secret, body),
    "The gate did not answer within " + LIMIT_SECONDS + " seconds. Check the connection, then show the setups to see whether anything changed.");
  find("setups").replaceChildren(...answer.setups.map(({ id, at, active }) => {
    const item = document.createElement("li");
    item.textContent = (active ? "ACTIVE: " : "not active: ") + time(at) + " (" + id + ")";
    return item;
  }));
  return answer;
}

async function subscribe(applicationServerKey) {
  // The trial page left its own service worker behind, with a subscription.
  for (const other of await navigator.serviceWorker.getRegistrations()) {
    if (other.scope !== location.origin + "/") await other.unregister();
  }
  await navigator.serviceWorker.register("/setup-worker.js", { scope: "/", updateViaCache: "none" });
  const { pushManager } = await navigator.serviceWorker.ready;
  // Always a new one: the reason to set up again may be that the old one died.
  const old = await pushManager.getSubscription();
  if (old) await old.unsubscribe();
  const { endpoint, keys } = (await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey })).toJSON();
  return { endpoint, keys };
}

const ARRIVED = "The test alert arrived on this phone.";
let expected = false; // whether this page has asked for a test alert
let arrived = false;
navigator.serviceWorker.onmessage = () => {
  if (!expected) return;
  arrived = true;
  find("alert").textContent = ARRIVED;
};

const onTap = (id, work) => {
  const button = find(id);
  button.onclick = async () => {
    const secret = find("secret").value.trim();
    find("secret").value = "";
    find("host").textContent = "";
    find("alert").textContent = "";
    button.disabled = true;
    say("Working.");
    try {
      // The gate's rule for a secret. Some other characters cannot be sent at all.
      if (!/^[\x21-\x7e]+$/.test(secret)) {
        throw new Error("The secret is empty, or has a character that no secret has, such as a space or a curly quote. Paste it again.");
      }
      await work(secret);
    } catch (err) {
      say(err.message);
    }
    button.disabled = false;
  };
};

onTap("list", async (secret) => {
  await ask("/setup/list", secret);
  say("The list below is up to date.");
});

onTap("set-up", async (secret) => {
  if (await Notification.requestPermission() !== "granted") throw new Error("Notifications are not allowed for this page.");
  // Asked first, so that a wrong secret does not cost this phone its alerts.
  const { publicKey } = await ask("/setup/list", secret);
  const subscription = await within(subscribe(publicKey), "no answer within " + LIMIT_SECONDS + " seconds").catch((err) => {
    throw new Error("Chrome could not register this phone with Google (" + err.message
      + "). Check the connection and try again. This phone may get no alerts until a setup succeeds.");
  });
  find("host").textContent = "Push host: " + new URL(subscription.endpoint).host;
  expected = true;
  arrived = false;
  const { replaced, alert } = await ask("/setup/save", secret, subscription);
  say("This phone is set up. " + (replaced
    ? "It replaced the setup of " + time(replaced.at) + ". If you did not make that one, someone else has your secret. Stop the gate, as the setup guide says."
    : "No phone was active before."));
  find("alert").textContent = arrived ? ARRIVED : alert;
});
`;

// Shows a fixed text and never looks at what the push holds. It has no fetch
// handler, so it keeps no copy of any page, and a tap on the alert does nothing.
// The phone that was replaced gets the same alert as the new one.
const SERVICE_WORKER = `"use strict";
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("push", (event) => {
  event.waitUntil((async () => {
    await self.registration.showNotification("A phone was set up for your gate", {
      body: "If this was not you, stop the gate now. The setup guide says how. There is nothing to approve here.",
    });
    const pages = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    pages.forEach((page) => page.postMessage("alert arrived"));
  })());
});
`;

// Chrome installs a page that has a name, a start address, a display mode, and
// an icon. The scope is the whole gate, so that the approval page of task 2.5e
// belongs to the same installed app.
const MANIFEST = JSON.stringify({
  id: "/setup",
  name: "Phone gate",
  short_name: "Phone gate",
  start_url: "/setup",
  scope: "/",
  display: "standalone",
  icons: [192, 512].map((size) => ({ src: `/setup-icon-${size}.png`, sizes: `${size}x${size}`, type: "image/png" })),
});

// A white lock on blue, as PNG files.
const ICON_192 = "iVBORw0KGgoAAAANSUhEUgAAAMAAAADAAQMAAABoEv5EAAAABlBMVEUfOl////8vppBAAAAAs0lEQVR42u3Uuw3DIBgEYCMKSkZgFEaD0TwKI1C6iHzWkTJHgeQ8pPxX8lnAYexts1gsln9IfuhxB1QJEeh6JkDPBQCTJfQinrALCIQmIBGOFcgEtd+Cs+CUNXYvi3BQgeP8WTT03FESDT2PNgoIbB1E9cCHvYTKHTTx/gZ0AaPMLTDOr7xCesJh8EkYd13dd4N3w5Em0MIE+JO5Caq7DdYXnxbscfWsDOyL+j5YLBbLr+cCZ3VcP29+floAAAAASUVORK5CYII=";
const ICON_512 = "iVBORw0KGgoAAAANSUhEUgAAAgAAAAIAAQMAAADOtka5AAAABlBMVEUfOl////8vppBAAAAB+UlEQVR42u2aQW7CMBBFibpgyRE4CkeLj5aj+AheemHZVWnTeApIzR9EoH1vVRZ5xZ4/Ewl7twMAAAAAAAAAAAAAAAAAAACAp6c13/On1orn+X1rrUWHYPwQVP35t3ZmkgWHT0HyrcCxhqF9ETw18NThOAuybwv0TWjfuFKgJ2G/CKJvD9VdPC2C4iuCWIahdQRfEbQy7HtB1HtZ7+hjL8i+Kmp1HHtBdbWS1k6DFQRfDJQg7K0g+mKgBMEtOFpBVnM0l7OIOUrzWqooCHMgqhbEsixGC2Ja6hEkwbRkMkhJ7lYzKYLa7eektELuMhWVJKfLv9cJYvdtktIKoatIVgR9qLLQS7WPdREE5eqHFb2U+/XULQSpr2kVujmaWAqCyTTGgwWDGQHD+oEw2P+5geDNFm5cPVHuIii2M6bVE+2HIK4WZDsdXlGQ7IhdJzhcCtLjBfHmihD8+s022d7KCBAgQIAAAQIECDYVnNoNCgIECBAgQIAAAYLnEKSDUxAGn6CaQ3xBkM35sSBI5gRbEERzCC8IJnMNQBAEcxFhC8HO3KXYQHA+pxlfWlCufETw/wR/IMrbzwP/SHNPZbfA/WJxv9qKdNPynq/3Zu7oIUCAAAECBAieQMBvKAgQIECAAAECBAjuJgAAAAAAAAAAAAAAAAAAAABYwzvuEynMrGJzDQAAAABJRU5ErkJggg==";

const JAVASCRIPT = "text/javascript; charset=utf-8";
const png = (base64: string) => ({ type: "image/png", body: new Uint8Array(Buffer.from(base64, "base64")) });
export const SETUP_FILES: Record<string, { type: string; body: string | Uint8Array<ArrayBuffer> }> = {
  "/setup": { type: "text/html; charset=utf-8", body: PAGE },
  "/setup.js": { type: JAVASCRIPT, body: SCRIPT },
  "/setup-worker.js": { type: JAVASCRIPT, body: SERVICE_WORKER },
  "/setup.webmanifest": { type: "application/manifest+json", body: MANIFEST },
  "/setup-icon-192.png": png(ICON_192),
  "/setup-icon-512.png": png(ICON_512),
};
