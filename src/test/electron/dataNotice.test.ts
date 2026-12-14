import { dataNoticeFor, type ModelDestination } from "../../electron/renderer/dataNotice.js";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

let failures = 0;
function check(name: string, cond: boolean) {
  if (cond) console.log(`  ok - ${name}`);
  else {
    failures++;
    console.error(`  FAIL - ${name}`);
  }
}

console.log("dataNoticeFor:");
check("a local model says nothing (nothing leaves the machine)", dataNoticeFor("local") === null);
const others: ModelDestination[] = ["anthropic", "openai", "gemini", "router", "custom-server"];
check("every other choice says that the task and the files it reads are sent", others.every((d) => (dataNoticeFor(d) ?? "").includes("Your task, and the files the agent reads for it, are sent")));
check("each names where it goes", dataNoticeFor("anthropic")!.includes("Anthropic") && dataNoticeFor("openai")!.includes("OpenAI") && dataNoticeFor("gemini")!.includes("Google") && dataNoticeFor("custom-server")!.includes("address you entered") && dataNoticeFor("router")!.includes("router"));

console.log("\nThe About panel (read from the page the app ships):");
const html = await fs.readFile(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "electron", "renderer", "index.html"), "utf8");
check("it no longer says that nothing is sent anywhere", !html.includes("Nothing is sent anywhere else"));
check("it says that a cloud model receives the task and the files", html.includes("a cloud model or a custom server receives your task and the files it reads"));
check("it links to the privacy policy", html.includes('id="privacy-link"') && html.includes("https://localagentapp.com/#privacy"));
check("it has a way to report an inappropriate AI response, and an email", html.includes('id="report-ai-link"') && html.includes("hello@localagentapp.com"));
check("the page has the notice line under the model picker", html.includes('id="data-notice"'));

console.log("\nThe renderer shows the notice:");
const renderer = await fs.readFile(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "electron", "renderer", "renderer.js"), "utf8");
check("it picks the destination from the model choice and sets the notice text", /dataNoticeFor\(/.test(renderer) && /dataNotice\.textContent\s*=/.test(renderer) && /dataNotice\.hidden\s*=/.test(renderer));
check("it treats the router and the custom server as their own destinations", renderer.includes('"router"') && renderer.includes('"custom-server"'));

console.log(failures === 0 ? "\nAll tests passed." : `\n${failures} test(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
