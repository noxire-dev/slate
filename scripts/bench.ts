// Times the real Windows exe. See harness.ts for how to build one that can't reach your own tabs.
//
//   bun scripts/bench.ts [path to slate.exe] [--runs 3] [--only "2 MB"]
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clean, files, seed, start } from "./harness";

const runs = Number(process.argv[process.argv.indexOf("--runs") + 1]) || 3;
const only = process.argv.includes("--only") ? process.argv[process.argv.indexOf("--only") + 1] : "";

const line = "The agent wrote `src/session.ts` again, and **this** is what it says about [saving](a.md).\n";
/** What agents write: headings, prose, a code block and a task list, over and over. */
function markdown(length: number) {
  let out = "";
  for (let i = 0; out.length < length; i++) out += `## Section ${i}\n\n${line.repeat(4)}\n\`\`\`ts\nconst x${i} = await load("${i}"); // note\n\`\`\`\n\n- [ ] one\n- [x] two\n\n`;
  return out;
}

/** Half the tabs are files on disk and half are notes slate keeps. */
function fill(count: number, length: number) {
  clean();
  mkdirSync(files, { recursive: true });
  const text = markdown(length);
  const tabs = Array.from({ length: count }, (_, i) => {
    const base = { id: `t${i}`, dirty: false, cursor: 0, crlf: false };
    if (i % 2) return { ...base, path: null, text: `note ${i}\n${text}` };
    const path = join(files, `file${i}.md`);
    writeFileSync(path, text);
    return { ...base, path };
  });
  seed({ active: "t1", tabs });
}

const IN_PAGE = `(async () => {
  const median = (list) => list.sort((a, b) => a - b)[list.length >> 1];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const tabs = () => [...document.querySelectorAll('[role=tab]')];
  // Work for one action, layout included. The longest stretch the page could not answer afterwards comes separately.
  const timed = (act) => { const at = performance.now(); act(); document.body.offsetHeight; return performance.now() - at; };
  async function stall(ms) {
    let worst = 0, last = performance.now(); const end = last + ms;
    const { port1, port2 } = new MessageChannel();
    await new Promise((done) => {
      port1.onmessage = () => { const now = performance.now(); worst = Math.max(worst, now - last); last = now; now < end ? port2.postMessage(0) : done(); };
      port2.postMessage(0);
    });
    return worst;
  }
  const content = document.querySelector('.cm-content');
  const view = content.cmTile?.view ?? content.cmTile?.root?.view ?? content.cmView?.rootView?.view ?? content.cmView?.view;
  if (!view) throw new Error('no editor view: ' + Object.keys(content));
  const keys = [];
  for (let i = 0; i < 60; i++) { keys.push(timed(() => view.dispatch({ changes: { from: 5 + i, insert: 'x' }, selection: { anchor: 6 + i }, userEvent: 'input.type' }))); await sleep(4); }
  const flush = await stall(1200);
  const down = (i) => tabs()[i].dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
  const switches = [], after = [];
  for (let round = 0; round < 1; round++) for (const i of [2, 3, 4, 5]) { switches.push(timed(() => down(i))); after.push(await stall(550)); }
  down(2); await sleep(600);
  const face = (v) => document.querySelector('[name=face][value=' + v + ']').click();
  const reads = [timed(() => face('read'))]; await sleep(700);
  const back = [];
  for (let i = 0; i < 3; i++) { down(3); await sleep(250); back.push(timed(() => down(2))); await sleep(250); }
  face('write'); // the next run starts from what this one leaves
  await sleep(500);
  return { key: median(keys), flush, switch: median(switches), settle: median(after), read: reads[0], reread: median(back) };
})()`;

const median = (list: number[]) => [...list].sort((a, b) => a - b)[list.length >> 1];
const table: Record<string, Record<string, number>> = {};
for (const [name, count, length] of [["12 tabs, 4 KB", 12, 4e3], ["40 tabs, 100 KB", 40, 1e5], ["6 tabs, 2 MB", 6, 2e6]] as const) {
  if (only && !name.includes(only)) continue;
  fill(count, length);
  await (await start()).quit(); // the first launch encrypts the tabs, which no later one does
  const seen: Record<string, number[]> = {};
  for (let run = 0; run < runs; run++) {
    const slate = await start();
    await Bun.sleep(600);
    const times = { launch: slate.launch, own: slate.own, ...(await slate.evaluate(IN_PAGE)) };
    for (const [key, value] of Object.entries(times)) (seen[key] ??= []).push(value as number);
    await slate.quit();
  }
  table[name] = Object.fromEntries(Object.entries(seen).map(([key, list]) => [key, Math.round(median(list) * 10) / 10]));
}
console.table(table);
clean();
