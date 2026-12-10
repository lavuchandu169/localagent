import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { readAttachment } from "../../electron/attachments.js";

let failures = 0;
function check(name: string, cond: boolean) {
  if (cond) console.log(`  ok - ${name}`);
  else {
    failures++;
    console.error(`  FAIL - ${name}`);
  }
}

/** A small PDF made by hand: one page, with the given lines of text (or none). */
function makePdf(lines: string[]): Buffer {
  const content = lines.length > 0 ? `BT /F1 1 Tf 30 780 Td 1.4 TL ${lines.map((l) => `(${l}) Tj T*`).join(" ")} ET` : "";
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

const base = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-pdf-"));
try {
  const fail = async (file: string) => readAttachment(file).then(() => null, (e: Error) => e.message);

  console.log("size and signature (any Node version):");
  const big = path.join(base, "big.pdf");
  await fs.writeFile(big, Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(21 * 1024 * 1024, 32)]));
  check("a PDF over 20MB is refused with its size", /too large/.test((await fail(big)) ?? ""));
  const junk = path.join(base, "junk.pdf");
  await fs.writeFile(junk, "%PDF-1.4\nthis is not a real pdf\n");
  const junkError = (await fail(junk)) ?? "";
  check("a broken PDF gives a plain message, not a crash", /this PDF could not be read\./.test(junkError));
  check("a file named .pdf without the signature is treated as text", (await readAttachment(await (async () => { const f = path.join(base, "fake.pdf"); await fs.writeFile(f, "just text\n"); return f; })())).kind === "text");

  // The PDF reader needs the Iterator global (Node 22 and newer, which CI and Electron use).
  if (typeof (globalThis as { Iterator?: unknown }).Iterator === "undefined") {
    console.log(`\n  SKIPPED - reading PDF text: this Node (${process.version}) is too old. CI and the app use Node 22 or newer.`);
  } else {
    console.log("\nreading text:");
    const cv = path.join(base, "cv.pdf");
    await fs.writeFile(cv, makePdf(["Chandu Sample CV", "Senior Python Developer", "Skills: Python and Go"]));
    const a = await readAttachment(cv);
    check("the text of a PDF is returned as a text attachment", a.kind === "text" && a.name === "cv.pdf" && a.content.includes("Senior Python Developer") && a.content.includes("Skills: Python and Go"));
    const renamed = path.join(base, "cv.txt");
    await fs.copyFile(cv, renamed);
    const b = await readAttachment(renamed);
    check("a PDF is found by its bytes, not by its name", b.kind === "text" && b.content.includes("Senior Python Developer"));
    const empty = path.join(base, "scan.pdf");
    await fs.writeFile(empty, makePdf([]));
    check("a PDF with no text is explained", /no text in it/.test((await fail(empty)) ?? ""));
    const short = path.join(base, "short.pdf");
    await fs.writeFile(short, makePdf(["word ".repeat(10)]));
    const sa = await readAttachment(short);
    check("a short PDF is not marked cut", sa.kind === "text" && sa.truncated === undefined);
    const long = path.join(base, "long.pdf");
    await fs.writeFile(long, makePdf(Array.from({ length: 500 }, (_, i) => `line${i} ${"x".repeat(500)}`)));
    const la = await readAttachment(long);
    check("a long PDF is cut to the text limit and marked", la.kind === "text" && la.truncated === true && la.content.endsWith("…truncated…\n") && la.content.length < 200 * 1024 + 50 && la.content.includes("line0 "));
  }
} finally {
  await fs.rm(base, { recursive: true, force: true });
}

if (failures > 0) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("\nAll tests passed.");
