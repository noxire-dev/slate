// The hero runs slate's real front end (`bun run site` builds it into app/). This page only fills in a
// few tabs on a first visit, and closes and opens the window. What you type stays in localStorage.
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
const NOTE = `Type here.

Then close slate. It won't ask you anything.

PLAN.md was written by an agent. Have a look.

`;

/** Private windows and strict settings can refuse storage. The demo still opens, on an empty tab. */
function fill() {
  try {
    if (localStorage.getItem("session")) return;
    const file = (id, path, text, more) => {
      localStorage.setItem(`file:${path}`, text);
      return { id, path, dirty: false, cursor: 0, crlf: false, ...more };
    };
    const tabs = [
      { id: "note", path: null, text: NOTE, dirty: false, cursor: NOTE.length, crlf: false },
      file("plan", "C:\\work\\shop\\PLAN.md", PLAN, { reading: true }),
      file("code", "C:\\work\\shop\\src\\auth\\session.ts", CODE),
      file("review", "C:\\work\\shop\\review.md", REVIEW, { reading: true, unread: true }),
    ];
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
app.onload = () => {
  const page = app.contentDocument;
  if (!page?.head) return;
  // A browser has no files to open and no window to minimise.
  page.head.append(Object.assign(page.createElement("style"), { textContent: "#open, #save, #minimize, #maximize { display: none !important }" }));
};
addEventListener("message", (e) => {
  if (e.origin === location.origin && e.data === "slate:quit") closed();
});

function open(byClick) {
  invited ||= byClick;
  fill();
  app.src = "app/index.html";
  demo.dataset.state = "open";
  reopen.hidden = true;
  toggle.textContent = "Close slate";
  if (byClick) says.textContent = "Everything is where you left it. Reload this page and it still is.";
}
function closed() {
  if (demo.dataset.state === "closed") return;
  demo.dataset.state = "closed";
  reopen.hidden = false;
  toggle.textContent = "Open slate";
  says.textContent = "Closed. No questions. Now open it again.";
  if (document.activeElement === app) reopen.focus({ preventScroll: true });
}
toggle.onclick = () => {
  if (demo.dataset.state === "closed") open(true);
  else app.contentDocument?.getElementById("quit")?.click();
};
reopen.onclick = () => open(true);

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
