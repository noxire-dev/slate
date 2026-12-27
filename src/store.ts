import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { readText, writeText } from "@tauri-apps/plugin-clipboard-manager";
import { ask } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import { installedMonoFonts } from "./fonts";

export interface TextFile {
  text: string;
  /** "utf-8", "utf-8-bom", "utf-16le" or "utf-16be" */
  encoding: string;
}

/** What a launch asked for: `slate [add] [-r] [-s] [-w] files…` (`slate -h`) */
export interface Launch {
  files: string[];
  /** Open rendered. */
  read: boolean;
  /** Copy the text into a note slate keeps, instead of opening the file. */
  scratch: boolean;
  /** Queue without taking focus; the tabs show as unread. */
  background: boolean;
  /** The project folder whose tab set to use (`slate -w`). Undefined means whichever set is on screen. */
  workspace?: string;
}

export interface FontFamily {
  name: string;
  mono: boolean;
}

/**
 * Everything slate does to the disk or the OS. The app talks to this, never to Tauri.
 *
 * File access is granted, not assumed: the Rust side reads and writes only what the user picked,
 * dropped, named on the command line, or allowed in a prompt. A path the page makes up (a link in
 * a markdown file, a name typed after :w) raises that prompt.
 */
export interface Store {
  /** slate's own files: "settings", "workspaces", "vimrc", "keys", and one tab set per workspace ("session" is home). */
  load(name: string): Promise<string | null>;
  save(name: string, json: string): Promise<void>;
  /** Opens one of slate's own files in the app the system opens it with. */
  openState(name: string): Promise<void>;
  /** State files found unreadable and moved aside since the last call, as sentences to show. */
  takeSetAside(): Promise<string[]>;
  /** The system clipboard, as text. */
  readClipboard(): Promise<string>;
  writeClipboard(text: string): Promise<void>;
  readFile(path: string): Promise<TextFile>;
  writeFile(path: string, text: string, encoding: string): Promise<void>;
  /** Changes whenever the file is rewritten; null if it is gone. Cheap enough to poll. */
  stamp(path: string): Promise<string | null>;
  pickOpen(): Promise<string[]>;
  pickSave(suggested: string): Promise<string | null>;
  confirm(message: string): Promise<boolean>;
  /** Every font family installed on this machine. */
  listFonts(): Promise<FontFamily[]>;
  /** What this process was started with ("Open with", `slate add --read plan.md`). */
  launch(): Promise<Launch>;
  /** Files dropped on the window, or handed over by a second launch. */
  onFiles(handler: (launch: Launch) => void): void;
  /** The window starts hidden; the app shows it once there is something to show. */
  showWindow(): void;
  /** Runs when the window is closing. The window waits for it. */
  onQuit(handler: () => Promise<void>): void;
  /** Closes the window, which runs the onQuit handler first. */
  quit(): void;
  minimize(): void;
  toggleMaximize(): void;
  /** Opens a web or mail link in the default app, never inside slate. */
  openExternal(url: string): void;
}

export class TauriStore implements Store {
  // Bytes both ways: a tab set can be megabytes, and as JSON inside JSON it is escaped and parsed twice.
  load = async (name: string) => {
    const bytes = await invoke<ArrayBuffer>("load_state", { name });
    return bytes.byteLength ? new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes) : null;
  };
  save = (name: string, json: string) => invoke<void>("save_state", new TextEncoder().encode(json), { headers: { name } });
  openState = (name: string) => invoke<void>("open_state", { name });
  takeSetAside = () => invoke<string[]>("take_set_aside");
  // Through Rust, not navigator.clipboard: WebView2 may ask, or refuse, before letting a page read it.
  readClipboard = async () => (await readText().catch(() => "")) ?? "";
  writeClipboard = (text: string) => writeText(text);
  readFile = (path: string) => invoke<TextFile>("read_file", { path });
  writeFile = (path: string, text: string, encoding: string) => invoke<void>("write_file", { path, text, encoding });
  stamp = (path: string) => invoke<string | null>("file_stamp", { path });
  // The pickers run on the Rust side: picking a file there is what grants slate access to it.
  pickOpen = () => invoke<string[]>("pick_open");
  pickSave = (suggested: string) => invoke<string | null>("pick_save", { suggested });
  confirm = (message: string) => ask(message, { title: "slate", kind: "warning" });
  launch = () => invoke<Launch>("launch");
  showWindow = () => void getCurrentWindow().show().then(() => getCurrentWindow().setFocus());
  listFonts = () => invoke<FontFamily[]>("list_fonts");
  quit = () => void getCurrentWindow().close();
  minimize = () => void getCurrentWindow().minimize();
  toggleMaximize = () => void getCurrentWindow().toggleMaximize();
  openExternal = (url: string) => void openUrl(url);

  onFiles(handler: (launch: Launch) => void) {
    // What arrived while the page was still loading is waiting on the Rust side.
    void listen<Launch>("open-files", (event) => handler(event.payload))
      .then(() => invoke<Launch[]>("take_arrivals"))
      .then((waiting) => waiting.forEach(handler));
    void getCurrentWebview().onDragDropEvent((event) => {
      if (event.payload.type === "drop") handler({ files: event.payload.paths, read: false, scratch: false, background: false });
    });
  }

  onQuit(handler: () => Promise<void>) {
    // If the tabs can't be written, ask before closing. Never leave a window that can't be closed.
    void getCurrentWindow().onCloseRequested(async (event) => {
      try {
        await handler();
      } catch (error) {
        const why = String(error).replace(/^Error: /, "");
        if (!(await this.confirm(`slate couldn't save your tabs (${why}). Close anyway and lose what changed since the last save?`))) event.preventDefault();
      }
    });
  }
}

/** What the website around the demo (`site/demo.js`) does in the place of Windows. */
export interface Host {
  confirm(message: string): Promise<boolean>;
  pickOpen(): Promise<string[]>;
  pickSave(suggested: string): Promise<string | null>;
  minimize(): void;
  toggleMaximize(): void;
  quit(): void;
  /** Hands over the way in for files, for the demo's agent. */
  onFiles(handler: (launch: Launch) => void): void;
}

/** Stands in for the disk when the UI runs in a plain browser: `bun run dev`, and the demo on the website (`site/`). */
export class BrowserStore implements Store {
  private host = (parent as { slateHost?: Host }).slateHost;
  private flush = async () => {};
  load = async (name: string) => localStorage.getItem(name);
  save = async (name: string, json: string) => localStorage.setItem(name, json);
  openState = async () => {
    throw new Error("A browser has no other editor to open it in. The app does.");
  };
  takeSetAside = async () => [];
  readClipboard = () => navigator.clipboard.readText();
  writeClipboard = (text: string) => navigator.clipboard.writeText(text);
  readFile = async (path: string) => {
    const text = localStorage.getItem(`file:${path}`);
    if (text === null) throw new Error(`${path} was not found`);
    return { text, encoding: "utf-8" };
  };
  stamp = async (path: string) => localStorage.getItem(`file:${path}`);
  writeFile = async (path: string, text: string) => localStorage.setItem(`file:${path}`, text);
  pickOpen = async () => this.host?.pickOpen() ?? [];
  pickSave = async (suggested: string) => (this.host ? this.host.pickSave(suggested) : prompt("Save as", suggested));
  confirm = async (message: string) => (this.host ? this.host.confirm(message) : confirm(message));
  launch = async () => ({ files: [], read: false, scratch: false, background: false });
  showWindow() {}
  // A browser can't enumerate fonts without a permission prompt, so it probes a list of likely ones.
  listFonts = async () => installedMonoFonts().map((name) => ({ name, mono: true }));
  quit = () => void this.flush().then(() => this.host?.quit());
  minimize = () => this.host?.minimize();
  toggleMaximize = () => this.host?.toggleMaximize();
  openExternal = (url: string) => void window.open(url, "_blank", "noopener");
  /** Dropped files are copied in, since a page never learns where they came from. */
  onFiles(handler: (launch: Launch) => void) {
    this.host?.onFiles(handler);
    addEventListener("dragover", (e) => e.preventDefault());
    addEventListener("drop", async (e) => {
      e.preventDefault();
      const dropped = [...(e.dataTransfer?.files ?? [])];
      const files = await Promise.all(dropped.map(async (file) => (await this.writeFile(file.name, await file.text()), file.name)));
      if (files.length) handler({ files, read: false, scratch: false, background: false });
    });
  }
  onQuit(handler: () => Promise<void>) {
    this.flush = handler;
    addEventListener("beforeunload", () => void handler());
  }
}
