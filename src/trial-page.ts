// The trial page, its script, and its service worker (ADR 0010). They are text
// inside the Worker, because a deploy uploads one file.

const PAGE = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Try an alert</title>
<h1>Try an alert</h1>
<p>Only go on if you typed this address yourself or opened your own bookmark. Never enter the secret on a page that a link opened.</p>
<p><label>OWNER_CREDENTIAL<br><input id="secret" type="password" autocomplete="off" autocapitalize="off" spellcheck="false"></label></p>
<p><button id="send" type="button">Send a test alert</button></p>
<p><button id="last" type="button">Show the last result</button></p>
<p id="host"></p>
<p id="status" role="status"></p>
<script src="/trial.js"></script>
</html>
`;

// The page makes a key, signs one token with it, and forgets it. The gate gets
// the token and the public half, never the private key.
const SCRIPT = String.raw`"use strict";
const find = (id) => document.getElementById(id);
const say = (text) => { find("status").textContent = text; };
const base64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)))
  .replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
const encode = (value) => base64url(new TextEncoder().encode(JSON.stringify(value)));

async function ask(path, secret, body) {
  const res = await fetch(path, {
    method: "POST",
    headers: { Authorization: "Bearer " + secret },
    body: body && JSON.stringify(body),
    redirect: "error",
  });
  const text = await res.text();
  if (!res.ok) throw Object.assign(new Error("The gate refused: " + text + " (status " + res.status + ")."), { refused: true });
  return JSON.parse(text);
}

async function subscribe() {
  await navigator.serviceWorker.register("/trial-worker.js", { scope: "/trial", updateViaCache: "none" });
  const { pushManager } = await navigator.serviceWorker.ready;
  // Chrome ties a subscription to its key, so an older one cannot be used again.
  const old = await pushManager.getSubscription();
  if (old) await old.unsubscribe();
  const { privateKey, publicKey } = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const key = await crypto.subtle.exportKey("raw", publicKey);
  const { endpoint } = await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  const { host, origin } = new URL(endpoint);
  find("host").textContent = "Push host: " + host;
  const unsigned = encode({ typ: "JWT", alg: "ES256" }) + "."
    + encode({ aud: origin, exp: Math.floor(Date.now() / 1000) + 3600, sub: location.origin });
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, new TextEncoder().encode(unsigned));
  return { endpoint, token: unsigned + "." + base64url(signature), key: base64url(key) };
}

// The phone may sleep while this waits. The gate sends the alert anyway, and
// this goes on asking when the phone wakes up.
async function showResult(secret) {
  for (;;) {
    try {
      const { waiting, message, at } = await ask("/trial/result", secret);
      say(message + (at ? " That was at " + new Date(at).toLocaleTimeString() + "." : ""));
      if (!waiting) return;
    } catch (err) {
      if (err.refused) throw err;
      say("Cannot reach the gate. Trying again.");
    }
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
}

const onTap = (id, work) => {
  const button = find(id);
  button.onclick = async () => {
    const secret = find("secret").value.trim();
    find("secret").value = "";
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
onTap("send", async (secret) => {
  if (await Notification.requestPermission() !== "granted") throw new Error("Notifications are not allowed for this page.");
  // Subscribing again would cancel an alert that still waits, so show that one.
  if (!(await ask("/trial/result", secret)).waiting) {
    say((await ask("/trial/send", secret, await subscribe())).message);
  }
  await showResult(secret);
});
onTap("last", showResult);
`;

// Shows a fixed text and never looks at what the push holds. It has no fetch
// handler, so it keeps no copy of any page, and a tap on the alert does nothing.
const SERVICE_WORKER = `"use strict";
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("push", (event) => {
  event.waitUntil(self.registration.showNotification("Test alert", {
    body: "This is only a test from your gate. There is nothing to approve.",
  }));
});
`;

const JAVASCRIPT = "text/javascript; charset=utf-8";
export const TRIAL_FILES: Record<string, { type: string; text: string }> = {
  "/trial": { type: "text/html; charset=utf-8", text: PAGE },
  "/trial.js": { type: JAVASCRIPT, text: SCRIPT },
  "/trial-worker.js": { type: JAVASCRIPT, text: SERVICE_WORKER },
};
