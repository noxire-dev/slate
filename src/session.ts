import type { Store, TextFile } from "./store";

export interface Tab {
  id: string;
  path: string | null;
  /** Always "\n" line endings. As of the last sync from the editor. */
  text: string;
  dirty: boolean;
  cursor: number;
  crlf: boolean;
  /** How the file was encoded on disk, so it goes back the same way. */
  encoding?: string;
  /** Fingerprint of the file's content when slate last read or wrote it. */
  disk?: string;
  /** The file changed on disk while this tab held unsaved edits. */
  conflict?: boolean;
  /** The file vanished, so the tab was marked unsaved to keep its text. */
  gone?: boolean;
  /** Showing the rendered markdown rather than the source. */
  reading?: boolean;
  /** Queued by `slate add` and not looked at yet. */
  unread?: boolean;
  /** Restored but not read from disk yet, so `text` is empty and means nothing. `wake` reads it. */
  asleep?: boolean;
  /** This tab edits one of slate's own files, not a file on disk. */
  state?: "vimrc" | "keys";
}

/** A file's content as slate holds it. */
export type OnDisk = Pick<Tab, "text" | "crlf" | "encoding" | "disk">;

type SavedTab = Omit<Tab, "text"> & { text?: string };
interface Saved {
  active: string;
  tabs: SavedTab[];
}

export function title(tab: Tab): string {
  if (tab.state) return tab.state === "keys" ? "keys.json" : tab.state;
  if (tab.path) return tab.path.split(/[\\/]/).pop()!;
  // A scratch note that opens with a markdown heading is named by the heading, not by "# ...".
  const firstLine = tab.text.trimStart().split("\n", 1)[0].replace(/^#+\s*/, "").trim();
  return firstLine.slice(0, 28) || "untitled";
}

/** The open tabs and what happens to them. Survives restarts through `Store`. */
export class Session {
  tabs: Tab[] = [];
  activeId = "";
  private writing: Promise<void> = Promise.resolve();
  /** Nothing was ever saved for this tab set: its one blank tab is a placeholder, not the user's. */
  private pristine = false;
  /** How many saves are still being written, per tab. Closing one asks, since the write may yet fail. */
  private saving = new Map<string, number>();
  /** The file's stamp from just before each tab's text was last read. */
  private seen = new Map<string, string | null>();
  /** What the state file holds, so an unchanged tab set isn't encrypted and written again. */
  private onDisk = "";
  /** Each tab's text as JSON. Only the tab being typed in has to be escaped again. */
  private escaped = new WeakMap<Tab, { text: string; json: string }>();
  /** Closed tabs, newest last, for as long as slate runs. Never written to disk: closing meant discard. */
  private closed: Tab[] = [];

  /** `name` is the state file this tab set lives in: "session" for home, "ws-…" for a workspace. */
  constructor(private store: Store, readonly name = "session") {}

  get active(): Tab {
    return this.tabs.find((t) => t.id === this.activeId)!;
  }

  async restore(): Promise<void> {
    const json = await this.store.load(this.name);
    const saved: Saved = json ? JSON.parse(json) : { active: "", tabs: [] };
    // Only the tab on screen is read now. The rest are asked whether they still exist, all at once.
    const restored = await Promise.all(
      saved.tabs.map(async ({ text, ...rest }): Promise<Tab | null> => {
        const tab = rest as Omit<Tab, "text">;
        if ((tab as { vimrc?: boolean }).vimrc) tab.state = "vimrc"; // saved before keys.json existed
        if (text !== undefined) return { ...tab, text };
        if (!tab.path) return null;
        // A clean tab whose file has since vanished held nothing we could lose. Drop it.
        if (tab.id !== saved.active) {
          const there = await this.store.stamp(tab.path).then((stamp) => stamp !== null, () => true);
          return there ? { ...tab, text: "", asleep: true } : null;
        }
        const read = await this.read(tab.id, tab.path).catch(() => null);
        return read && { ...tab, ...read };
      }),
    );
    this.tabs = restored.filter((tab) => tab !== null);
    this.onDisk = json ?? "";
    this.pristine = !json;
    if (!this.tabs.length) this.newTab();
    this.activeId = this.tabs.some((t) => t.id === saved.active) ? saved.active : this.tabs[0].id;
  }

  /** The stamp comes first: a file rewritten in between then looks changed next time, not current. */
  private async read(id: string, path: string) {
    const stamp = await this.store.stamp(path).catch(() => null);
    const file = fromDisk(await this.store.readFile(path));
    this.seen.set(id, stamp);
    return file;
  }

  /** Reads a sleeping tab's file. Throws, and leaves it asleep, if the file can't be read. */
  async wake(id: string): Promise<void> {
    const tab = this.tabs.find((t) => t.id === id);
    if (!tab?.asleep || !tab.path) return;
    const file = await this.read(id, tab.path);
    if (!tab.asleep) return; // woken by someone else meanwhile, and maybe edited since
    Object.assign(tab, file, { cursor: Math.min(tab.cursor, file.text.length) });
    delete tab.asleep;
  }

  /** Writes are queued so a slow one can't land after, and overwrite, a newer one. */
  persist(): Promise<void> {
    // ponytail: one JSON file holding every unsaved buffer, rewritten whole on each change.
    // Split into a file per buffer if people start keeping multi-MB scratch tabs.
    const tabs = this.tabs.map((tab) => {
      const { text, asleep, ...rest } = tab;
      const json = JSON.stringify(rest);
      return tab.dirty || !tab.path ? `${json.slice(0, -1)},"text":${this.escape(tab)}}` : json;
    });
    const json = `{"active":${JSON.stringify(this.activeId)},"tabs":[${tabs.join(",")}]}`;
    this.writing = this.writing.catch(() => {}).then(async () => {
      if (json === this.onDisk) return;
      await this.store.save(this.name, json);
      this.onDisk = json;
    });
    return this.writing;
  }

  private escape(tab: Tab): string {
    let known = this.escaped.get(tab);
    if (known?.text !== tab.text) this.escaped.set(tab, (known = { text: tab.text, json: JSON.stringify(tab.text) }));
    return known!.json;
  }

  newTab(activate = true): Tab {
    const tab: Tab = { id: crypto.randomUUID(), path: null, text: "", dirty: false, cursor: 0, crlf: false };
    this.tabs.push(tab);
    if (activate) this.activeId = tab.id;
    return tab;
  }

  /** Copies a file's text into a note slate keeps. The file itself is not opened or tracked. */
  async adopt(path: string, activate = true): Promise<Tab> {
    const { text } = fromDisk(await this.store.readFile(path));
    return Object.assign(this.newTab(this.clearPlaceholder(activate)), { text });
  }

  async open(path: string, activate = true): Promise<Tab> {
    const already = this.tabs.find((t) => t.path && samePath(t.path, path));
    if (already) {
      await this.wake(already.id);
      if (activate) this.activeId = already.id;
      await this.refresh(already.id); // asked for again: show what is on disk now, not what was
      return already;
    }
    const opened = fromDisk(await this.store.readFile(path));
    return Object.assign(this.newTab(this.clearPlaceholder(activate)), { path, ...opened });
  }

  /**
   * A lone blank tab gives way to the first thing opened, like in every editor. When something is
   * queued in the background it stays, because the user may be about to type in it, unless this
   * tab set is brand new and the blank tab was never theirs. Returns whether to activate the newcomer.
   */
  private clearPlaceholder(activate: boolean): boolean {
    const blank = this.tabs.length === 1 && !this.tabs[0].path && !this.tabs[0].text;
    if (!blank || !(activate || this.pristine)) return activate;
    this.tabs = [];
    return true;
  }

  /**
   * Compares a file tab with its file. An untouched tab takes the new content; a tab with unsaved
   * edits keeps them and is marked as conflicting, so the next save asks before overwriting.
   * `quick` takes an unmoved stamp as proof that nothing changed. Saving never does.
   */
  async refresh(id: string, quick = false): Promise<"same" | "reloaded" | "conflict"> {
    const tab = this.tabs.find((t) => t.id === id);
    if (!tab?.path) return "same";
    if (tab.asleep) return this.wake(id).then(() => "reloaded", () => "same");
    if (quick && this.seen.has(id)) {
      const stamp = await this.store.stamp(tab.path).catch(() => null);
      if (stamp !== null && stamp === this.seen.get(id)) return "same";
    }
    const onDisk = await this.read(id, tab.path).catch(() => null);
    if (!onDisk) {
      this.seen.delete(id);
      // Gone, not just locked mid-write: what we hold is now the only copy, so it is kept as unsaved.
      if ((await this.store.stamp(tab.path).catch(() => "")) === null) Object.assign(tab, { dirty: true, gone: true });
      return "same";
    }
    // Back again (git checkout deletes, then writes). Untouched since it went, the tab is clean again.
    if (tab.gone) {
      if (fingerprint(tab.text, tab.crlf) === tab.disk) tab.dirty = false;
      delete tab.gone;
    }
    // A tab restored from a session written before fingerprints existed has nothing to compare.
    tab.disk ??= onDisk.disk;
    if (onDisk.disk === tab.disk) return "same";
    if (tab.dirty) {
      tab.conflict = true;
      return "conflict";
    }
    Object.assign(tab, onDisk, { cursor: Math.min(tab.cursor, onDisk.text.length), conflict: false });
    return "reloaded";
  }

  /** False if the user backed out, of the save dialog or of overwriting a newer file. */
  async save(id: string, saveAs = false, to?: string): Promise<boolean> {
    const tab = this.tabs.find((t) => t.id === id)!;
    await this.wake(id);
    const path = to ?? ((!saveAs && tab.path) || (await this.store.pickSave(tab.path ?? `${title(tab).replace(/[. ]+$/, "")}.txt`)));
    if (!path) return false;
    if (path === tab.path && (await this.refresh(id)) === "conflict") {
      const overwrite = await this.store.confirm(
        `"${title(tab)}" was changed on disk by something else after slate read it. Overwrite it with your version?`,
      );
      if (!overwrite) return false;
    }
    const saved = tab.text;
    // Cleared before the write, so an edit typed while it is in flight marks the tab dirty again.
    tab.dirty = false;
    this.saving.set(id, (this.saving.get(id) ?? 0) + 1);
    try {
      await this.store.writeFile(path, tab.crlf ? saved.replace(/\n/g, "\r\n") : saved, tab.encoding ?? "utf-8");
    } catch (error) {
      tab.dirty = true;
      throw error;
    } finally {
      const left = this.saving.get(id)! - 1;
      if (left) this.saving.set(id, left);
      else this.saving.delete(id);
    }
    Object.assign(tab, { path, conflict: false, disk: fingerprint(saved, tab.crlf) });
    return true;
  }

  /** What the tab would go back to: its file as it is now. Throws, in the user's words, if there is no such thing. */
  async lastSaved(id: string): Promise<OnDisk> {
    const tab = this.tabs.find((t) => t.id === id)!;
    if (tab.state) return fromDisk({ text: (await this.store.load(tab.state)) ?? "", encoding: "utf-8" });
    if (!tab.path) throw new Error("This note was never saved to a file, so there is no older version to go back to.");
    return this.read(id, tab.path).catch((error) => {
      throw new Error(`${title(tab)} can't be read, so your version stays as it is (${String(error).replace(/^Error: /, "")}).`);
    });
  }

  /** Marks the tab as saved if its text is what the file holds. False, and nothing changes, if it isn't. */
  settle(id: string, saved: OnDisk): boolean {
    const tab = this.tabs.find((t) => t.id === id);
    if (!tab || tab.text !== saved.text) return false;
    Object.assign(tab, saved, { dirty: false, conflict: false });
    delete tab.gone;
    return true;
  }

  /** False if the tab had unsaved text and the user chose to keep it. */
  async close(id: string, force = false): Promise<boolean> {
    const index = this.tabs.findIndex((t) => t.id === id);
    const tab = this.tabs[index];
    const losesText = (tab.path || tab.state ? tab.dirty : tab.text.trim() !== "") || this.saving.has(id);
    if (losesText && !force && !(await this.store.confirm(`Close "${title(tab)}" and discard what you haven't saved?`))) {
      return false;
    }
    this.tabs.splice(index, 1);
    this.seen.delete(id);
    if (!tab.state && (tab.path || tab.text.trim())) this.closed = [...this.closed.slice(-19), tab];
    if (!this.tabs.length) this.newTab();
    else if (this.activeId === id) this.activeId = this.tabs[Math.min(index, this.tabs.length - 1)].id;
    return true;
  }

  /** Brings back the tab closed last, with the text it had. Null if there is none. */
  reopen(): Tab | null {
    const tab = this.closed.pop();
    if (!tab) return null;
    const open = tab.path && !tab.dirty && this.tabs.find((t) => t.path && samePath(t.path, tab.path!));
    if (open) return (this.activeId = open.id), open;
    this.clearPlaceholder(true);
    this.tabs.push(tab);
    this.activeId = tab.id;
    return tab;
  }
}

/** Windows ignores case in file names. Elsewhere README.md and readme.md can both exist. */
function samePath(a: string, b: string): boolean {
  return a === b || (/^([a-z]:|\\\\)/i.test(a) && a.toLowerCase() === b.toLowerCase());
}

function fromDisk(file: TextFile): OnDisk {
  const text = file.text.replace(/\r\n/g, "\n");
  const crlf = file.text.includes("\r\n");
  return { text, crlf, encoding: file.encoding, disk: fingerprint(text, crlf) };
}

/** FNV-1a. Only ever compared with another fingerprint of the same file, so 32 bits are plenty. */
function fingerprint(text: string, crlf: boolean): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return `${text.length}:${crlf ? "crlf" : "lf"}:${hash >>> 0}`;
}
