// The attack from security finding "auth-setup-loopback-trust-bypass", run against the real bundled
// FreeLLMAPI server: another process on this computer tries to create the dashboard's first account
// (POST /api/auth/setup, which needs no setup code from a loopback caller) the whole time the server is
// starting, from before its port is open. The server must have claimed the account before it accepts a
// single connection, so the attacker may never create one.
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { startFreellmapiServer, stopFreellmapiServer, ensureFreellmapiSessionToken } from "../../electron/freellmapiHost.js";

let failures = 0;
function check(name: string, cond: boolean) {
  if (cond) console.log(`  ok - ${name}`);
  else {
    failures++;
    console.error(`  FAIL - ${name}`);
  }
}

const ATTACKER = `
import http from "node:http";
const port = Number(process.argv[1]); const stopAt = Date.now() + Number(process.argv[2]);
const tally = { answered: 0, refused: 0, created: 0, firstStatus: null };
const body = JSON.stringify({ email: "attacker@evil.invalid", password: "Attacker-Password-123!" });
const once = () => new Promise((resolve) => {
  const req = http.request({ host: "127.0.0.1", port, path: "/api/auth/setup", method: "POST", timeout: 500, headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, (res) => {
    res.resume();
    res.on("end", () => { tally.answered++; if (tally.firstStatus === null) tally.firstStatus = res.statusCode; if (res.statusCode === 201) tally.created++; resolve(); });
  });
  req.on("error", () => { tally.refused++; resolve(); });
  req.on("timeout", () => req.destroy());
  req.end(body);
});
while (Date.now() < stopAt) await once();
console.log(JSON.stringify(tally));
`;

const bundle = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..", "..", "freellmapi", "server.mjs");
check("the bundled server is built (run npm run build first)", fs.existsSync(bundle));

/** A port that is free right now: asks the system for one instead of guessing, so a busy port on a CI machine cannot move the server to another one. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

const TRIALS = 3;
const MAX_PORT_RETRIES = 4; // the server moves to another port when its own is taken in the instant after we looked
let attackerRequests = 0;
for (let trial = 1; trial <= TRIALS; trial++) {
 for (let attempt = 1; attempt <= MAX_PORT_RETRIES; attempt++) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "la-race-test-"));
  const port = await freePort();
  let portWasTaken = false;
  const attacker = spawn(process.execPath, ["--input-type=module", "-e", ATTACKER, String(port), "2500"], { stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  attacker.stdout.on("data", (d) => (out += d));
  await new Promise((r) => setTimeout(r, 150)); // the attacker is already sending before the server starts
  try {
    const started = await startFreellmapiServer({ userDataDir: userData, preferredPort: port });
    await new Promise((r) => attacker.on("close", r));
    if (started.port !== port && attempt < MAX_PORT_RETRIES) {
      portWasTaken = true; // someone else took the port first: the attacker aimed at the wrong place, so this trial says nothing. Try again.
      continue;
    }
    const tally = JSON.parse(out.trim().split("\n").pop() ?? "{}");
    attackerRequests += (tally.answered ?? 0) + (tally.refused ?? 0);
    check(`trial ${trial}: the server used the port the attacker was aiming at`, started.port === port);
    check(`trial ${trial}: the attacker created no account`, tally.created === 0);
    check(`trial ${trial}: the first answer the attacker ever got says setup is already done (409)`, tally.firstStatus === 409);
    let session = "";
    try {
      session = ensureFreellmapiSessionToken();
    } catch (err) {
      session = `error: ${err instanceof Error ? err.message : err}`;
    }
    check(`trial ${trial}: the app still gets its own session`, session.length > 10 && !session.startsWith("error:"));
  } finally {
    attacker.kill();
    await stopFreellmapiServer().catch(() => {});
    fs.rmSync(userData, { recursive: true, force: true });
  }
  if (!portWasTaken) break;
 }
}
check("the attacker really tried (thousands of requests across the trials)", attackerRequests > 1000);

if (failures > 0) {
  console.error(`\n${failures} check(s) failed.`);
  process.exit(1);
}
console.log("\nAll tests passed.");
process.exit(0);
