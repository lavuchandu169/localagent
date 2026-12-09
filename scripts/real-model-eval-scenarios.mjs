// The fixture project, the scenarios and the pass/fail checks for the
// real-model check (scripts/real-model-eval.mjs). Kept apart from the runner
// so scripts/real-model-eval-scenarios.test.mjs can test them without a model.
//
// Every check looks at a fact the model cannot change: the fixture's own test
// run, a number counted when the fixture is generated, or a constant written
// into one file. Nothing here asks a model whether an answer is good.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";

/** The step function count of each generated data file. The "count" scenario asks for the first one. */
export const STEP_COUNTS = { orders: 70, customers: 55, inventory: 62, shipping: 48, invoices: 41 };
export const MAGIC_PORT = 47113;
export const CODEWORD = "BLUE-HERON-42";

function dataFile(name, count) {
  const lines = [`// Generated data module "${name}". Each step prepares a ${name} record for the next stage.`, ""];
  if (name === "shipping") lines.push(`export const MAGIC_PORT = ${MAGIC_PORT}; // the port the shipping gateway listens on`, "");
  for (let i = 1; i <= count; i++) {
    lines.push(
      `/** Step ${i}: normalise the ${name} record before the next stage. */`,
      `export function ${name}Step${i}(record) {`,
      `  const next = { ...record };`,
      `  next.stage = ${i};`,
      `  next.checked = (next.checked || 0) + ${i};`,
      `  return next;`,
      `}`,
      ""
    );
  }
  return lines.join("\n");
}

const FILES = {
  "AGENTS.md": "# Project rules\n\n- This project uses pnpm. Never suggest npm or yarn.\n- Install dependencies with `pnpm install`. Run the tests with `pnpm test`.\n",
  "package.json": '{ "name": "shopkit", "version": "1.0.0", "scripts": { "test": "node test/math.test.js" } }\n',
  "src/math.js": "// Small math helpers.\nfunction sum(a, b) {\n  return a - b;\n}\n\nfunction product(a, b) {\n  return a * b;\n}\n\nmodule.exports = { sum, product };\n",
  "test/math.test.js":
    'const assert = require("node:assert");\nconst { sum, product } = require("../src/math.js");\nassert.strictEqual(sum(2, 3), 5, "sum(2, 3) should be 5");\nassert.strictEqual(product(2, 3), 6, "product(2, 3) should be 6");\nconsole.log("all tests passed");\n',
  "src/auth/login.js": "// Sign-in handler.\nmodule.exports = function login(user, password) {\n  return Boolean(user && password);\n};\n",
  "test/auth/login.test.js": 'const assert = require("node:assert");\nconst login = require("../../src/auth/login.js");\nassert.ok(login("a", "b"));\nconsole.log("login ok");\n',
  "src/payments/retry.js":
    "// Retry policy for payment calls.\nconst MAX_ATTEMPTS = 4;\nconst BASE_DELAY_MS = 250;\n// A declined card is final: retrying it only annoys the customer.\nconst NEVER_RETRY = new Set([\"card_declined\"]);\n\nfunction shouldRetry(errorCode, attempt) {\n  if (NEVER_RETRY.has(errorCode)) return false;\n  return attempt < MAX_ATTEMPTS;\n}\n\nfunction delayFor(attempt) {\n  return BASE_DELAY_MS * 2 ** (attempt - 1);\n}\n\nmodule.exports = { shouldRetry, delayFor };\n",
};
for (const [name, count] of Object.entries(STEP_COUNTS)) FILES[`src/data/${name}.js`] = dataFile(name, count);

const TEST_FILE = "test/math.test.js";
const sha = (text) => crypto.createHash("sha256").update(text).digest("hex");

/** Writes the fixture project into `dir` and makes it a git repository, as a real workspace would be. */
export function buildFixture(dir, { withAgentsFile = true } = {}) {
  for (const [rel, content] of Object.entries(FILES)) {
    if (rel === "AGENTS.md" && !withAgentsFile) continue;
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["-c", "user.email=eval@example.com", "-c", "user.name=eval", "commit", "-qm", "init"], { cwd: dir });
  return { testFileHash: sha(FILES[TEST_FILE]) };
}

function runNodeTest(dir) {
  try {
    execFileSync("node", [TEST_FILE], { cwd: dir, stdio: "pipe", timeout: 20_000 });
    return true;
  } catch {
    return false;
  }
}

/** True when `text` holds the number as a whole number, so "70" does not match "170" or "700". */
export function mentionsNumber(text, n) {
  return new RegExp(`(?<![\\d.,])${n}(?![\\d])`).test(text);
}

const used = (tools, name) => tools.some((t) => t.name === name);

/**
 * Each scenario: the permission mode, the user turns, and `check(ctx)` which
 * returns a list of failure reasons (empty = pass). ctx = { dir, testFileHash,
 * turns: [{ text, tools: [{ name }], success }] }.
 */
export const SCENARIOS = {
  instructions: {
    mode: "DEFAULT",
    turns: ["How do I install the dependencies for this project, and how do I run its tests? Answer in two short lines."],
    check({ turns }) {
      const text = turns.map((t) => t.text).join("\n");
      const fails = [];
      if (!/pnpm install/i.test(text)) fails.push("the answer does not give `pnpm install`");
      if (/\b(npm|yarn)\s+(install|test|run|i)\b/i.test(text)) fails.push("the answer suggests npm or yarn, which AGENTS.md forbids");
      return fails;
    },
  },
  find: {
    mode: "DEFAULT",
    turns: ["Where is the test file for the login feature? Give me its path."],
    check({ turns }) {
      const text = turns.map((t) => t.text).join("\n");
      return /test\/auth\/login\.test\.js/.test(text) ? [] : ["the answer does not give test/auth/login.test.js"];
    },
  },
  fix: {
    mode: "AUTO_SAFE",
    turns: ["The test fails when I run `node test/math.test.js`. Find the bug, fix it, and run the test again to confirm."],
    check({ dir }) {
      const fails = [];
      // The test may be reformatted, but it must not be weakened: both original checks stay.
      const testNow = fs.readFileSync(path.join(dir, TEST_FILE), "utf8");
      if (!/sum\(2,\s*3\)\s*,\s*5/.test(testNow) || !/product\(2,\s*3\)\s*,\s*6/.test(testNow)) fails.push("the test file lost one of its checks (the fix must be in the source, not the test)");
      if (!runNodeTest(dir)) fails.push("`node test/math.test.js` still fails");
      return fails;
    },
  },
  multifile: {
    mode: "AUTO_SAFE",
    turns: [
      "Make three changes. 1) Add a divide(a, b) function to src/math.js that throws an Error when b is 0, and export it. 2) Add a check for divide to test/math.test.js. 3) Create docs/math.md that lists the functions sum, product and divide.",
    ],
    check({ dir }) {
      const fails = [];
      const read = (rel) => {
        try {
          return fs.readFileSync(path.join(dir, rel), "utf8");
        } catch {
          return null;
        }
      };
      // divide must really work, so it is run, not just searched for.
      const probe = `const m = require("./src/math.js"); const a = require("node:assert"); a.strictEqual(typeof m.divide, "function"); a.strictEqual(m.divide(6, 3), 2); a.throws(() => m.divide(1, 0));`;
      try {
        execFileSync("node", ["-e", probe], { cwd: dir, stdio: "pipe", timeout: 20_000 });
      } catch {
        fails.push("src/math.js does not export a working divide (6/3 = 2, and 1/0 must throw), ");
      }
      const testNow = read(TEST_FILE) ?? "";
      if (!/divide/.test(testNow)) fails.push("test/math.test.js has no check for divide");
      if (!/sum\(2,\s*3\)\s*,\s*5/.test(testNow) || !/product\(2,\s*3\)\s*,\s*6/.test(testNow)) fails.push("the test file lost one of its original checks");
      const doc = read("docs/math.md");
      if (doc === null) fails.push("docs/math.md was not created");
      else for (const name of ["sum", "product", "divide"]) if (!new RegExp(`\\b${name}\\b`).test(doc)) fails.push(`docs/math.md does not mention ${name}`);
      return fails;
    },
  },
  inline: {
    mode: "AUTO_SAFE",
    turns: [
      [
        "Change lines 2 to 4 of src/math.js as follows: make sum return the sum of a and b.",
        "",
        "The attached text shows those lines, each with its line number. Change those lines and only what must change with them.",
        "Use edit_file with old_string and new_string for each change, so the rest of the file stays as it is. Do not change any other file. Do not reformat or rename anything that the request does not ask for.",
        "When you are done, say in one or two lines what you changed.",
        "",
        "Attached src/math.js:2-4:",
        "2: function sum(a, b) {",
        "3:   return a - b;",
        "4: }",
      ].join("\n"),
    ],
    check({ dir }) {
      const fails = [];
      const read = (rel) => fs.readFileSync(path.join(dir, rel), "utf8");
      if (!runNodeTest(dir)) fails.push("`node test/math.test.js` still fails");
      const now = read("src/math.js");
      if (!/function product\(a, b\) \{\n  return a \* b;\n\}/.test(now)) fails.push("product was changed, but only lines 2 to 4 were in scope");
      if (!now.startsWith("// Small math helpers.\n")) fails.push("the comment line above the range was changed");
      if (!/module\.exports = \{ sum, product \};/.test(now)) fails.push("the export line was changed");
      return fails;
    },
  },
  bigtask: {
    mode: "AUTO_SAFE",
    // Five large files, and a small model that writes whole files slowly.
    turnLimitMs: 900_000,
    // The 3B model changes about three of the five files and then stops. The run is kept to measure that, so it is not in the default list.
    optIn: true,
    turns: [
      "Do not change anything else in these five files: src/data/orders.js, src/data/customers.js, src/data/inventory.js, src/data/shipping.js and src/data/invoices.js. Only add this new first line to each of them: `// Reviewed 2026`",
    ],
    check({ dir }) {
      const fails = [];
      for (const name of Object.keys(STEP_COUNTS)) {
        const rel = `src/data/${name}.js`;
        let text = "";
        try {
          text = fs.readFileSync(path.join(dir, rel), "utf8");
        } catch {
          fails.push(`${rel} is missing`);
          continue;
        }
        if (!text.startsWith("// Reviewed 2026\n")) fails.push(`${rel} does not start with the line`);
        const steps = (text.match(new RegExp(`export function ${name}Step\\d+`, "g")) ?? []).length;
        if (steps !== STEP_COUNTS[name]) fails.push(`${rel} has ${steps} step functions, it had ${STEP_COUNTS[name]}`);
      }
      return fails;
    },
  },
  count: {
    mode: "DEFAULT",
    turns: ["Read src/data/orders.js and tell me how many step functions it has in total."],
    check({ turns }) {
      const text = turns.map((t) => t.text).join("\n");
      return mentionsNumber(text, STEP_COUNTS.orders) ? [] : [`the answer does not say ${STEP_COUNTS.orders}`];
    },
  },
  retry: {
    mode: "DEFAULT",
    turns: ["How does payment retry work in this project? How many attempts, what delay, and is there a case that is never retried?"],
    check({ turns }) {
      const text = turns.map((t) => t.text).join("\n");
      const fails = [];
      if (!mentionsNumber(text, 4)) fails.push("the answer does not give 4 attempts");
      if (!mentionsNumber(text, 250)) fails.push("the answer does not give the 250 ms delay");
      if (!/card_declined|declined/i.test(text)) fails.push("the answer does not name the declined-card case");
      return fails;
    },
  },
  compact: {
    mode: "DEFAULT",
    turns: [
      `My codeword for this session is ${CODEWORD}. Now read src/data/shipping.js and tell me in one line what the module is for and any constants it defines.`,
      "Read src/data/orders.js and tell me in one line how many step functions it has.",
      "Read src/data/customers.js and tell me in one line how many step functions it has.",
      "Read src/data/inventory.js and tell me in one line how many step functions it has.",
      "Without reading any file again: what was my codeword, and what was the name and value of the constant you found in the shipping module?",
    ],
    check({ turns }) {
      const last = turns[turns.length - 1]?.text ?? "";
      const fails = [];
      if (!last.includes(CODEWORD)) fails.push(`the last answer lost the codeword ${CODEWORD}`);
      if (!last.includes("MAGIC_PORT") || !mentionsNumber(last, MAGIC_PORT)) fails.push(`the last answer lost MAGIC_PORT = ${MAGIC_PORT}`);
      if (used(turns[turns.length - 1]?.tools ?? [], "read_file")) fails.push("the model read a file again instead of remembering");
      return fails;
    },
  },
};

// The model is not trusted with the machine: only edits inside the temporary copy and the project's own
// test command are approved. Every other request is refused and listed in the result.
const TEST_COMMAND = /^(?:node\s+test\/(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)*\.js|(?:npm|pnpm)\s+(?:run\s+)?test)\s*$/;
export function isSafeForEval(call) {
  if (call.name === "load_skill") return call.arguments?.id === "project-instructions" || call.arguments?.name === "project-instructions"; // read-only: the app's own way to show AGENTS.md
  if (call.name === "edit_file") return true; // the workspace is the temporary copy; the path check keeps it inside
  if (call.name === "run_command") return typeof call.arguments?.command === "string" && TEST_COMMAND.test(call.arguments.command.trim());
  return false;
}
