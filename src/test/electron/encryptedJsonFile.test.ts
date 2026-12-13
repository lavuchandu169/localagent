import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { loadEncryptedJson, saveEncryptedJson } from "../../electron/encryptedJsonFile.js";
import type { StorageCrypto } from "../../electron/googleAuth.js";

let failures = 0;
function check(name: string, cond: boolean) {
  if (cond) console.log(`  ok - ${name}`);
  else {
    failures++;
    console.error(`  FAIL - ${name}`);
  }
}

const goodCrypto: StorageCrypto = {
  encrypt: (t) => Buffer.from(t, "utf-8").toString("base64"),
  decrypt: (t) => Buffer.from(t, "base64").toString("utf-8"),
};
/** Models a Keychain "Deny": the key is gone, so every decrypt throws. */
const deniedCrypto: StorageCrypto = {
  encrypt: goodCrypto.encrypt,
  decrypt: () => {
    throw new Error("Keychain access denied");
  },
};

async function exists(p: string): Promise<boolean> {
  return fs.access(p).then(() => true, () => false);
}

console.log("encryptedJsonFile safeguards:");

async function run() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-encjson-test-"));
  const parse = (x: unknown) => x as { apiKey: string | null };
  const empty = { apiKey: null };

  // A first save, and a save over a readable file, make no copy.
  const f1 = path.join(dir, "a.json");
  await saveEncryptedJson(f1, { apiKey: "sk-1" }, goodCrypto);
  await saveEncryptedJson(f1, { apiKey: "sk-2" }, goodCrypto);
  check("no copy for a new or readable file", !(await exists(`${f1}.unreadable.bak`)));

  // Keychain denied: the load falls back, and the file stays untouched.
  const before = await fs.readFile(f1, "utf-8");
  const loaded = await loadEncryptedJson(f1, deniedCrypto, parse, empty);
  check("denied decrypt gives the empty fallback", loaded.apiKey === null);
  check("a load never changes the file", (await fs.readFile(f1, "utf-8")) === before);

  // A save in that state keeps the old keys in a copy before it overwrites.
  await saveEncryptedJson(f1, { apiKey: null }, deniedCrypto);
  const bak = `${f1}.unreadable.bak`;
  check("a copy of the unreadable file exists", await exists(bak));
  check("the copy holds the original bytes", (await fs.readFile(bak, "utf-8")) === before);
  // Windows has no Unix file modes, so only check this where they exist.
  check("the copy is owner-only (0600)", process.platform === "win32" || ((await fs.stat(bak)).mode & 0o777) === 0o600);
  const restored = await loadEncryptedJson(bak, goodCrypto, parse, empty);
  check("the copy still decrypts with the right key", restored.apiKey === "sk-2");

  // A second unreadable save never replaces the first copy.
  await fs.writeFile(f1, "garbage-not-json", "utf-8");
  await saveEncryptedJson(f1, { apiKey: "sk-3" }, goodCrypto);
  check("an earlier copy is never replaced", (await fs.readFile(bak, "utf-8")) === before);

  // A corrupt file (not just a denied key) is also kept.
  const f2 = path.join(dir, "b.json");
  await fs.writeFile(f2, "%%%not base64 json%%%", "utf-8");
  await saveEncryptedJson(f2, { apiKey: "sk-4" }, goodCrypto);
  check("a corrupt file is kept before overwrite", (await fs.readFile(`${f2}.unreadable.bak`, "utf-8")) === "%%%not base64 json%%%");

  // No crypto (dev run): no copy logic at all.
  const f3 = path.join(dir, "c.json");
  await fs.writeFile(f3, "garbage", "utf-8");
  await saveEncryptedJson(f3, { apiKey: "x" });
  check("no copy when encryption is off", !(await exists(`${f3}.unreadable.bak`)));

  await fs.rm(dir, { recursive: true, force: true });
  if (failures > 0) {
    console.error(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log("\nAll encryptedJsonFile checks passed");
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
