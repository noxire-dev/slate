// Runs the real Windows exe on made-up tabs and talks to its page over WebView2's debug port.
// Never your own tabs: it refuses an exe that wasn't built with the bench identifier, which gives
// it a data folder and a single-instance lock of its own.
//
//   bunx tauri build --no-bundle --config scripts/bench.conf.json
import { dlopen, FFIType, ptr } from "bun:ffi";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ID = "dev.mirako.slate.bench";
/** A new one per launch, or a quick restart finds the page of the run before, on its way out. */
let port = 9300 + Math.floor(Math.random() * 500);
export const data = join(process.env.LOCALAPPDATA!, ID);
export const files = join(process.env.TEMP!, "slate-bench-files");
export const exe = resolve(process.argv.find((arg) => /slate[^\\/]*\.exe$/.test(arg)) ?? "src-tauri/target/release/slate.exe");
if (!existsSync(exe) || !readFileSync(exe).includes(ID)) throw new Error(`${exe} is missing or wasn't built with ${ID}`);

const user32 = dlopen("user32.dll", {
  FindWindowW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.u64 },
  IsWindowVisible: { args: [FFIType.u64], returns: FFIType.i32 },
}).symbols;
const windowTitle = Buffer.from("slate\0", "utf16le");
export const visible = () => {
  const window = user32.FindWindowW(null, ptr(windowTitle));
  return Boolean(window) && user32.IsWindowVisible(window) !== 0;
};
if (visible()) throw new Error("A slate window is open. Close it first: the window is found by its title.");

export function clean() {
  for (const dir of [data, files]) {
    // WebView2's helper processes hold the folder for a moment after slate is gone.
    for (let left = 25; ; left--) {
      try {
        rmSync(dir, { recursive: true, force: true });
        break;
      } catch (error) {
        if (!left) throw error;
        Bun.sleepSync(200);
      }
    }
  }
}
/** Writes a tab set. `settings` too, if given. */
export function seed(session: { active: string; tabs: object[] }, settings?: object) {
  mkdirSync(data, { recursive: true });
  mkdirSync(files, { recursive: true });
  writeFileSync(join(data, "session.json"), JSON.stringify(session));
  if (settings) writeFileSync(join(data, "settings.json"), JSON.stringify(settings));
}

let doing = "nothing yet";
// Killed from outside, a run leaves its window behind. So it gives up by itself, and cleans up.
setTimeout(() => (console.error(`gave up while ${doing}`), process.exit(1)), Number(process.env.LIMIT ?? 120) * 1000).unref();

export async function start(args: string[] = []) {
  port++;
  const started = performance.now();
  const app = Bun.spawn([exe, ...args], {
    env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}` },
    stdout: "ignore",
    stderr: "ignore",
  });
  /** With WebView2's helper processes, which outlive slate otherwise and keep its folder locked. */
  const killAll = () => {
    if (app.exitCode !== null) return;
    const helpers = `Get-CimInstance Win32_Process -Filter "ParentProcessId=${app.pid}" | ForEach-Object { taskkill /T /F /PID $_.ProcessId }`;
    Bun.spawnSync(["powershell", "-NoProfile", "-Command", `${helpers}; taskkill /T /F /PID ${app.pid}`]);
  };
  process.on("exit", killAll); // a failed check must not leave its window open
  doing = "waiting for the window";
  while (!visible()) await Bun.sleep(1);
  doing = "looking for the page";
  const launch = performance.now() - started;

  let url = "";
  while (!url) {
    const found = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json(), () => []);
    url = found.find((page: { type: string }) => page.type === "page")?.webSocketDebuggerUrl ?? "";
    if (!url) await Bun.sleep(20);
  }
  doing = `connecting to ${url}`;
  const socket = new WebSocket(url);
  await new Promise((done) => (socket.onopen = done));
  let last = 0;
  const waiting = new Map<number, (reply: any) => void>();
  socket.onmessage = (e) => {
    const reply = JSON.parse(e.data);
    waiting.get(reply.id)?.(reply);
    waiting.delete(reply.id);
  };
  socket.onclose = () => { for (const done of waiting.values()) done({ error: "the page closed" }); };
  const send = async (method: string, params: object = {}) => {
    doing = `${method} ${JSON.stringify(params).slice(0, 120)}`;
    if (socket.readyState !== WebSocket.OPEN) throw new Error("the page is gone");
    const reply = await new Promise<any>((done) => {
      waiting.set(++last, done);
      socket.send(JSON.stringify({ id: last, method, params }));
    });
    const error = reply.error ?? reply.result.exceptionDetails;
    if (error) throw new Error(JSON.stringify(error));
    return reply.result;
  };
  const evaluate = async (expression: string) =>
    (await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result.value;
  // A question asked while the page is still being loaded may never be answered, so ask again.
  const ready = () => Promise.race([evaluate("document.querySelectorAll('[role=tab]').length"), Bun.sleep(300).then(() => 0)]);
  while (!(await ready().catch(() => 0))) await Bun.sleep(20);
  const own = launch - ((await evaluate("performance.timeOrigin")) - (performance.timeOrigin + started));

  return {
    /** Milliseconds from starting the process to a visible window. */
    launch,
    /** The part of that after WebView2 was up: what slate itself can do something about. */
    own,
    send,
    evaluate,
    async until(expression: string, what = expression) {
      for (const end = Date.now() + 4000; Date.now() < end; await Bun.sleep(30)) if (await evaluate(`Boolean(${expression})`)) return;
      const seen = await evaluate("[...document.querySelectorAll('[role=tab]')].map((t) => (t.ariaSelected === 'true' ? '>' : '') + t.className + ':' + t.textContent).join(' | ') + ' // ' + document.getElementById('where').textContent + ' // ' + document.querySelector('.cm-content').innerText.slice(0, 200)");
      throw new Error(`waited 4 s for: ${what}\non screen: ${seen}`);
    },
    /** A key press as the browser sees one. `keys` is e.g. "ctrl+shift+t". */
    async press(keys: string) {
      const parts = keys.split("+");
      const key = parts.pop()!;
      const modifiers = (parts.includes("alt") ? 1 : 0) + (parts.includes("ctrl") ? 2 : 0) + (parts.includes("shift") ? 8 : 0);
      const code = key.length === 1 ? key.toUpperCase().charCodeAt(0) : ({ Escape: 27, Enter: 13, Tab: 9 } as Record<string, number>)[key];
      const event = { modifiers, key, code: key.length === 1 ? `Key${key.toUpperCase()}` : key, windowsVirtualKeyCode: code };
      await send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...event });
      await send("Input.dispatchKeyEvent", { type: "keyUp", ...event });
    },
    type: (text: string) => send("Input.insertText", { text }),
    async shot(path: string) {
      const { data } = await send("Page.captureScreenshot", { format: "png" });
      writeFileSync(path, Buffer.from(data, "base64"));
    },
    async quit() {
      await evaluate("document.getElementById('quit').click()").catch(() => {});
      doing = "waiting for slate to exit";
      const closed = await Promise.race([app.exited.then(() => true), Bun.sleep(6000).then(() => false)]);
      if (!closed) killAll();
      while (visible()) await Bun.sleep(20);
      await Bun.sleep(300); // WebView2's own processes let go of the port a moment later
      return closed;
    },
    /** Pulls the plug, the way a crash or a power cut would. */
    async kill() {
      killAll();
      await app.exited;
      while (visible()) await Bun.sleep(20);
      await Bun.sleep(600);
    },
  };
}
