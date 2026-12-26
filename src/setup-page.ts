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
<h2>How requests reach you</h2>
<p id="channel">Enter the secret to see it.</p>
<p id="worker"></p>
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
  find("channel").textContent = answer.channel === "chrome"
    ? "Through Chrome, on the phone whose setup is active."
    : "Through ntfy. Setting up a phone does not change that. The setup guide says how to choose Chrome.";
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

// A phone that was set up before this version has an older alert script, which
// cannot show a request. Opening any of the gate's pages makes Chrome fetch the
// new one. This makes sure of it, and says so. The setup stays as it is.
(async () => {
  const registration = await navigator.serviceWorker.getRegistration("/");
  if (!registration) return; // this Chrome was never set up
  find("worker").textContent = "Checking the alert script on this phone.";
  await registration.update();
  const worker = registration.installing || registration.waiting || registration.active;
  const ready = () => { if (worker.state === "activated") find("worker").textContent = "The alert script on this phone is up to date."; };
  worker.onstatechange = ready;
  ready();
})().catch(() => { find("worker").textContent = "Could not check the alert script on this phone. Close this page and open it again."; });

const ARRIVED = "The test alert arrived on this phone.";
let expected = false; // whether this page has asked for a test alert
let arrived = false;
navigator.serviceWorker.onmessage = ({ data }) => {
  if (!expected || data !== "alert arrived") return;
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

// Shows the alerts. An empty push means that a phone was set up, and the phone
// that was replaced gets the same one. An encrypted push means that a request is
// waiting (ADR 0012). Its text says nothing about the request, and the data,
// with the signatures, stays inside the alert. Tapping the alert hands the data
// to the page. The alert stays until the page closes it, so that the page can
// get the data again. No fetch handler, so it keeps no copy of any page.
//
// Keep the name of this file and its scope. Another one would need a new setup.
const SERVICE_WORKER = `"use strict";
const pages = () => self.clients.matchAll({ type: "window", includeUncontrolled: true });
const isApprovePage = (page) => new URL(page.url).pathname === "/approve";

self.addEventListener("install", () => self.skipWaiting());

self.addEventListener("push", (event) => {
  event.waitUntil((async () => {
    if (event.data) {
      const data = event.data.json();
      await self.registration.showNotification("A request is waiting for you", {
        body: "Tap to read all of it, and then approve or deny. It expires at " + new Date(data.expires).toLocaleString() + ".",
        tag: data.request,
        data,
      });
      (await pages()).filter(isApprovePage).forEach((page) => page.postMessage("look again"));
      return;
    }
    await self.registration.showNotification("A phone was set up for your gate", {
      body: "If this was not you, stop the gate now. The setup guide says how. There is nothing to approve here.",
    });
    (await pages()).forEach((page) => page.postMessage("alert arrived"));
  })());
});

self.addEventListener("notificationclick", (event) => {
  const { data } = event.notification;
  if (!data) return; // the one about a setup has nothing to open
  event.waitUntil((async () => {
    const open = (await pages()).find(isApprovePage);
    const page = open || await self.clients.openWindow("/approve");
    // Chrome keeps the message until a new page listens. If there is no page to
    // send it to, the page finds the alert by itself.
    if (page) page.postMessage(data);
    if (open) await open.focus();
  })());
});
`;

// Chrome installs a page that has a name, a start address, a display mode, and
// an icon. The scope is the whole gate, so that the approval page belongs to the
// same installed app.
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
