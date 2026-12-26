import { randomBytes } from "node:crypto";
import type { GateDatabase } from "./database.js";
import { makePushKey, type PushKey } from "./push.js";
import { hmac, sameHex } from "./sign.js";

// Where Chrome said to send alerts, and the keys to encrypt them with.
export interface Subscription {
  endpoint: string;
  p256dh: string;
  auth: string;
}

interface SetupRow extends Subscription {
  number: number;
  id: string;
  seal: string;
  created_at: number;
}

// The owner's one phone (ADR 0011). The newest setup is active if the gate made
// it with the secrets it has now. If not, no phone is active: an older setup is
// never used again.
export class PhoneSetups {
  constructor(
    private db: GateDatabase,
    private secrets: { webhookSecret: string; ownerCredential?: string },
    private now: () => number = Date.now,
  ) {}

  // Covers the whole row and both secrets. So a changed secret ends the setup,
  // and a row that someone else added is not valid. WEBHOOK_SECRET is the key,
  // so the database alone does not help to guess OWNER_CREDENTIAL.
  private seal(row: Omit<SetupRow, "seal">, ownerCredential: string): string {
    return hmac(this.secrets.webhookSecret,
      JSON.stringify(["phone setup row", ownerCredential, row.number, row.id, row.endpoint, row.p256dh, row.auth, row.created_at]));
  }

  active(): SetupRow | null {
    const { ownerCredential } = this.secrets;
    const [row] = this.db.all<SetupRow>("SELECT * FROM phone_setups ORDER BY number DESC LIMIT 1");
    return row && ownerCredential !== undefined && sameHex(row.seal, this.seal(row, ownerCredential)) ? row : null;
  }

  // Makes this phone the active one, and returns the one that was. The caller
  // must have checked OWNER_CREDENTIAL.
  add({ endpoint, p256dh, auth }: Subscription): SetupRow | null {
    const { ownerCredential } = this.secrets;
    if (ownerCredential === undefined) throw new Error("OWNER_CREDENTIAL is not set");
    return this.db.transaction(() => {
      const replaced = this.active();
      const [{ number }] = this.db.all<{ number: number }>("SELECT COALESCE(MAX(number), 0) + 1 AS number FROM phone_setups");
      const row = { number, id: randomBytes(8).toString("hex"), endpoint, p256dh, auth, created_at: this.now() };
      this.db.all("INSERT INTO phone_setups (number, id, endpoint, p256dh, auth, seal, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        number, row.id, endpoint, p256dh, auth, this.seal(row, ownerCredential), row.created_at);
      return replaced;
    });
  }

  // For the owner, newest first. Never the address or the keys.
  list(): { id: string; at: number; active: boolean }[] {
    const active = this.active()?.id;
    return this.db.all<Pick<SetupRow, "id" | "created_at">>("SELECT id, created_at FROM phone_setups ORDER BY number DESC")
      .map(({ id, created_at }) => ({ id, at: created_at, active: id === active }));
  }

  // Made the first time it is needed, and then never again. Two callers can
  // both get as far as making one, but only the first is saved, and both use it.
  async pushKey(): Promise<PushKey> {
    const saved = () => this.db.all<{ public_key: string; private_key: string }>("SELECT public_key, private_key FROM push_key")[0];
    if (!saved()) this.savePushKey(await makePushKey());
    const { public_key, private_key } = saved();
    return { publicKey: public_key, privateKey: private_key };
  }

  savePushKey({ publicKey, privateKey }: PushKey): void {
    this.db.all("INSERT INTO push_key (public_key, private_key, created_at) SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM push_key)",
      publicKey, privateKey, this.now());
  }
}
