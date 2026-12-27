// Drives the real Windows exe through what must never break: nothing typed gets lost. See harness.ts
// for how to build an exe that can't reach your own tabs.
//
//   bun scripts/verify.ts [path to slate.exe] [folder for screenshots]
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clean, exe, files, seed, start } from "./harness";

const shots = process.argv.slice(2).find((arg) => !arg.endsWith(".exe"));
let failed = 0;
function check(what: string, ok: unknown) {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failed++;
}
const at = (name: string) => join(files, name);
const file = (id: string, name: string) => ({ id, path: at(name), dirty: false, cursor: 0, crlf: false });
const note = (id: string, text: string) => ({ id, path: null, text, dirty: false, cursor: 0, crlf: false });
const tab = (name: string) => `[...document.querySelectorAll('[role=tab]')].find((t) => t.textContent.includes(${JSON.stringify(name)}))`;
const click = (name: string) => `${tab(name)}.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))`;
const selected = (name: string) => `${tab(name)}?.ariaSelected === 'true'`;
const editor = "document.querySelector('.cm-content').innerText";
const status = "document.getElementById('where').textContent";

clean();
mkdirSync(join(files, "repo", "src"), { recursive: true });
mkdirSync(join(files, "repo", "docs"), { recursive: true });
mkdirSync(join(files, "repo", ".git"), { recursive: true });
writeFileSync(at("one.md"), "# One\n\nfirst file\n");
writeFileSync(at("two.ts"), "export const two = 2;\n");
writeFileSync(at("lost.md"), "will be deleted\n");
writeFileSync(join(files, "repo", "src", "app.ts"), Array.from({ length: 200 }, (_, i) => `// line ${i + 1}`).join("\n"));
const plan = join(files, "repo", "docs", "PLAN.md");
writeFileSync(plan, "# Plan\n\nThe bug is in `src/app.ts:120`, near the end.\n\n- [x] find it\n- [ ] fix it\n\n```ts\nconst broken = true; // here\n```\n\n| File | State |\n|---|---|\n| app.ts | broken |\n");
let long = "# Long\n\n";
for (let i = 0; i < 1500; i++) long += `## Part ${i}\n\nSome text about part ${i} that goes on for a while, as agents do when nobody stops them.\n\n`;
seed({ active: "n1", tabs: [note("n1", "my note\nsecond line"), file("f1", "one.md"), file("f2", "two.ts"), file("f3", "lost.md"), note("n2", long)] });

let slate = await start();
await slate.evaluate(click("one.md"));
await slate.until(`${editor}.includes('first file')`, "a restored file tab to load when clicked");
check("a restored file tab loads when clicked", true);

// Typing right after a click on a tab that is still being read must not land in the wrong file.
await slate.evaluate(`(${click("my note")}, ${click("two.ts")})`);
await slate.type("TYPED");
await Bun.sleep(700);
check("two.ts on disk is untouched", readFileSync(at("two.ts"), "utf8") === "export const two = 2;\n");
await slate.kill();
slate = await start();
const everything = async () => {
  let all = "";
  for (const name of ["my note", "one.md", "two.ts"]) {
    await slate.evaluate(`${tab(name)} && ${click(name)}`);
    await Bun.sleep(250);
    all += `<<${name}>>${await slate.evaluate(editor)}`;
  }
  return all;
};
let all = await everything();
check("text typed during a tab switch survives a crash, once", all.split("TYPED").length === 2);
check("no tab took another one's text", /<<my note>>[^<]*second line/.test(all) && /<<one.md>>[^<]*first file/.test(all) && /<<two.ts>>[^<]*const two/.test(all));

rmSync(at("lost.md"));
await slate.evaluate(click("lost.md"));
await slate.until(`${status}.includes('lost.md')`, "a message about the missing file");
check("a file deleted before it was looked at is reported, and the user stays where they were", await slate.evaluate(`!(${selected("lost.md")})`));

await slate.evaluate(click("one.md"));
await slate.until(selected("one.md"));
await Bun.sleep(200);
writeFileSync(at("one.md"), "# One\n\nrewritten by an agent\n");
await slate.until(`${editor}.includes('rewritten by an agent')`, "the open tab to follow its file");
check("an open file follows a rewrite on disk", true);

// An agent queues the very file on screen, unchanged and then rewritten. What is typed next is still this tab's.
const add = (path: string) => Bun.spawn([exe, "add", path]).exited;
await add(at("one.md"));
await Bun.sleep(300);
await slate.type("AFTERADD ");
await slate.until("document.getElementById('state').textContent.startsWith('Edited')", "typing after `slate add` of the open file to count as an edit");
await Bun.sleep(600);
await slate.kill();
slate = await start();
await slate.evaluate(click("one.md"));
await slate.until(`${editor}.includes('AFTERADD')`, "text typed after `slate add` of the open file to survive a crash");
check("typing goes on being saved after an agent queues the file on screen", true);
await slate.press("ctrl+s");
await slate.until("document.getElementById('state').textContent.startsWith('Saved')");
writeFileSync(at("one.md"), "# One\n\nqueued with new text, rewritten\n");
await add(at("one.md"));
await slate.until(`${editor}.includes('queued with new text')`, "the new text of a queued file that is on screen");
await slate.type("AGAIN ");
await slate.until("document.getElementById('state').textContent.startsWith('Edited')", "typing after the reload to count as an edit");
await slate.press("ctrl+s");
await slate.until("document.getElementById('state').textContent.startsWith('Saved')");
check("and after it was rewritten and queued", readFileSync(at("one.md"), "utf8").includes("AGAIN"));

// Look at a rewritten file and leave in the same breath, before its new text has been read.
await slate.evaluate(click("two.ts"));
await slate.until(selected("two.ts"));
await Bun.sleep(200);
writeFileSync(at("one.md"), "# One\n\nrewritten by an agent, twice\n");
await slate.evaluate(`(${click("one.md")}, ${click("two.ts")})`);
await Bun.sleep(300);
await slate.evaluate(click("one.md"));
await slate.until(`${editor}.includes('twice')`, "the newest text after a quick look away");
check("a file that reloads while the user looks away is not shown stale", true);

await slate.press("ctrl+n");
await slate.type("closed by mistake");
await Bun.sleep(600);
await slate.evaluate(click("one.md"));
await slate.evaluate(click("two.ts"));
await slate.until(selected("two.ts"));
await slate.evaluate(click("one.md"));
await slate.until(selected("one.md"));
await slate.press("ctrl+w");
await slate.until(`!${tab("one.md")}`, "ctrl+w to close a clean tab");
await slate.press("ctrl+shift+t");
await slate.until(`${selected("one.md")} && ${editor}.includes('rewritten')`, "ctrl+shift+t to bring it back");
check("a closed tab comes back", true);

// Changes since the last save: shown, dropped, and brought back by undo.
const state = "document.getElementById('state')";
const review = "document.getElementById('review')";
await slate.type("UNWANTED ");
await slate.until(`${state}.textContent.startsWith('Edited')`);
await slate.evaluate(`${state}.click()`);
await slate.until(`!${review}.hidden && ${review}.textContent.includes('1 change since')`, "the change to be marked");
await slate.evaluate("document.getElementById('revert-all').click()");
await slate.until(`${state}.textContent.startsWith('Saved') && ${review}.hidden && !${editor}.includes('UNWANTED')`, "the last save to come back");
await slate.press("ctrl+z");
await slate.until(`${state}.textContent.startsWith('Edited') && ${editor}.includes('UNWANTED')`, "undo to take the revert back");
await slate.evaluate(`${state}.click()`);
await slate.until(`!${review}.hidden`);
await slate.evaluate("document.getElementById('revert-all').click()");
await slate.until(`${state}.textContent.startsWith('Saved')`);
check("changes since the last save can be seen, dropped, and brought back", !readFileSync(at("one.md"), "utf8").includes("UNWANTED"));

// Reading: a long page keeps its place, and its last heading can be reached at once.
await slate.evaluate(`(${click("Long")}, 0)`);
await slate.until(selected("Long"));
await slate.evaluate("document.querySelector('[name=face][value=read]').click()");
check("a long page shows its start at once", await slate.evaluate("document.querySelector('.page:not([hidden])').textContent.startsWith('Long')"));
await slate.press("ctrl+shift+o");
await slate.until("document.querySelectorAll('#outline a').length === 1501", "every heading in the outline");
await slate.evaluate("[...document.querySelectorAll('#outline a')].at(-2).click()");
await Bun.sleep(300);
const near = "(() => { const h = document.querySelector('.page:not([hidden]) #part-1498').getBoundingClientRect(); const r = document.getElementById('reader').getBoundingClientRect(); return h.top >= r.top - 5 && h.bottom <= r.bottom; })()";
check("the outline jumps to a heading far down a long page", await slate.evaluate(near));
await slate.press("Escape");
await slate.evaluate(click("two.ts"));
await slate.until(selected("two.ts"));
await slate.evaluate(click("Long"));
await slate.until(selected("Long"));
await Bun.sleep(300);
check("coming back to a long page finds it where it was", await slate.evaluate(near));
await slate.quit();

// What agents do: open a plan rendered, and cite code in it.
slate = await start(["--read", plan]);
await slate.until("document.querySelector('.page:not([hidden]) h1')?.textContent === 'Plan'", "slate --read to render");
check("slate --read opens rendered", true);
await Bun.sleep(400);
check("code in the page is coloured", await slate.evaluate("document.querySelectorAll('.page:not([hidden]) pre code span').length > 0"));
const looks = async (name: string) => {
  if (shots) await slate.shot(join(shots, `${name}.png`));
};
await looks("read");
await slate.evaluate("document.querySelector('.page:not([hidden]) a').click()");
await slate.until(`${selected("app.ts")} && document.getElementById('pos').textContent === '120:1'`, "file:line to open at the line");
check("src/app.ts:120 in a page opens the file at that line", true);
await looks("code");

const firstLine = "document.querySelector('.cm-scroller').scrollTop";
const scrolledTo = await slate.evaluate(firstLine);
await slate.evaluate(click("two.ts"));
await slate.until(selected("two.ts"));
await slate.evaluate(click("app.ts"));
await slate.until(selected("app.ts"));
await Bun.sleep(150);
const inPlace = async () => scrolledTo > 500 && Math.abs((await slate.evaluate(firstLine)) - scrolledTo) < 3;
check("a tab comes back scrolled to where it was", await inPlace());
await slate.evaluate("document.getElementById('open-settings').click()");
await slate.evaluate(click("PLAN.md"));
await slate.until("!document.getElementById('reader').hidden");
await slate.evaluate(click("app.ts"));
await slate.until(selected("app.ts"));
await Bun.sleep(150);
check("and so does one that was left through Settings and Read", await inPlace());

await slate.evaluate("document.getElementById('open-settings').click()");
await slate.until("!document.getElementById('settings').hidden || (document.getElementById('open-settings').click(), false)");
await slate.until("document.querySelectorAll('[name=fontFamily] option').length > 10", "the font list to fill");
check("Settings lists the installed fonts", true);
await looks("settings");
await slate.evaluate("document.querySelector('[name=theme][value=light]').click()");
await slate.evaluate(click("PLAN.md"));
await slate.until("!document.getElementById('reader').hidden");
await looks("light-read");
await slate.evaluate("document.getElementById('open-settings').click()");
await slate.evaluate("document.querySelector('[name=theme][value=dark]').click()");
await slate.evaluate("document.getElementById('open-settings').click()");
await slate.press("ctrl+n");
await slate.until("document.querySelector('.cm-placeholder')");
await looks("dark-empty");
await slate.press("ctrl+shift+p");
await looks("dark-commands");
await slate.press("Escape");
await slate.evaluate(click("PLAN.md"));
await slate.until("!document.getElementById('reader').hidden");
await looks("dark-read");
await slate.send("Emulation.setDeviceMetricsOverride", { width: 420, height: 400, deviceScaleFactor: 1, mobile: false });
await slate.evaluate(click("app.ts"));
await slate.until(selected("app.ts"));
await looks("narrow");
const apart = "(() => { const [a, b] = ['status', 'actions'].map((id) => document.getElementById(id).getBoundingClientRect()); return a.right <= b.left || a.bottom <= b.top; })()";
check("nothing overlaps in the smallest window", await slate.evaluate(apart));
await slate.send("Emulation.clearDeviceMetricsOverride");
check("closing the window ends the process", await slate.quit());

clean();
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
