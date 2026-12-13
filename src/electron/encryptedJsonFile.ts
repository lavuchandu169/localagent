import fs from "node:fs/promises";
import type { StorageCrypto } from "./googleAuth.js";

/**
 * Readability finding (code-review-and-quality pass): every one of this
 * app's settings files (Anthropic/OpenAI/Gemini API keys, Google/GitHub
 * OAuth credentials, the MCP server list) independently re-implemented
 * this exact read-decrypt-parse-or-fallback skeleton, differing only in
 * how the parsed JSON becomes their own typed shape. `parse` runs inside
 * the same try/catch as the read/decrypt/JSON.parse — any throw from a
 * malformed shape (e.g. indexing into a parsed `null`) falls through to
 * `fallback` exactly like every file's own `catch { return fallback; }`
 * already did, so `parse` doesn't need its own defensive null-check.
 */
export async function loadEncryptedJson<T>(
  settingsFilePath: string,
  storageCrypto: StorageCrypto | undefined,
  parse: (parsed: unknown) => T,
  fallback: T
): Promise<T> {
  try {
    const raw = await fs.readFile(settingsFilePath, "utf-8");
    const json = storageCrypto ? storageCrypto.decrypt(raw) : raw;
    const parsed = JSON.parse(json) as unknown;
    return parse(parsed);
  } catch {
    return fallback;
  }
}

/**
 * Keeps a copy of a settings file that exists but cannot be read back.
 * After a signing-identity change, macOS can refuse the Keychain key
 * ("Deny" on the prompt), so decrypt throws and the loaders return the
 * empty fallback. A later save would then overwrite the user's saved keys
 * with that empty value. This copies the old file to `<file>.unreadable.bak`
 * (mode 0600) first, and never replaces an earlier copy. A missing file and
 * a readable file need no copy.
 */
async function keepUnreadableFile(settingsFilePath: string, storageCrypto: StorageCrypto): Promise<void> {
  let raw: string;
  try {
    raw = await fs.readFile(settingsFilePath, "utf-8");
  } catch {
    return;
  }
  try {
    JSON.parse(storageCrypto.decrypt(raw));
    return;
  } catch {
    // Fall through: the file exists but its content cannot be read back.
  }
  try {
    await fs.writeFile(`${settingsFilePath}.unreadable.bak`, raw, { encoding: "utf-8", mode: 0o600, flag: "wx" });
  } catch {
    // A copy already exists, or the copy failed. Never block the save for it.
  }
}

/** Same mode (0600 — owner-only) and encrypt-if-available convention as
 * loadEncryptedJson's read side; see that function's doc comment. */
export async function saveEncryptedJson(settingsFilePath: string, data: unknown, storageCrypto?: StorageCrypto): Promise<void> {
  if (storageCrypto) {
    await keepUnreadableFile(settingsFilePath, storageCrypto);
  }
  const json = JSON.stringify(data, null, 2);
  const toWrite = storageCrypto ? storageCrypto.encrypt(json) : json;
  await fs.writeFile(settingsFilePath, toWrite, { encoding: "utf-8", mode: 0o600 });
}
