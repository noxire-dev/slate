import { expect, test } from "bun:test";
import { Session, title } from "./session";
import type { Store } from "./store";

function fakeStore(files: Record<string, string> = {}) {
  const state = { saved: {} as Record<string, string>, files, confirmAnswer: true, confirms: 0, reads: 0, writes: 0 };
  const store: Store = {
    load: async (name) => state.saved[name] ?? null,
    save: async (name, json) => void (state.writes++, (state.saved[name] = json)),
    openState: async () => {},
    takeSetAside: async () => [],
    readClipboard: async () => "",
    writeClipboard: async () => {},
    readFile: async (path) => {
      state.reads++;
      if (!(path in files)) throw new Error("not found");
      return { text: files[path], encoding: "utf-8" };
    },
    stamp: async (path) => (path in files ? files[path] : null),
    writeFile: async (path, text) => void (files[path] = text),
    pickOpen: async () => [],
    pickSave: async () => "C:\\picked.txt",
    confirm: async () => (state.confirms++, state.confirmAnswer),
    launch: async () => ({ files: [], read: false, scratch: false, background: false }),
    showWindow() {},
    listFonts: async () => [],
    onFiles() {},
    onQuit() {},
    quit() {},
    minimize() {},
    toggleMaximize() {},
    openExternal() {},
  };
  return { store, state };
}

test("unsaved text survives quitting without saving", async () => {
  const { store } = fakeStore({ "C:\\a.ts": "on disk" });
  const first = new Session(store);
  await first.restore();
  first.active.text = "scratch thought\nsecond line";
  first.active.dirty = true;
  const file = await first.open("C:\\a.ts");
  file.text = "edited, never saved";
  file.dirty = true;
  await first.persist();

  const second = new Session(store);
  await second.restore();
  expect(second.tabs.map((t) => t.text)).toEqual(["scratch thought\nsecond line", "edited, never saved"]);
  expect(second.active.path).toBe("C:\\a.ts");
  expect(title(second.tabs[0])).toBe("scratch thought");
  expect(title({ ...second.tabs[0], text: "## Plan for Friday\nbody" })).toBe("Plan for Friday");
});

test("clean file tabs are re-read from disk, and dropped if the file is gone", async () => {
  const { store, state } = fakeStore({ "C:\\a.txt": "v1", "C:\\b.txt": "b" });
  const first = new Session(store);
  await first.restore();
  await first.open("C:\\a.txt");
  await first.open("C:\\b.txt");
  await first.persist();
  expect(state.saved.session).not.toContain("v1");

  state.files["C:\\a.txt"] = "v2";
  delete state.files["C:\\b.txt"];
  const second = new Session(store);
  await second.restore();
  await second.wake(second.tabs[0].id);
  expect(second.tabs.map((t) => t.text)).toEqual(["v2"]);
  expect(second.activeId).toBe(second.tabs[0].id);
});

test("CRLF files stay CRLF on save", async () => {
  const { store, state } = fakeStore({ "C:\\w.txt": "one\r\ntwo" });
  const session = new Session(store);
  await session.restore();
  const tab = await session.open("C:\\w.txt");
  expect(tab.text).toBe("one\ntwo");
  tab.text = "one\ntwo\nthree";
  await session.save(tab.id);
  expect(state.files["C:\\w.txt"]).toBe("one\r\ntwo\r\nthree");
});

test("closing a tab with unsaved text asks first; an untitled save goes through the picker", async () => {
  const { store, state } = fakeStore();
  const session = new Session(store);
  await session.restore();
  const tab = session.active;
  tab.text = "keep me";
  state.confirmAnswer = false;
  expect(await session.close(tab.id)).toBe(false);
  expect(session.tabs).toContain(tab);

  expect(await session.save(tab.id)).toBe(true);
  expect(state.files["C:\\picked.txt"]).toBe("keep me");
  expect(await session.close(tab.id)).toBe(true);
  expect(state.confirms).toBe(1);
  expect(session.tabs.length).toBe(1); // never zero tabs
  expect(session.active.text).toBe("");
});

test("a file rewritten on disk reloads into an untouched tab, and is never silently overwritten by an edited one", async () => {
  const { store, state } = fakeStore({ "C:\\plan.md": "v1 from the agent" });
  const session = new Session(store);
  await session.restore();
  const tab = await session.open("C:\\plan.md");

  state.files["C:\\plan.md"] = "v2 from the agent";
  expect(await session.refresh(tab.id)).toBe("reloaded");
  expect(tab.text).toBe("v2 from the agent");

  tab.text = "my edit on top of v2";
  tab.dirty = true;
  state.files["C:\\plan.md"] = "v3 from the agent";
  expect(await session.refresh(tab.id)).toBe("conflict");
  expect(tab.text).toBe("my edit on top of v2"); // unsaved edits are never replaced

  state.confirmAnswer = false;
  expect(await session.save(tab.id)).toBe(false);
  expect(state.files["C:\\plan.md"]).toBe("v3 from the agent");

  state.confirmAnswer = true;
  expect(await session.save(tab.id)).toBe(true);
  expect(state.files["C:\\plan.md"]).toBe("my edit on top of v2");
  expect(await session.refresh(tab.id)).toBe("same"); // our own write is not a conflict
});

test("slate add queues a file, or a copy of its text, without moving the user off their tab", async () => {
  const { store } = fakeStore({ "C:\plan.md": "# Plan", "C:\report.md": "# Report\nfindings" });
  const session = new Session(store);
  await session.restore();
  session.active.text = "what I was typing";
  const mine = session.activeId;

  const queued = await session.open("C:\plan.md", false);
  const copied = await session.adopt("C:\report.md", false);
  expect(session.activeId).toBe(mine);
  expect(session.tabs.length).toBe(3); // the tab being typed in was not replaced as "blank"
  expect(queued.path).toBe("C:\plan.md");
  expect([copied.path, copied.text]).toEqual([null, "# Report\nfindings"]);
  expect(title(copied)).toBe("Report");
});

test("each workspace is a tab set of its own", async () => {
  const { store, state } = fakeStore({ "C:\\repo\\PLAN.md": "# Plan" });
  const home = new Session(store);
  await home.restore();
  home.active.text = "home scratch";
  await home.persist();

  const repo = new Session(store, "ws-repo-abc");
  await repo.restore();
  await repo.open("C:\\repo\\PLAN.md");
  await repo.persist();

  expect(Object.keys(state.saved).sort()).toEqual(["session", "ws-repo-abc"]);
  const homeAgain = new Session(store);
  await homeAgain.restore();
  expect(homeAgain.tabs.map((t) => t.text)).toEqual(["home scratch"]);
});

test("an edit typed while a save is being written is kept as unsaved", async () => {
  const { store } = fakeStore({ "C:\a.txt": "v1" });
  let finishWrite = () => {};
  store.writeFile = (path, text) => new Promise((done) => (finishWrite = () => done(void store.save(`file:${path}`, text))));
  const session = new Session(store);
  await session.restore();
  const tab = await session.open("C:\a.txt");
  tab.text = "first edit";
  tab.dirty = true;
  const saving = session.save(tab.id);
  await Promise.resolve(); // the write is now in flight
  await new Promise((r) => setTimeout(r));
  tab.text = "second edit"; // what main.ts does when the editor changes mid-save
  tab.dirty = true;
  finishWrite();
  await saving;
  expect(tab.dirty).toBe(true);
});

test("closing a tab while its save is still being written asks first", async () => {
  const { store, state } = fakeStore({ "C:\a.txt": "v1" });
  let failWrite = () => {};
  store.writeFile = () => new Promise((_, fail) => (failWrite = () => fail(new Error("disk full"))));
  const session = new Session(store);
  await session.restore();
  const tab = await session.open("C:\a.txt");
  Object.assign(tab, { text: "edit", dirty: true });
  const saving = session.save(tab.id).catch(() => {});
  await new Promise((r) => setTimeout(r));
  state.confirmAnswer = false;
  expect(await session.close(tab.id)).toBe(false);
  failWrite();
  await saving;
  expect(tab.dirty).toBe(true);
});

test("a file deleted and recreated leaves an untouched tab clean, so it reloads", async () => {
  const { store, state } = fakeStore({ "C:\a.txt": "v1" });
  const session = new Session(store);
  await session.restore();
  const tab = await session.open("C:\a.txt");
  delete state.files["C:\a.txt"];
  await session.refresh(tab.id);
  expect(tab.dirty).toBe(true); // the only copy left is the tab
  state.files["C:\a.txt"] = "v2";
  expect(await session.refresh(tab.id)).toBe("reloaded");
  expect([tab.text, tab.dirty]).toEqual(["v2", false]);
});

test("with two saves in flight, the first finishing doesn't let a close skip the question", async () => {
  const { store, state } = fakeStore({ "C:\a.txt": "v1" });
  const writes: { done: () => void; fail: () => void }[] = [];
  store.writeFile = () => new Promise((done, fail) => void writes.push({ done: () => done(), fail: () => fail(new Error("disk full")) }));
  const session = new Session(store);
  await session.restore();
  const tab = await session.open("C:\a.txt");
  Object.assign(tab, { text: "A", dirty: true });
  const first = session.save(tab.id);
  await new Promise((r) => setTimeout(r));
  Object.assign(tab, { text: "B", dirty: true });
  const second = session.save(tab.id).catch(() => {});
  await new Promise((r) => setTimeout(r));
  writes[0].done();
  await first;
  state.confirmAnswer = false;
  expect(await session.close(tab.id)).toBe(false);
  writes[1].fail();
  await second;
});

/** A session of three clean files, as the next launch finds it: only the active one is read. */
async function relaunched(files: Record<string, string>) {
  const { store, state } = fakeStore(files);
  const before = new Session(store);
  await before.restore();
  for (const path of Object.keys(files)) await before.open(path);
  await before.persist();
  state.reads = 0;
  const session = new Session(store);
  await session.restore();
  return { store, state, session };
}

test("a launch reads only the tab on screen; the others wake with what is on disk by then", async () => {
  const { state, session } = await relaunched({ "/a.md": "a", "/b.md": "b", "/c.md": "c" });
  expect(state.reads).toBe(1);
  expect(session.active.text).toBe("c");
  const [a] = session.tabs;
  expect(a.asleep).toBe(true);
  state.files["/a.md"] = "a, rewritten";
  await session.wake(a.id);
  expect([a.text, a.asleep, a.dirty]).toEqual(["a, rewritten", undefined, false]);
});

test("a sleeping tab never passes its empty text off as the file's", async () => {
  const { store, state, session } = await relaunched({ "/a.md": "a", "/b.md": "b", "/c.md": "c" });
  const [a, b] = session.tabs;

  expect(await session.save(a.id)).toBe(true); // :w on it reads first, so it writes what was there
  expect(state.files["/a.md"]).toBe("a");

  delete state.files["/b.md"]; // gone while asleep: the tab holds no copy, so it must not claim to be one
  expect(await session.refresh(b.id)).toBe("same");
  expect(b.dirty).toBe(false);
  await expect(session.save(b.id, false, "/elsewhere.md")).rejects.toThrow();
  expect("/elsewhere.md" in state.files).toBe(false);

  await session.persist();
  const next = new Session(store);
  await next.restore();
  expect(next.tabs.map((t) => t.path)).toEqual(["/a.md", "/c.md"]);
});

test("looking at a tab again reads its file only if the stamp moved, but saving always checks", async () => {
  const { store, state } = fakeStore({ "/a.md": "v1" });
  const session = new Session(store);
  await session.restore();
  const tab = await session.open("/a.md");
  let stamp = "1";
  store.stamp = async () => stamp;
  await session.refresh(tab.id, true);
  state.reads = 0;
  expect(await session.refresh(tab.id, true)).toBe("same");
  expect(state.reads).toBe(0);

  state.files["/a.md"] = "v2"; // rewritten within the clock's resolution: the stamp can't tell
  Object.assign(tab, { text: "mine", dirty: true });
  state.confirmAnswer = false;
  expect(await session.save(tab.id)).toBe(false);
  expect(state.files["/a.md"]).toBe("v2");

  Object.assign(tab, { text: "v1", dirty: false, conflict: false });
  stamp = "2";
  expect(await session.refresh(tab.id, true)).toBe("reloaded");
});

test("nothing changed writes nothing, and a failed write is tried again", async () => {
  const { store, state } = fakeStore();
  const session = new Session(store);
  await session.restore();
  session.active.text = 'a "note"\nwith lines';
  await session.persist();
  await session.persist();
  expect(state.writes).toBe(1);
  expect(JSON.parse(state.saved.session).tabs[0].text).toBe('a "note"\nwith lines');

  const save = store.save;
  store.save = async () => Promise.reject(new Error("disk full"));
  session.active.text = "newer";
  await expect(session.persist()).rejects.toThrow("disk full");
  store.save = save;
  await session.persist(); // same text as the failed one, and it still has to reach the disk
  expect(JSON.parse(state.saved.session).tabs[0].text).toBe("newer");
});

test("the last closed tab comes back, discarded edits included", async () => {
  const { store, state } = fakeStore({ "/a.md": "v1" });
  const session = new Session(store);
  await session.restore();
  session.active.text = "keep this tab";
  const tab = await session.open("/a.md");
  Object.assign(tab, { text: "v1 and my edit", dirty: true });
  await session.close(tab.id, true);
  expect(session.tabs.length).toBe(1);

  state.files["/a.md"] = "v2";
  const back = session.reopen()!;
  expect([back.text, back.dirty, session.activeId]).toEqual(["v1 and my edit", true, back.id]);
  expect(await session.refresh(back.id)).toBe("conflict"); // the file moved on meanwhile
  expect(session.reopen()).toBe(null);
});

test("file names that differ only in case are two files, except on Windows", async () => {
  const { store } = fakeStore({ "/n/README.md": "A", "/n/readme.md": "b", "C:\\N\\A.md": "w" });
  const session = new Session(store);
  await session.restore();
  expect((await session.open("/n/README.md")).id).not.toBe((await session.open("/n/readme.md")).id);
  expect((await session.open("C:\\N\\A.md")).id).toBe((await session.open("c:\\n\\a.md")).id);
});

test("going back to the last save takes the file as it is now, and leaves the tab clean", async () => {
  const { store, state } = fakeStore({ "/a.md": "one\r\ntwo" });
  const session = new Session(store);
  await session.restore();
  const tab = await session.open("/a.md");
  Object.assign(tab, { text: "one\nmine", dirty: true });
  state.files["/a.md"] = "one\ntwo\nthree"; // an agent rewrote it, with other line endings
  expect(await session.refresh(tab.id)).toBe("conflict");

  const saved = await session.lastSaved(tab.id);
  expect(saved.text).toBe("one\ntwo\nthree");
  expect([session.settle(tab.id, saved), tab.dirty, tab.conflict]).toEqual([false, true, true]); // still differs, so nothing is dropped
  tab.text = saved.text;
  expect([session.settle(tab.id, saved), tab.dirty, tab.conflict, tab.crlf]).toEqual([true, false, false, false]);
  expect(await session.refresh(tab.id)).toBe("same");
});

test("a note, or a file that is gone, has no last save to go back to", async () => {
  const { store, state } = fakeStore({ "/a.md": "v1" });
  const session = new Session(store);
  await session.restore();
  session.active.text = "just a note";
  await expect(session.lastSaved(session.activeId)).rejects.toThrow("never saved");
  const tab = await session.open("/a.md");
  delete state.files["/a.md"];
  await expect(session.lastSaved(tab.id)).rejects.toThrow("a.md can't be read");
  expect(tab.text).toBe("v1");
});
