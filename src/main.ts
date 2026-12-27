import "@fontsource/assistant/400.css";
import "@fontsource/assistant/600.css";
import { getCM, Vim } from "@replit/codemirror-vim";
import { Editor, ink, languageName } from "./editor";
import { lineReference, renderPage, resolveLink, type Page } from "./markdown";
import { Palette, resolve, type Command } from "./palette";
import { defaultMono, keyLabel, mod, OS } from "./platform";
import { Session, title, type OnDisk, type Tab } from "./session";
import { parseSettings, type Settings } from "./settings";
import { BrowserStore, TauriStore, type FontFamily, type Launch, type Store } from "./store";
import { HOME, parseIndex, workspaceFor } from "./workspaces";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const icon = (path: string) => `<svg viewBox="0 0 10 10" aria-hidden="true"><path d="${path}"/></svg>`;
const CROSS = icon("M1.5 1.5l7 7m0-7l-7 7");
const PLUS = icon("M5 1v8M1 5h8");

const store: Store = "__TAURI_INTERNALS__" in window ? new TauriStore() : new BrowserStore();
document.documentElement.dataset.os = OS;
const nothing: Launch = { files: [], read: false, scratch: false, background: false };
const [savedSettings, savedIndex, launch] = await Promise.all([
  store.load("settings"),
  store.load("workspaces").catch(() => null),
  store.launch().catch(() => nothing),
]);
let settings = parseSettings(savedSettings);
let settingsOpen = false;

// Which tab set comes up: the project named with `slate -w`, else wherever the user last was.
const index = parseIndex(savedIndex);
let session = new Session(store, launch.workspace ? workspaceFor(index, launch.workspace).id : index.current);
const editor = new Editor($("editor"), settings, {
  edited() {
    const tab = shownTab();
    if (tab && !tab.dirty) ((tab.dirty = true), render());
    if (reviewing) renderReviewSoon();
    scheduleFlush();
  },
  moved: renderRuleSoon,
  mode(mode) {
    $("mode").dataset.vim = mode;
    renderRule();
  },
});

/** Pulls the editor's text into the active tab. Cheap to skip per keystroke, so it runs on flush. */
function sync() {
  const tab = shownTab();
  if (!tab) return;
  tab.text = editor.text();
  tab.cursor = editor.cursor().pos;
}
/** The tab the editor holds. While another one is being read from disk, that is not the active tab. */
function shownTab() {
  return session.tabs.find((tab) => tab.id === editor.shown);
}

// The whole point of slate: everything typed reaches disk on its own, shortly after it's typed.
let flushTimer = 0;
function scheduleFlush() {
  clearTimeout(flushTimer);
  flushTimer = setTimeout(() => void flush().catch(report), 400);
}
function flush() {
  clearTimeout(flushTimer);
  sync();
  // Put back piece by piece, or by undoing: with nothing left to show, the marks go.
  if (reviewing && session.settle(reviewing.id, reviewing.saved)) stopReview();
  render();
  return session.persist();
}

// A problem stays on screen until the user does something next. It used to be cleared by the
// very render that followed it, so a file that failed to open showed nothing at all.
let problem = "";
function report(error: unknown) {
  problem = String(error).replace(/^Error: /, "");
  renderRule();
}
for (const type of ["keydown", "mousedown"]) {
  addEventListener(type, () => problem && ((problem = ""), renderRule()), true);
}

const isMarkdown = (tab: Tab) => !tab.path || /\.(md|markdown|mdx|txt)$/i.test(tab.path);

function show(id: string) {
  sync(); // what was typed while this tab was on its way belongs to the one still in the editor
  if (reviewing && reviewing.id !== id) stopReview();
  session.activeId = id;
  session.active.unread = false;
  settingsOpen = false;
  if (session.active.asleep) return void wake(id);
  editor.show(session.active);
  render();
  flip();
  scheduleFlush();
  void checkDisk();
}

/** Reads a restored tab's file the first time it is looked at. If it can't be read, the user stays where they were. */
async function wake(id: string) {
  const here = session;
  const from = shownTab();
  render();
  let problem: unknown;
  await here.wake(id).catch((error) => (problem = error));
  if (session !== here || session.activeId !== id) return; // they moved on
  if (!problem) return show(id);
  const back = from && here.tabs.includes(from) ? from : (here.tabs.find((tab) => !tab.asleep) ?? here.newTab());
  show(back.id);
  report(problem);
}

const faces = [$("editor"), $("reader"), $("settings")];
const readingAt = new Map<string, number>();
$("reader").addEventListener("scroll", () => readingAt.set(session.activeId, $("reader").scrollTop));

/** Puts the right face on screen: the source, the rendered page, or settings. */
function flip() {
  const tab = session.active;
  const face = $(settingsOpen ? "settings" : tab.reading ? "reader" : "editor");
  if (face.id !== "editor") editor.leave();
  for (const each of faces) each.hidden = each !== face;
  if (face.id === "editor") editor.arrive();
  if (face.id !== "reader") ((outline.hidden = true), (find.hidden = true));
  $("review").hidden = !reviewing || face.id !== "editor";
  if (face.id === "reader") {
    clearMatches();
    const top = readingAt.get(tab.id) ?? 0;
    turnTo(tab, top > 0);
    if (!find.hidden) runFind();
    face.scrollTop = top;
  }
  if (face.id === "editor") editor.view.focus();
  else if (face.id === "reader") face.focus();
  else face.querySelector<HTMLElement>("input:checked")?.focus();
  renderRule();
}

/** Pages already rendered, oldest first, so going back to one costs nothing. They stay in the reader, hidden. */
const pages = new Map<string, Page & { text: string }>();
let page: Page = { el: $("reader"), finish() {} };
function turnTo(tab: Tab, whole: boolean) {
  let next = pages.get(tab.id);
  if (next?.text !== tab.text) {
    next?.el.remove();
    next = { ...renderPage(tab.text, ink), text: tab.text };
    $("reader").append(next.el);
  }
  pages.delete(tab.id);
  pages.set(tab.id, next!);
  if (pages.size > 6) dropPage(pages.keys().next().value!);
  if (whole) next!.finish();
  page = next!;
  for (const each of pages.values()) each.el.hidden = each !== page;
}
function dropPage(id: string) {
  pages.get(id)?.el.remove();
  pages.delete(id);
}
/** An element of the page on screen by its id. Another page may use the same heading. */
function inPage(id: string) {
  page.finish();
  return page.el.querySelector(`#${CSS.escape(id)}`);
}

function setReading(reading: boolean) {
  const tab = session.active;
  reading &&= isMarkdown(tab);
  if (!settingsOpen && Boolean(tab.reading) === reading) return;
  sync();
  tab.reading = reading;
  if (reading) stopReview();
  settingsOpen = false;
  flip();
  scheduleFlush();
}

function toggleSettings(open = !settingsOpen) {
  settingsOpen = open;
  if (open) (fillForm(), void loadFonts());
  flip();
}

let drawn = "";
function render() {
  // Rebuilding the strip under the mouse makes hover flicker, and most calls change nothing in it.
  const now = JSON.stringify([session.activeId, session.tabs.map((t) => [t.id, t.path, title(t), t.dirty, t.unread])]);
  if (now === drawn) return renderRule();
  drawn = now;
  const tabs = session.tabs.map((tab) => {
    const el = document.createElement("div");
    el.className = `tab${tab.path ? "" : " scratch"}${tab.path && tab.dirty ? " dirty" : ""}${tab.unread ? " unread" : ""}`;
    el.role = "tab";
    el.tabIndex = 0;
    el.ariaSelected = String(tab.id === session.activeId);
    el.title = tab.path ?? "Not a file yet. slate keeps it until you close the tab.";
    el.onmousedown = (e) => {
      e.preventDefault(); // keep focus where it was
      if (e.button === 1) void closeTab(tab.id);
      else if (tab.id !== session.activeId || settingsOpen) (sync(), show(tab.id));
    };
    el.onkeydown = (e) => e.key === "Enter" && (sync(), show(tab.id));

    const mark = document.createElement("span");
    mark.className = "mark";
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = title(tab);

    const close = document.createElement("button");
    close.className = "icon close";
    close.innerHTML = CROSS;
    close.ariaLabel = `Close ${title(tab)}`;
    close.onmousedown = (e) => e.stopPropagation();
    close.onclick = () => void closeTab(tab.id);

    el.append(mark, name, close);
    return el;
  });

  const add = document.createElement("button");
  add.id = "new";
  add.className = "icon";
  add.innerHTML = PLUS;
  add.ariaLabel = "New tab";
  add.title = keyLabel("New tab (Ctrl+N)");
  add.onclick = newTab;

  $("tabs").replaceChildren(...tabs, add);
  $("tabs").querySelector("[aria-selected=true]")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  renderRule();
}

let ruleFrame = 0;
/** Holding a key down moves the cursor faster than the screen draws. */
function renderRuleSoon() {
  ruleFrame ||= requestAnimationFrame(() => ((ruleFrame = 0), renderRule()));
}
const faceSwitch = [...document.querySelectorAll<HTMLInputElement>("[name=face]")];
function renderRule() {
  const tab = session.active;
  if (!tab) return;
  const writing = !settingsOpen && !tab.reading;
  const { line, col } = editor.cursor();
  $("mode").textContent = writing ? ($("mode").dataset.vim ?? "") : "";
  $("pos").textContent = writing ? `${line}:${col}` : "";
  const { chars, selected } = editor.count();
  $("count").textContent = !writing ? "" : selected ? `${selected.toLocaleString()} selected` : `${chars.toLocaleString()} chars`;
  $("where").textContent = problem;
  const saved = tab.conflict ? "Changed on disk" : tab.dirty ? "Edited" : "Saved";
  $("state").textContent = settingsOpen ? "" : tab.path ? `${saved}, ${languageName(tab)}` : "Kept";
  const changed = Boolean((tab.path || tab.state) && (tab.dirty || tab.conflict));
  $<HTMLButtonElement>("state").disabled = !changed;
  $("state").title = changed ? "See what changed since the last save" : tab.path ?? "Not a file yet. slate keeps it until you close the tab.";
  for (const radio of faceSwitch) {
    radio.checked = !settingsOpen && radio.value === (tab.reading ? "read" : "write");
    radio.disabled = radio.value === "read" && !isMarkdown(tab);
  }
  $("open-settings").ariaPressed = String(settingsOpen);
  $<HTMLButtonElement>("save").disabled = settingsOpen || Boolean(tab.path && !tab.dirty && !tab.conflict);
}

// ---- Files that change underneath us: an agent rewriting the plan you have open ----

/** The tab's text was replaced from disk. Whatever the editor holds of it is stale, and is swapped at once. */
function retake(tab: Tab) {
  if (reviewing?.id === tab.id) stopReview();
  const onView = editor.shown === tab.id;
  editor.drop(tab.id);
  if (!onView) return;
  editor.show(tab);
  if (tab === session.active) flip();
}

/** Brings the active tab up to date with its file, or flags the conflict if it has unsaved edits. */
async function checkDisk() {
  const tab = session.active;
  if (!tab.path) return;
  sync();
  const found = await session.refresh(tab.id, true);
  if (found === "reloaded") retake(tab); // even if the user has moved on
  if (found === "same" || tab !== session.active) return renderRule();
  render();
  if (found === "conflict" && reviewing) void review(false); // the marks compare with a file that has moved on
}

// ---- What changed since the last save, and the way back ----

/** The tab whose changes are marked, and the version they are measured against. */
let reviewing: { id: string; saved: OnDisk } | null = null;

/** The active tab's last save, or null if there is none, nothing differs from it, or the user has moved on. */
async function lastSaved(): Promise<OnDisk | null> {
  sync();
  const [here, tab] = [session, session.active];
  const saved = await here.lastSaved(tab.id).catch(report);
  if (!saved || session !== here || session.active !== tab || editor.shown !== tab.id) return null;
  sync();
  if (!here.settle(tab.id, saved)) return saved;
  stopReview();
  render();
  report("Nothing has changed since the last save.");
  return null;
}

/** Marks every change in the text. `jump` goes to the first one. */
async function review(jump = true) {
  const saved = await lastSaved();
  if (!saved) return;
  setReading(false);
  if (settingsOpen) toggleSettings(false);
  const id = session.activeId;
  await editor.compare(saved.text);
  if (editor.shown !== id) return;
  reviewing = { id, saved };
  $("review").hidden = false;
  if (jump && !editor.changes().some((c) => editor.cursor().pos >= c.fromB && editor.cursor().pos <= c.toB)) editor.goToChange(1);
  renderReview();
}
function stopReview() {
  if (!reviewing) return;
  editor.stopComparing(reviewing.id);
  reviewing = null;
  $("review").hidden = true;
}
let reviewFrame = 0;
function renderReviewSoon() {
  reviewFrame ||= requestAnimationFrame(() => ((reviewFrame = 0), renderReview()));
}
function renderReview() {
  const n = editor.changes().length;
  $("review").querySelector(".count")!.textContent = `${n} change${n === 1 ? "" : "s"} since the last save`;
}

/** Puts the active tab back to its last save. One edit, so undo takes it back. */
async function revert() {
  const saved = await lastSaved();
  if (!saved) return;
  stopReview();
  editor.replace(saved.text);
  sync();
  session.settle(session.activeId, saved);
  if (session.active.reading) flip();
  await flush();
  report(keyLabel(`Back to the last save. ${session.active.reading ? "In Write, " : ""}Ctrl+Z undoes that.`));
}

// ponytail: polls the active tab's file stamp once a second rather than watching the filesystem.
// One stat per second is nothing; swap in a real watcher if background tabs need to stay fresh.
const stamps = new Map<string, string | null>();
setInterval(async () => {
  const tab = session.active;
  if (!tab?.path || document.hidden) return;
  const stamp = await store.stamp(tab.path).catch(() => null);
  // The first look counts too: the file may have been rewritten between reading it and now.
  if (stamps.has(tab.id) ? stamps.get(tab.id) !== stamp : stamp !== "not granted") void checkDisk();
  stamps.set(tab.id, stamp);
}, 1000);
addEventListener("focus", () => (void checkDisk(), void loadKeys())); // keys.json may have been edited elsewhere

function newTab() {
  sync();
  show(session.newTab().id);
}

const openFiles = async (paths?: string[]) => receive({ files: paths ?? (await store.pickOpen()), read: false, scratch: false, background: false });

/** Opens or queues a launch's files in one tab set, which may or may not be the one on screen. */
async function fileInto(target: Session, launch: Launch) {
  const onScreen = target === session;
  const known = new Set(target.tabs);
  const before = new Map(target.tabs.map((tab) => [tab, tab.text]));
  for (const path of launch.files) {
    const arriving = launch.scratch ? target.adopt(path, !launch.background) : target.open(path, !launch.background);
    const tab = await arriving.catch(report);
    if (!tab) continue;
    if (onScreen && known.has(tab) && !tab.dirty && before.get(tab) !== tab.text) retake(tab);
    const markdown = launch.scratch || /\.(md|markdown|mdx)$/i.test(path);
    if (launch.read || (!known.has(tab) && settings.readMarkdown && markdown)) tab.reading = true;
    if (launch.background && !(onScreen && tab.id === target.activeId)) tab.unread = true;
  }
  return known;
}

/** Takes files from anywhere: the picker, a drop, the command line, an agent running `slate add`. */
async function receive(launch: Launch) {
  const target = launch.workspace ? workspaceFor(index, launch.workspace).id : session.name;
  if (target !== session.name && launch.background) {
    // An agent queued something for another project. File it there and leave the user where they are.
    const elsewhere = new Session(store, target);
    await elsewhere.restore();
    await fileInto(elsewhere, launch);
    await elsewhere.persist();
    if (!index.unread.includes(target)) index.unread.push(target);
    return saveIndex();
  }
  if (target !== session.name) await switchTo(target);
  sync();
  const known = await fileInto(session, launch);
  // Queued in the background: the tab strip changes, and nothing else moves under the user.
  if (launch.background && known.has(session.active)) (render(), scheduleFlush());
  else show(session.activeId);
}

// ---- Workspaces: a tab set per project folder ----

function saveIndex() {
  const picker = $<HTMLSelectElement>("workspace");
  const label = (id: string, name: string) => new Option(`${index.unread.includes(id) ? "● " : ""}${name}`, id);
  picker.replaceChildren(label(HOME, "home"), ...index.list.map((w) => Object.assign(label(w.id, w.name), { title: w.path })));
  picker.value = session.name;
  picker.hidden = index.list.length === 0;
  picker.classList.toggle("unread", index.unread.length > 0);
  return store.save("workspaces", JSON.stringify(index, null, 2)).catch(report);
}

/** False if this workspace's tabs couldn't be written, in which case the user stays put. */
async function switchTo(id: string): Promise<boolean> {
  if (id === session.name) return true;
  try {
    await flush();
  } catch (error) {
    report(`Stayed here: this workspace's tabs couldn't be saved (${String(error).replace(/^Error: /, "")}).`);
    $<HTMLSelectElement>("workspace").value = session.name;
    return false;
  }
  const next = new Session(store, id);
  await next.restore();
  editor.clear();
  readingAt.clear();
  stamps.clear();
  for (const each of [...pages.keys()]) dropPage(each);
  session = next;
  void showSetAside();
  arrive();
  show(session.activeId);
  return true;
}

/** A state file that couldn't be read was moved aside, not deleted. Say so, or tabs just vanish. */
async function showSetAside() {
  const notes = await store.takeSetAside().catch(() => []);
  if (notes.length) report(notes.join(" "));
}

/** Takes a workspace off the switcher. Its tab set file stays, so `slate -w` in that folder brings the tabs back. */
async function forget(name: string) {
  const gone = name ? index.list.find((w) => w.name.toLowerCase().startsWith(name)) : index.list.find((w) => w.id === session.name);
  if (!gone) return report(name ? `No workspace called ${name}.` : "Home can't be forgotten. Name a workspace: ws forget <name>");
  if (gone.id === session.name && !(await switchTo(HOME))) return;
  index.list = index.list.filter((w) => w !== gone);
  index.unread = index.unread.filter((id) => id !== gone.id);
  await saveIndex();
  report(`Forgot ${gone.name}. Run slate -w in ${gone.path} to bring its tabs back.`);
}

/** The user is now looking at this workspace: it is where a plain launch returns to, and it is read. */
function arrive() {
  index.current = session.name;
  index.unread = index.unread.filter((id) => id !== session.name);
  void saveIndex();
}
$<HTMLSelectElement>("workspace").onchange = (e) => void switchTo((e.target as HTMLSelectElement).value);

/** False if the user backed out of saving. */
async function save(saveAs = false, to?: string): Promise<boolean> {
  sync();
  const tab = session.active;
  if (tab.state) {
    stopReview();
    tab.dirty = false;
    await store.save(tab.state, tab.text).catch((error) => ((tab.dirty = true), Promise.reject(error)));
    await (tab.state === "vimrc" ? applyVimrc() : loadKeys());
    if (!problem) report(`${title(tab)} saved and applied.`);
    await flush();
    return true;
  }
  const before = tab.text;
  if (!(await session.save(tab.id, saveAs, to))) return false;
  if (reviewing?.id === tab.id) stopReview();
  // Saving an unedited tab whose file had just been rewritten takes the new text instead.
  if (tab.text !== before && !tab.dirty && editor.shown === tab.id) retake(tab);
  void editor.setLanguage(tab);
  await flush();
  return true;
}

async function closeTab(id: string, force = false) {
  sync();
  const last = session.tabs.length === 1;
  if (!(await session.close(id, force))) return flip();
  editor.drop(id);
  readingAt.delete(id);
  dropPage(id);
  show(session.activeId);
  // Closing the last card closes the window, as it does in Notepad and every browser.
  if (last) store.quit();
}

/**
 * `:q`. On the last card it just leaves; the text is kept either way, so there is nothing to ask.
 * `:q!`, or `:q` with the setting on, closes any other card without asking.
 */
function quitCard(force = false) {
  if (session.tabs.length === 1) store.quit();
  else void closeTab(session.activeId, force || settings.quitWithoutAsking);
}

function reopenTab() {
  sync();
  const tab = session.reopen();
  if (tab) show(tab.id);
  else report("No tab was closed since slate started.");
}

/** Ctrl+1 to Ctrl+8 pick a tab by position; Ctrl+9 is always the last one, as in browsers. */
function goToTab(n: number) {
  const target = n === 9 ? session.tabs.at(-1) : session.tabs[n - 1];
  if (target && (target !== session.active || settingsOpen)) (sync(), show(target.id));
}

/** Text size, for writing and reading alike. 0 puts it back to the default. */
function zoom(step: number) {
  change({ fontSize: step ? settings.fontSize + step : 14 });
}
// The webview would zoom the whole window, chrome included. Only the text should grow.
addEventListener("wheel", (e) => (e.ctrlKey || mod(e)) && (e.preventDefault(), zoom(e.deltaY < 0 ? 1 : -1)), { passive: false });

function cycle(step: number) {
  const { tabs } = session;
  const next = tabs[(tabs.indexOf(session.active) + step + tabs.length) % tabs.length];
  if (next !== session.active) (sync(), show(next.id));
}

// ---- Settings ----

function applySettings() {
  const root = document.documentElement.style;
  root.colorScheme = settings.theme === "system" ? "light dark" : settings.theme;
  // Each chosen font goes in front of the stylesheet's own stack, which stays as the fallback.
  const stacks = {
    "--mono": [settings.fontFamily, '"Cascadia Mono", Consolas, "SF Mono", Menlo, monospace'],
    "--hand": [settings.headingFont, '"Excalifont", "Segoe Print", cursive'],
    "--ui": [settings.uiFont, '"Assistant", "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif'],
  };
  for (const [token, [chosen, fallback]] of Object.entries(stacks)) {
    const font = chosen.replace(/["\\;{}]/g, "").trim();
    if (font) root.setProperty(token, `"${font}", ${fallback}`);
    else root.removeProperty(token);
  }
  root.setProperty("--size", `${settings.fontSize}px`);
  document.body.classList.toggle("zen", settings.zen);
}

const form = $<HTMLFormElement>("settings-form");
let fonts: FontFamily[] = [];
/** Asking for every installed font takes the system up to a third of a second, so only Settings asks, once. */
async function loadFonts() {
  if (fonts.length) return;
  fonts = await store.listFonts().catch(() => []);
  fillForm();
}
function fillForm() {
  for (const picker of form.querySelectorAll<HTMLSelectElement>("select")) {
    const group = (label: string, names: string[]) => {
      const el = Object.assign(document.createElement("optgroup"), { label });
      el.append(...names.map((name) => new Option(name, name)));
      return el;
    };
    // Nerd Font builds with double-width icons don't flag themselves monospace, so the name counts too.
    const isMono = (f: { name: string; mono: boolean }) => f.mono || /mono|code|consol|courier|nerd font|\bNF[MP]?\b/i.test(f.name);
    const mono = fonts.filter(isMono).map((f) => f.name);
    const rest = fonts.filter((f) => !isMono(f)).map((f) => f.name);
    // Whatever is already chosen stays pickable, even a font that has since been uninstalled.
    const chosen = settings[picker.name as "fontFamily" | "headingFont" | "uiFont"];
    const missing = chosen && !fonts.some((f) => f.name === chosen) ? [new Option(chosen, chosen)] : [];
    picker.replaceChildren(
      new Option(`Default (${picker.name === "fontFamily" ? defaultMono : picker.dataset.default})`, ""),
      ...missing,
      // The writing font leads with monospace; the other two are usually proportional.
      ...(picker.name === "fontFamily" ? [group("Monospace", mono), group("Everything else", rest)] : [group("Proportional", rest), group("Monospace", mono)]),
    );
  }
  for (const [key, value] of Object.entries(settings)) {
    const field = form.elements.namedItem(key);
    if (field instanceof RadioNodeList) field.value = String(value);
    else if (field instanceof HTMLInputElement && field.type === "checkbox") field.checked = Boolean(value);
    else if (field instanceof HTMLInputElement || field instanceof HTMLSelectElement) field.value = String(value);
  }
}
form.addEventListener("input", () => {
  const read: Record<string, unknown> = {};
  for (const key of Object.keys(settings)) {
    const field = form.elements.namedItem(key);
    if (field instanceof RadioNodeList || field instanceof HTMLSelectElement) read[key] = field.value;
    else if (field instanceof HTMLInputElement) {
      read[key] = field.type === "checkbox" ? field.checked : field.type === "number" ? field.valueAsNumber || undefined : field.value;
    }
  }
  change(read, false);
});

/** The one way settings change, whether from the Settings face or from a command. */
function change(patch: Partial<Settings> | Record<string, unknown>, refill = true) {
  const vimWasOn = settings.vim;
  settings = parseSettings(JSON.stringify({ ...settings, ...patch }));
  applySettings();
  editor.configure(settings);
  if (settings.vim && !vimWasOn) void applyVimrc();
  editor.view.requestMeasure();
  if (refill && settingsOpen) fillForm(); // not while the form itself is the source: it would pull the control out from under the user
  void store.save("settings", JSON.stringify(settings, null, 2)).catch(report);
}
form.addEventListener("submit", (e) => e.preventDefault());

// ---- The reading face ----

const reader = $("reader");
/** Documents are full of stray % signs, and decodeURIComponent throws on them. */
function unescaped(text: string) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}
function follow(e: MouseEvent) {
  const link = (e.target as Element).closest("a");
  if (!link) return;
  e.preventDefault(); // a link must never navigate the app itself away
  const href = link.getAttribute("href") ?? "";
  const cited = lineReference(unescaped(href));
  if (href.startsWith("#")) inPage(unescaped(href.slice(1)))?.scrollIntoView();
  else if (cited) void openAtLine(cited.path, cited.line).catch(report);
  else if (/^(https?|mailto):/i.test(href)) store.openExternal(href);
  else {
    const path = resolveLink(session.active.path, href);
    if (path) void openFiles([path]);
  }
}
/**
 * Opens a file an agent cited, at the line. Agents write paths from the project's root as often as
 * from the file they are writing in, so every folder above the document is tried, nearest first.
 */
async function openAtLine(cited: string, line: number) {
  let found = /^([a-z]:[\\/]|\/)/i.test(cited) ? cited : null;
  let from = session.active.path;
  while (!found && from) {
    const path = resolveLink(from, encodeURI(cited.replace(/\\/g, "/")));
    const stamp = path && (await store.stamp(path).catch(() => null));
    if (stamp && stamp !== "not granted") found = path;
    const up = from.replace(/[\\/][^\\/]*$/, "");
    from = up !== from && /[\\/]/.test(up) ? up : null;
  }
  if (!found) return report(`Couldn't find ${cited} beside this document or in a folder above it.`);
  await openFiles([found]);
  const tab = session.active;
  if (tab.path?.toLowerCase() !== found.toLowerCase()) return; // it didn't open, and that was reported
  setReading(false);
  editor.goToLine(line);
}
reader.addEventListener("click", (e) => {
  const copy = (e.target as Element).closest?.("button.copy");
  if (!copy) return follow(e);
  const code = copy.parentElement?.querySelector("code")?.textContent ?? "";
  void navigator.clipboard.writeText(code).then(() => {
    copy.textContent = "Copied";
    copy.classList.add("done");
    setTimeout(() => ((copy.textContent = "Copy"), copy.classList.remove("done")), 1200);
  });
});
reader.addEventListener("auxclick", follow);
reader.addEventListener("keydown", (e) => {
  if (e.ctrlKey || e.altKey || e.metaKey) return;
  const page = reader.clientHeight;
  const moves: Record<string, number> = { j: 60, k: -60, d: page / 2, u: -page / 2, " ": page * 0.9, g: -1e9, G: 1e9 };
  if (e.key in moves) (e.preventDefault(), reader.scrollBy({ top: moves[e.key] }));
  else if (e.key === "/") (e.preventDefault(), openFind());
  else if (e.key === "n" || e.key === "N") (e.preventDefault(), stepFind(e.key === "n" ? 1 : -1));
  else if (["Escape", "e", "i"].includes(e.key)) (e.preventDefault(), setReading(false));
});

// ---- Outline: the headings of the page being read, as an island you can jump from ----

const outline = $("outline");
function toggleOutline(open = outline.hidden) {
  const tab = session.active;
  if (!open || settingsOpen || !tab.reading) return void (outline.hidden = true);
  page.finish();
  const headings = [...page.el.querySelectorAll<HTMLHeadingElement>("h1, h2, h3, h4, h5, h6")];
  outline.replaceChildren(
    ...(headings.length
      ? headings.map((h) => {
          const a = document.createElement("a");
          a.href = "#" + h.id;
          a.dataset.level = h.tagName[1];
          a.textContent = h.textContent ?? "";
          return a;
        })
      : [Object.assign(document.createElement("p"), { textContent: "No headings in this page." })]),
  );
  outline.hidden = false;
  markCurrentHeading();
  outline.querySelector<HTMLElement>("a[aria-current='true'], a")?.focus();
}
outline.addEventListener("click", (e) => {
  const a = (e.target as Element).closest("a");
  if (!a) return;
  e.preventDefault();
  inPage(unescaped(a.getAttribute("href")!.slice(1)))?.scrollIntoView({ block: "start" });
  reader.focus();
  markCurrentHeading();
});
outline.addEventListener("keydown", (e) => {
  const links = [...outline.querySelectorAll<HTMLAnchorElement>("a")];
  const at = links.indexOf(document.activeElement as HTMLAnchorElement);
  if (e.key === "ArrowDown" || e.key === "j") (e.preventDefault(), links[Math.min(at + 1, links.length - 1)]?.focus());
  else if (e.key === "ArrowUp" || e.key === "k") (e.preventDefault(), links[Math.max(at - 1, 0)]?.focus());
  else if (e.key === "Escape") (e.preventDefault(), toggleOutline(false), reader.focus());
});
/** The heading last scrolled past is the current one. */
function markCurrentHeading() {
  if (outline.hidden) return;
  // The last heading that has reached the top of the view. Before any has, the first one; at
  // the very bottom, the last one, since a short final section can never scroll to the top.
  const headings = [...page.el.querySelectorAll("h1, h2, h3, h4, h5, h6")];
  const top = reader.getBoundingClientRect().top + 80;
  const atBottom = reader.scrollTop + reader.clientHeight >= reader.scrollHeight - 2;
  let current: Element | null = atBottom ? headings.at(-1) ?? null : headings[0] ?? null;
  if (!atBottom) for (const h of headings) if (h.getBoundingClientRect().top <= top) current = h;
  for (const a of outline.querySelectorAll("a")) a.ariaCurrent = String(current !== null && a.getAttribute("href") === "#" + current.id);
}
reader.addEventListener("scroll", markCurrentHeading);

// ---- Find in the Read face. The editor has CodeMirror's own; this one marks matches in the page. ----

const find = $("find");
const findInput = find.querySelector("input")!;
let matches: HTMLElement[] = [];
let matchAt = -1;
function openFind() {
  if (settingsOpen || !session.active.reading) return;
  find.hidden = false;
  findInput.select();
}
function closeFind() {
  find.hidden = true;
  clearMatches();
  reader.focus();
}
function clearMatches() {
  const touched = new Set(matches.map((m) => m.parentNode!));
  for (const m of matches) m.replaceWith(...m.childNodes);
  for (const parent of touched) parent.normalize();
  matches = [];
  matchAt = -1;
  find.querySelector(".count")!.textContent = "";
}
/** Wraps every case-insensitive occurrence in the page's text nodes in <mark>. Plain text only, never inside <pre>'s buttons. */
function runFind() {
  clearMatches();
  const needle = findInput.value.trim().toLowerCase();
  if (!needle) return;
  page.finish();
  const walker = document.createTreeWalker(page.el, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.parentElement?.closest("button") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  const texts: Text[] = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) texts.push(n as Text);
  for (const text of texts) {
    let hay = text.data.toLowerCase();
    let node: Text = text;
    let from = hay.indexOf(needle);
    while (from >= 0) {
      const hit = node.splitText(from);
      const rest = hit.splitText(needle.length);
      const mark = document.createElement("mark");
      hit.replaceWith(mark);
      mark.append(hit);
      matches.push(mark);
      node = rest;
      hay = node.data.toLowerCase();
      from = hay.indexOf(needle);
    }
  }
  stepFind(1);
}
function stepFind(dir: number) {
  if (find.hidden && findInput.value.trim()) (find.hidden = false), runFind();
  if (!matches.length) return void (find.querySelector(".count")!.textContent = findInput.value.trim() ? "0" : "");
  matches[matchAt]?.classList.remove("current");
  matchAt = (matchAt + dir + matches.length) % matches.length;
  matches[matchAt].classList.add("current");
  matches[matchAt].scrollIntoView({ block: "center" });
  find.querySelector(".count")!.textContent = `${matchAt + 1}/${matches.length}`;
}
findInput.addEventListener("input", runFind);
findInput.addEventListener("keydown", (e) => {
  e.stopPropagation();
  if (e.key === "Enter") (e.preventDefault(), stepFind(e.shiftKey ? -1 : 1));
  else if (e.key === "Escape") (e.preventDefault(), closeFind());
});
for (const b of find.querySelectorAll<HTMLButtonElement>("button")) b.onclick = () => stepFind(Number(b.dataset.dir));

// ---- Chrome ----

$("open").onclick = () => void openFiles();
$("save").onclick = () => void save().catch(report);
$("state").onclick = () => void (reviewing ? stopReview() : review());
for (const b of $("review").querySelectorAll<HTMLButtonElement>("[data-dir]")) b.onclick = () => editor.goToChange(b.dataset.dir === "1" ? 1 : -1);
$("revert-all").onclick = () => void revert().then(focusFace);
$("review-done").onclick = () => (stopReview(), focusFace());
$("minimize").onclick = () => store.minimize();
$("maximize").onclick = () => store.toggleMaximize();
$("quit").onclick = () => store.quit();
$("open-settings").onclick = () => toggleSettings();
if (OS === "mac") for (const key of document.querySelectorAll("#keys dt, #keys dd, #actions [title]")) {
  if (key instanceof HTMLElement && key.title) key.title = keyLabel(key.title);
  else key.textContent = keyLabel(key.textContent ?? "");
}
for (const radio of faceSwitch) {
  radio.onchange = () => setReading(radio.value === "read");
}

// These win over vim's own Ctrl+O / Ctrl+N / Ctrl+W. In a notepad, Ctrl+S has to mean save.
const vimOwns = new Set(["ctrl+w", "ctrl+o", "ctrl+n", "ctrl+t", "ctrl+e"]);
const shortcuts: Record<string, () => unknown> = {
  "ctrl+s": () => save().catch(report),
  "ctrl+shift+s": () => save(true).catch(report),
  "ctrl+o": () => openFiles(),
  "ctrl+n": newTab,
  "ctrl+t": newTab,
  "ctrl+w": () => closeTab(session.activeId),
  "ctrl+shift+t": reopenTab,
  "ctrl+tab": () => cycle(1),
  "ctrl+shift+tab": () => cycle(-1),
  "ctrl+e": () => setReading(settingsOpen ? Boolean(session.active.reading) : !session.active.reading),
  "ctrl+,": () => toggleSettings(),
  "ctrl+shift+o": () => toggleOutline(),
  "ctrl+=": () => zoom(1),
  "ctrl+shift++": () => zoom(1),
  "ctrl+-": () => zoom(-1),
  "ctrl+0": () => zoom(0),
  ...Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => [`ctrl+${n}`, () => goToTab(n)])),
  "ctrl+shift+p": () => palette.open(),
  f1: () => palette.open(),
  // Ctrl+C and Ctrl+V are vim's with Vim keys on. These work in every mode, as in a terminal.
  "ctrl+shift+c": copy,
  "ctrl+shift+v": paste,
};

// keys.json: "ctrl+shift+c": "copy" binds a key to a command (with its argument after a space),
// "" frees a key for vim or the webview. It wins over the defaults above, vim's keys included.
let userKeys: Record<string, string> = {};
const KEYS_STARTER = JSON.stringify(
  {
    "//": 'Key: command. Commands are the names in Ctrl+Shift+P, with an argument after a space. Modifiers: ctrl, alt, shift, e.g. "ctrl+shift+1", "alt+k". On a Mac, ctrl means Command. "" frees a key. Saved keys apply at once.',
    "ctrl+shift+c": "copy",
    "ctrl+shift+v": "paste",
  },
  null,
  2,
);
/** "Shift+Ctrl+X" and "ctrl+shift+x" are the same binding. */
function canonical(combo: string) {
  const parts = combo.toLowerCase().replace(/\s/g, "").replace(/\b(cmd|command)\+/g, "ctrl+").split(/\+(?!$)/);
  const key = parts.pop() ?? "";
  return ["ctrl", "alt", "shift"].filter((m) => parts.includes(m)).map((m) => m + "+").join("") + key;
}

// Punctuation by key position, so Shift doesn't turn "ctrl+shift+=" into "ctrl+shift++".
const PUNCT: Record<string, string> = {
  Minus: "-", Equal: "=", BracketLeft: "[", BracketRight: "]", Semicolon: ";", Quote: "'",
  Comma: ",", Period: ".", Slash: "/", Backslash: "\\", Backquote: "`",
};
/** The keys.json name of a key press. Letters follow the layout; digits and punctuation follow the key, not what Shift or Alt typed. */
function pressed(e: KeyboardEvent) {
  const key = /^[a-z]$/i.test(e.key) ? e.key : /^(Key|Digit)/.test(e.code) ? e.code.slice(e.code[0] === "K" ? 3 : 5) : PUNCT[e.code] ?? e.key;
  return `${mod(e) ? "ctrl+" : ""}${e.altKey ? "alt+" : ""}${e.shiftKey ? "shift+" : ""}${key.toLowerCase()}`;
}

async function loadKeys() {
  const text = await store.load("keys").catch(() => null);
  try {
    const parsed: unknown = JSON.parse(text ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("it should be one { } object");
    const next: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (key.startsWith("//")) continue;
      if (typeof value !== "string" || (value && !resolve(commands, value))) throw new Error(`no command called "${value}" for ${key}`);
      next[canonical(key)] = value;
    }
    userKeys = next;
  } catch (error) {
    report(`keys.json: ${String(error).replace(/^(Syntax)?Error: /, "")}`);
  }
}

/** keys.json opens as a tab, or in whatever the system opens .json with. */
async function openKeys(where: string) {
  let text = await store.load("keys").catch(() => null);
  if (text === null) await store.save("keys", (text = KEYS_STARTER));
  if (where === "editor") return store.openState("keys").catch(report);
  showState("keys", text);
}

/** The vimrc or keys.json tab. One left open without edits takes the file's text, which may have changed elsewhere. */
function showState(state: "vimrc" | "keys", text: string) {
  let tab = session.tabs.find((t) => t.state === state);
  if (tab && !tab.dirty && tab.text !== text) (editor.drop(tab.id), (tab.text = text));
  tab ??= Object.assign(session.newTab(), { state, text });
  show(tab.id);
}
$("keys-here").onclick = () => void openKeys("");
$("keys-out").onclick = () => void openKeys("editor");

const typingIn = (e: Event) => (e.target as Element).closest?.("input, select");

async function copy() {
  const { state } = editor.view;
  const text =
    settingsOpen || session.active.reading
      ? String(getSelection() ?? "")
      : state.selection.ranges.map((r) => state.sliceDoc(r.from, r.to)).filter(Boolean).join("\n");
  if (text) await store.writeClipboard(text).catch(report);
}

async function paste() {
  if (settingsOpen || session.active.reading) return;
  const text = (await store.readClipboard().catch(() => "")).replace(/\r\n?/g, "\n");
  if (!text) return;
  editor.view.dispatch(editor.view.state.replaceSelection(text), { scrollIntoView: true, userEvent: "input.paste" });
  editor.view.focus();
}

// The webview's own menu (Back, Refresh, Save as, Print) has no business here. Where text can be
// selected or typed, the menu stays, because that is where Copy and Paste live.
addEventListener("contextmenu", (e) => {
  const typing = (e.target as Element).closest?.(".cm-content, input, select");
  if (!typing && getSelection()?.isCollapsed !== false) e.preventDefault();
});

addEventListener(
  "keydown",
  (e) => {
    if (mod(e) && !e.shiftKey && e.key.toLowerCase() === "f" && !settingsOpen && session.active.reading) {
      e.preventDefault();
      return openFind();
    }
    // F5 and Ctrl+R would reload the page and throw away every tab's undo history. With vim keys
    // on, Ctrl+R inside the editor is redo, and vim cancels the reload itself.
    const reload = e.key === "F5" || (mod(e) && e.key.toLowerCase() === "r");
    if (reload && !(settings.vim && (e.target as Element).closest?.(".cm-editor"))) return e.preventDefault();
    // Command+Tab is macOS's own, so tabs cycle with the real Control key there too.
    const combo = `${mod(e) || (e.ctrlKey && e.key === "Tab") ? "ctrl+" : ""}${e.shiftKey ? "shift+" : ""}${e.key.toLowerCase()}`;
    const bound = userKeys[pressed(e)];
    if (bound === "") return;
    if (bound) {
      const found = resolve(commands, bound);
      if (!found || ((found.command.name === "copy" || found.command.name === "paste") && typingIn(e))) return;
      e.preventDefault();
      e.stopPropagation();
      return void found.command.run(found.arg);
    }
    // In the command bar, find box and settings fields, copy and paste stay the webview's own.
    if ((combo === "ctrl+shift+c" || combo === "ctrl+shift+v") && typingIn(e)) return;
    // With Vim keys on, these mean delete-word, jump back, complete, indent and scroll. :q :e
    // :new and :md do what the shortcuts did, so inside the editor vim keeps its keys.
    if (settings.vim && OS !== "mac" && vimOwns.has(combo) && (e.target as Element).closest?.(".cm-editor")) return;
    const action = (!e.altKey && shortcuts[combo]) || (settingsOpen && e.key === "Escape" && (() => toggleSettings(false)));
    if (!action) return;
    e.preventDefault();
    e.stopPropagation();
    action();
  },
  true,
);

// ---- Commands: one table behind the command bar, the vim ":" line and the ex commands ----

/** A path typed after :e or :w, taken relative to the file in the active tab. Absolute paths pass through. */
const typedPath = (arg: string) => (arg ? (/^([a-z]:[\\/]|[\\/])/i.test(arg) ? arg : resolveLink(session.active.path, arg)) : null);
const onOff = (on: boolean) => (on ? "on" : "off");

const commands: Command[] = [
  { name: "w", aliases: ["write", "save"], hint: "Save to a file", keys: "Ctrl S", run: (arg) => save(false, typedPath(arg) ?? undefined).catch(report) },
  { name: "saveas", hint: "Save under a new name", keys: "Ctrl Shift S", run: () => save(true).catch(report) },
  { name: "e", aliases: ["edit", "open"], hint: "Open a file", keys: "Ctrl O", run: (arg) => arg === "!" ? revert() : openFiles(typedPath(arg) ? [typedPath(arg)!] : undefined) },
  { name: "changes", aliases: ["diff"], hint: "Show what changed since the last save, and undo any of it", run: () => (reviewing ? stopReview() : review()) },
  { name: "revert", aliases: ["e!"], hint: "Go back to the last save, dropping every change since", run: revert },
  { name: "new", aliases: ["tabnew"], hint: "New tab", keys: "Ctrl N", run: newTab },
  // vim hands `:q!` over as q with "!" for its argument; the command bar sees the separate q! below.
  { name: "q", aliases: ["quit", "close"], hint: "Close this tab", keys: "Ctrl W", run: (arg) => quitCard(arg === "!") },
  { name: "q!", hint: "Close this tab without asking, unsaved edits and all", run: () => quitCard(true) },
  { name: "reopen", aliases: ["undoclose"], hint: "Bring back the tab closed last", keys: "Ctrl Shift T", run: reopenTab },
  { name: "wq", aliases: ["x"], hint: "Save, then close this tab", run: () => save().then((saved) => saved && quitCard(), report) },
  { name: "qa", aliases: ["qall", "exit"], hint: "Quit slate. Every tab is kept.", run: () => store.quit() },
  { name: "md", aliases: ["read"], hint: "Flip between Write and Read", keys: "Ctrl E", run: () => setReading(settingsOpen ? Boolean(session.active.reading) : !session.active.reading) },
  { name: "zen", aliases: ["centered", "center"], hint: "Centre the text in a column", run: () => change({ zen: !settings.zen }) },
  { name: "vim", hint: "Turn Vim keys on or off", run: () => (change({ vim: !settings.vim }), report(`Vim keys are ${onOff(settings.vim)}.`)) },
  { name: "wrap", hint: "Wrap long lines, or don't", run: () => change({ wrap: !settings.wrap }) },
  { name: "numbers", aliases: ["nu"], hint: "Show or hide line numbers", run: () => change({ lineNumbers: !settings.lineNumbers }) },
  { name: "copy", aliases: ["yank"], hint: "Copy the selection to the system clipboard", keys: "Ctrl Shift C", run: copy },
  { name: "paste", hint: "Paste from the system clipboard", keys: "Ctrl Shift V", run: paste },
  { name: "keys", hint: "Rebind shortcuts in keys.json. keys editor opens it in your own editor", run: (arg) => openKeys(arg) },
  { name: "vimrc", hint: "Open your vimrc: mappings and :set lines that run at every start", run: () => void openVimrc() },
  {
    name: "ws",
    aliases: ["workspace"],
    hint: "Switch project: ws home, ws <name>. ws forget <name> takes one off the list",
    run(arg) {
      const wanted = arg.toLowerCase();
      if (wanted === "forget" || wanted.startsWith("forget ")) return void forget(wanted.slice(7).trim());
      const found = wanted === "home" ? HOME : index.list.find((w) => wanted && w.name.toLowerCase().startsWith(wanted))?.id;
      if (found) void switchTo(found);
      else report(index.list.length ? `Workspaces: home, ${index.list.map((w) => w.name).join(", ")}` : "No workspaces yet. Run slate -w inside a project folder to start one.");
    },
  },
  { name: "outline", aliases: ["toc", "headings"], hint: "Headings of the page you are reading", keys: "Ctrl Shift O", run: () => toggleOutline(true) },
  { name: "find", hint: "Find in the page", keys: "Ctrl F", run: () => (session.active.reading ? openFind() : editor.view.focus()) },
  { name: "settings", hint: "Fonts, theme and the rest", keys: "Ctrl ,", run: () => toggleSettings(true) },
];

function focusFace() {
  if (settingsOpen) return;
  if (session.active.reading) $("reader").focus();
  else editor.view.focus();
}

const palette = new Palette($("palette"), commands, {
  vim: () => settings.vim,
  closed: focusFace,
  // Not one of ours. With Vim keys on it may well be one of vim's: :s/a/b/, :42, :sort, :noh.
  fallback(input) {
    const cm = settings.vim && getCM(editor.view);
    if (cm) Vim.handleEx(cm as Parameters<typeof Vim.handleEx>[0], input); // the library types getCM and handleEx inconsistently
    else report(`No command called "${input.trim().split(/\s/)[0]}". ${keyLabel("Ctrl+Shift+P")} lists them all.`);
  },
});

// In normal mode ":" opens the command bar instead of vim's bare prompt. Visual mode keeps vim's
// own, because it pre-fills the '<,'> range. The ex definitions make every command reachable
// from there, and from user mappings, too.
Vim.defineAction("slateCommands", () => palette.open());

// ---- Vim extras: clipboard, :set options, and a vimrc ----

// Yanks reach the system clipboard, and "* means the same as "+. With clipboard=unnamedplus (the
// default here, since copying into an agent's terminal is what this app is for) the unnamed
// register mirrors to the clipboard too; :set clipboard= turns that off.
Vim.defineOption("clipboard", "unnamedplus", "string", ["cb"]);
/** The last yank's clipboard write. p waits for it, so yy then p never reads the clipboard from before. */
let clipboardWrite: Promise<unknown> = Promise.resolve();
{
  const registers = Vim.getRegisterController() as unknown as { pushText: (...args: unknown[]) => void };
  const push = registers.pushText.bind(registers);
  registers.pushText = (name: unknown, operator: unknown, text: unknown, ...rest: unknown[]) => {
    const aliased = name === "*" ? "+" : name;
    push(aliased, operator, text, ...rest);
    const mirror = aliased === "+" || (!aliased && clipboardIsUnnamed());
    if (mirror && typeof text === "string") clipboardWrite = store.writeClipboard(text).catch(() => {});
  };
}
function clipboardIsUnnamed() {
  return String(Vim.getOption("clipboard") ?? "").includes("unnamed");
}
// p and P read the system clipboard, so text copied in another app pastes. Text slate yanked itself
// keeps its register's shape (a yy pastes as a line); text from elsewhere is a line if it ends in one.
type Actions = { continuePaste(cm: unknown, args: unknown, vim: unknown, text: string, register: unknown): void };
type Register = { toString(): string; linewise?: boolean; blockwise?: boolean };
Vim.defineAction("paste", function (this: Actions, cm: unknown, args: { registerName?: string }, vim: unknown) {
  const registers = Vim.getRegisterController() as unknown as { getRegister(name?: string): Register };
  const name = args.registerName === "*" ? "+" : args.registerName;
  const register = registers.getRegister(name);
  if (name !== "+" && (name || !clipboardIsUnnamed())) return this.continuePaste(cm, args, vim, register.toString(), register);
  void clipboardWrite.then(() => store.readClipboard()).then(
    (text) => {
      if (!text || text === register.toString()) this.continuePaste(cm, args, vim, register.toString(), register);
      else this.continuePaste(cm, args, vim, text.replace(/\r\n?/g, "\n"), { linewise: text.endsWith("\n"), blockwise: false });
    },
    () => this.continuePaste(cm, args, vim, register.toString(), register),
  );
} as unknown as Parameters<typeof Vim.defineAction>[1]);
const boolOption = (name: string, aliases: string[], key: "relativeNumbers" | "lineNumbers" | "wrap") =>
  Vim.defineOption(name, settings[key], "boolean", aliases, (on?: boolean) => {
    if (on === undefined) return settings[key];
    if (on !== settings[key]) change({ [key]: on });
  });
boolOption("relativenumber", ["rnu"], "relativeNumbers");
boolOption("number", ["nu"], "lineNumbers");
boolOption("wrap", [], "wrap");

const VIMRC_STARTER = [
  '" slate runs each line of this file through vim\'s ":" at every start.',
  '" Mappings, options, and slate\'s own commands all work here. Lines starting with " are comments.',
  '"',
  '" imap jk <Esc>',
  '" nmap H ^',
  '" nmap L $',
  '" set relativenumber',
  '" set clipboard=',
  "",
].join("\n");

/** Runs the vimrc through vim's ex line, one line at a time. A bad line is reported, not fatal. */
async function applyVimrc() {
  const cm = settings.vim && getCM(editor.view);
  if (!cm) return;
  const text = (await store.load("vimrc").catch(() => null)) ?? "";
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('"')) continue;
    try {
      Vim.handleEx(cm as Parameters<typeof Vim.handleEx>[0], line);
    } catch (error) {
      report(`vimrc: ${line}: ${String(error).replace(/^Error: /, "")}`);
    }
  }
}

/** The vimrc is edited in slate itself, as a tab whose save writes the state file and re-applies it. */
async function openVimrc() {
  showState("vimrc", (await store.load("vimrc").catch(() => null)) ?? VIMRC_STARTER);
}
Vim.mapCommand(":", "action", "slateCommands", {}, { context: "normal" });
for (const command of commands) {
  for (const name of [command.name, ...(command.aliases ?? [])]) {
    if (!/^\w+$/.test(name)) continue; // vim's ex parser only reads word characters as a command name
    Vim.defineEx(name, name, (_cm: unknown, params: { argString?: string }) => void command.run(params.argString?.trim() ?? ""));
  }
}

applySettings();
await session.restore();
if (launch.files.length || launch.workspace) await receive(launch);
else show(session.activeId);
if (!launch.background) store.showWindow();
performance.mark("ready");
void showSetAside();
store.onQuit(flush);
void applyVimrc();
void loadKeys();

// `slate add` with nothing running: file the tabs and leave without ever showing a window.
// Unless someone opens slate for real in that moment, in which case stay.
let leaving = launch.background;
// One arrival at a time: two `slate add`s into the same unseen workspace would each read its
// tab set, add their file and write it back, and the second write would drop the first file.
let receiving = Promise.resolve();
store.onFiles((next) => {
  if (!next.background && leaving) ((leaving = false), store.showWindow());
  receiving = receiving.then(() => receive(next)).catch(report);
});
if (leaving) {
  // Filed unseen. If that wasn't the workspace the user will come back to, flag it on the switcher.
  if (session.name !== index.current && !index.unread.includes(session.name)) index.unread.push(session.name);
  await Promise.all([flush(), saveIndex()]).catch(() => {});
  store.quit();
} else {
  arrive();
}
