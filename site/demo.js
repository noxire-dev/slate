// The hero runs slate's real front end (`bun run site` builds it into app/). This page only fills in a
// few tabs on a first visit, and stands in for Windows around it. What you type stays in localStorage.
const $ = (id) => document.getElementById(id);
const demo = $("demo"), app = $("app"), toggle = $("toggle"), reopen = $("reopen"), says = $("says");

const PLAN = `# Move sessions to SQLite

Sessions live in memory, so every deploy signs everyone out. This moves them to a table and keeps the cookie as it is.

- [x] Add the \`sessions\` table and its index
- [x] Read through the new store, see \`src/auth/session.ts:42\`
- [ ] Backfill nothing: old sessions expire on their own
- [ ] Delete the in-memory map

\`\`\`ts
export async function find(id: string): Promise<Session | null> {
  const row = await db.get("select * from sessions where id = ?", id);
  return row && row.expires > Date.now() ? parse(row) : null;
}
\`\`\`

| Step | Risk | Undo |
|---|---|---|
| Add table | none | drop it |
| Switch reads | one slow query | flag off |
| Delete map | signs out stragglers | redeploy |
`;
const CODE = `import { db } from "../db";

export interface Session {
  id: string;
  user: string;
  expires: number;
}

interface Row {
  id: string;
  user_id: string;
  expires: number;
}

const WEEK = 7 * 24 * 60 * 60 * 1000;

function parse(row: Row): Session {
  return { id: row.id, user: row.user_id, expires: row.expires };
}

export async function create(user: string): Promise<Session> {
  const session = { id: crypto.randomUUID(), user, expires: Date.now() + WEEK };
  await db.run(
    "insert into sessions (id, user_id, expires) values (?, ?, ?)",
    session.id,
    session.user,
    session.expires,
  );
  return session;
}

export async function end(id: string): Promise<void> {
  await db.run("delete from sessions where id = ?", id);
}

export async function sweep(): Promise<void> {
  await db.run("delete from sessions where expires < ?", Date.now());
}

// Expired reads as signed out. The sweep is only housekeeping.
export async function find(id: string): Promise<Session | null> {
  const row = await db.get<Row>("select * from sessions where id = ?", id);
  return row && row.expires > Date.now() ? parse(row) : null;
}
`;
const REVIEW = `# Review: sessions in SQLite

Good to merge once the first point is settled.

1. \`src/auth/session.ts:36\` sweeps every expired row in one go. Fine today, slow at a million rows.
2. The cookie is untouched, so nobody is signed out by this change.
`;
const NOTE = `Type here, then close slate. It won't ask you anything.

PLAN.md was written by an agent. Have a look.

session.ts has changes nobody saved. Open it and click Edited, at the bottom.

`;

const REPORT = `# Test report: sessions

**214 passed, 1 failed.** The failure is real.

| Suite | Passed | Failed |
|---|---|---|
| auth | 61 | 1 |
| cart | 88 | 0 |
| search | 65 | 0 |

\`src/auth/session.ts:17\` lets a session live too long. The test expects a week.
`;
const README = `# shop

A small shop, made up for this page. Nothing here is real, and nothing you type leaves your browser.
`;

const FOLDER = "C:\\work\\shop\\";
const DAY = "7 * 24 * 60"; // what session.ts has on disk; the tab holds an edit nobody saved
const EDITED = CODE.replace(DAY, "30 * 24 * 60").replace('id = ?", id);\n  return row', 'id = ?", id);\n  console.log("find", id, row);\n  return row');
const put = (path, text) => localStorage.setItem(`file:${path}`, text);
const get = (path) => localStorage.getItem(`file:${path}`);

/** Private windows and strict settings can refuse storage. The demo still opens, on an empty tab. */
function fill() {
  try {
    if (localStorage.getItem("session")) return;
    const file = (id, name, text, more) => {
      put(FOLDER + name, text);
      return { id, path: FOLDER + name, dirty: false, cursor: 0, crlf: false, ...more };
    };
    const tabs = [
      { id: "note", path: null, text: NOTE, dirty: false, cursor: NOTE.length, crlf: false },
      file("plan", "PLAN.md", PLAN, { reading: true }),
      file("code", "src\\auth\\session.ts", CODE, { text: EDITED, dirty: true }),
      file("review", "review.md", REVIEW, { reading: true, unread: true }),
    ];
    put(FOLDER + "README.md", README);
    localStorage.setItem("settings", JSON.stringify({ theme: "light" }));
    localStorage.setItem("session", JSON.stringify({ active: "note", tabs }));
  } catch {}
}

// slate puts the caret in its editor when it starts. On page load that would swallow the visitor's
// scroll keys, so it is handed back until they point at the window or open it themselves.
let invited = false;
app.addEventListener("pointerover", () => (invited = true));
addEventListener("blur", () => setTimeout(() => {
  if (!invited && document.activeElement === app) app.blur();
}));

// ---- The window ----

function open(byClick) {
  invited ||= byClick;
  if (demo.dataset.state !== "minimized") {
    fill();
    app.src = "app/index.html";
    if (byClick) says.textContent = "Everything is where you left it. Reload this page and it still is.";
  } else says.textContent = "Back, and it never left.";
  demo.dataset.state = "open";
  reopen.hidden = true;
  toggle.textContent = "Close slate";
}
function away(state, text) {
  demo.classList.remove("full");
  demo.dataset.state = state;
  reopen.hidden = false;
  toggle.textContent = "Open slate";
  says.textContent = text;
  if (document.activeElement === app) reopen.focus({ preventScroll: true });
}
toggle.onclick = () => {
  if (demo.dataset.state === "open") app.contentDocument?.getElementById("quit")?.click();
  else open(true);
};
reopen.onclick = () => open(true);

$("again").onclick = () => {
  // slate writes its tabs down as it leaves, so it has to be gone before they are cleared.
  app.addEventListener("load", () => {
    localStorage.clear();
    demo.dataset.state = "closed";
    step = 0;
    agent.disabled = false;
    agent.textContent = "Let an agent write";
    open(true);
    says.textContent = "Good as new. Type something, then close it.";
  }, { once: true });
  app.src = "about:blank";
};

// ---- What Windows does for slate, done by this page. `Host` in src/store.ts. ----

/** Shows a dialog and resolves with the button's value: "" for cancel, Escape included. */
function answer(dialog) {
  dialog.returnValue = "";
  dialog.showModal();
  return new Promise((done) => dialog.addEventListener("close", () => {
    app.focus();
    done(dialog.returnValue);
  }, { once: true }));
}

let deliver = () => {};
window.slateHost = {
  async confirm(message) {
    $("ask-says").textContent = message;
    return Boolean(await answer($("ask")));
  },
  async pickOpen() {
    const paths = Object.keys(localStorage).filter((key) => key.startsWith("file:")).map((key) => key.slice(5)).sort();
    $("files").replaceChildren(...paths.map((path) => Object.assign(document.createElement("button"), { value: path, textContent: path.replace(FOLDER, "") })));
    uploaded = null;
    const picked = await answer($("open-file"));
    return uploaded ?? (picked ? [picked] : []);
  },
  async pickSave(suggested) {
    const name = $("save-name");
    name.value = suggested.replace(FOLDER, "").replace(/[\\/:*?"<>|]+(?=[^\\/]*$)/g, "");
    const wait = answer($("save-file"));
    name.setSelectionRange(0, name.value.lastIndexOf(".") > 0 ? name.value.lastIndexOf(".") : name.value.length);
    if (!(await wait) || !name.value.trim()) return null;
    says.textContent = `Saved as ${name.value.trim()}, in this demo's own folder. The app writes a real file.`;
    return FOLDER + name.value.trim().replaceAll("/", "\\");
  },
  minimize: () => away("minimized", "Out of the way. Nothing closed."),
  toggleMaximize: () => demo.classList.toggle("full"),
  quit: () => away("closed", "Closed. No questions. Now open it again."),
  onFiles: (handler) => (deliver = handler),
};
// Enter in the name field presses the first button of a form, which would be Cancel.
$("save-name").onkeydown = (e) => {
  if (e.key === "Enter") (e.preventDefault(), $("save-yes").click());
};
let uploaded = null;
$("upload").onchange = async (e) => {
  const files = [...e.target.files];
  e.target.value = "";
  try {
    uploaded = await Promise.all(files.map(async (file) => (put(FOLDER + file.name, await file.text()), FOLDER + file.name)));
  } catch {
    says.textContent = "That file is too big for a browser's storage. The app has no such limit.";
  }
  $("open-file").close();
};

// ---- The agent ----

const agent = $("agent");
const tick = (task) => {
  const path = FOLDER + "PLAN.md";
  put(path, (get(path) ?? PLAN).replace(`- [ ] ${task}`, `- [x] ${task}`));
};
const work = [
  ["It ran slate add. test-report.md is waiting up there, and you never lost your place.", () => {
    put(FOLDER + "test-report.md", REPORT);
    deliver({ files: [FOLDER + "test-report.md"], read: true, scratch: false, background: true });
  }],
  ["It ticked a task in PLAN.md. Keep that tab open and press again.", () => tick("Backfill nothing")],
  ["It ticked the last one. An open file follows along by itself.", () => tick("Delete the in-memory map")],
];
let step = 0;
agent.onclick = () => {
  if (demo.dataset.state !== "open") open(true);
  const [text, act] = work[step++];
  // Just opened, slate needs a moment before it can be handed a file.
  const ready = () => (app.contentDocument?.querySelector("[role=tab]") ? (act(), (says.textContent = text)) : setTimeout(ready, 50));
  ready();
  agent.disabled = step === work.length;
  agent.textContent = agent.disabled ? "The agent is done" : "Again";
};

open(false);

const struck = $("struck");
[...struck.children].forEach((li, i) => li.style.setProperty("--i", i));
document.documentElement.classList.add("js");
new IntersectionObserver((seen, watch) => {
  if (!seen[0].isIntersecting) return;
  struck.classList.add("seen");
  watch.disconnect();
}, { threshold: 0.35 }).observe(struck);

$("copy").onclick = async (e) => {
  const button = e.currentTarget;
  try {
    await navigator.clipboard.writeText($("line").textContent);
    button.textContent = "Copied";
  } catch {
    getSelection().selectAllChildren($("line"));
    button.textContent = "Press Ctrl+C";
  }
  setTimeout(() => (button.textContent = "Copy"), 1600);
};
