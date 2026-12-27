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
  EnableWindow: { args: [FFIType.u64, FFIType.i32], returns: FFIType.i32 },
  GetForegroundWindow: { args: [], returns: FFIType.u64 },
  SetForegroundWindow: { args: [FFIType.u64], returns: FFIType.i32 },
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
  const usersWindow = user32.GetForegroundWindow();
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
  // Someone may be working on this machine. Their typing must not land here, nor their focus stay here.
  user32.EnableWindow(user32.FindWindowW(null, ptr(windowTitle)), 0);
  user32.SetForegroundWindow(usersWindow);

  // The first page to answer may be a blank one WebView2 is about to replace. It then never
  // answers, so look again until a page has tabs.
  let socket!: WebSocket;
  for (let ready = false; !ready; ) {
    const found = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json(), () => []);
    const url = found.find((page: { type: string }) => page.type === "page")?.webSocketDebuggerUrl;
    if (!url) { await Bun.sleep(20); continue; }
    socket = new WebSocket(url);
    const probe = new Promise<boolean>((done) => {
      socket.onopen = () => socket.send(JSON.stringify({ id: 0, method: "Runtime.evaluate", params: { expression: "document.querySelectorAll('[role=tab]').length > 0", returnByValue: true } }));
      socket.onmessage = (e) => done(JSON.parse(e.data).result?.result?.value === true);
      socket.onerror = () => done(false);
    });
    ready = await Promise.race([probe, Bun.sleep(400).then(() => false)]);
    if (!ready) (socket.close(), await Bun.sleep(20));
  }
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
  await send("Emulation.setFocusEmulationEnabled", { enabled: true }); // the page acts as if it had the focus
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
      const seen = await evaluate("[...document.querySelectorAll('[role=tab]')].map((t) => (t.ariaSelected === 'true' ? '>' : '') + t.className + ':' + t.textContent).join(' | ') + ' // ' + document.getElementById('state').textContent + ' // ' + document.getElementById('where').textContent + ' // focus: ' + document.activeElement?.className + ' // ' + document.querySelector('.cm-content').innerText.slice(0, 200)");
      throw new Error(`waited 4 s for: ${what}\non screen: ${seen}`);
    },
    /**
     * A key press, e.g. "ctrl+shift+t", given to the page itself: WebView2 drops keys that come over
     * the debug port while its window isn't in front.
     */
    async press(keys: string) {
      const parts = keys.split("+");
      const key = parts.pop()!;
      const event = { key, code: key.length === 1 ? `Key${key.toUpperCase()}` : key, ctrlKey: parts.includes("ctrl"), shiftKey: parts.includes("shift"), altKey: parts.includes("alt"), bubbles: true, cancelable: true };
      await evaluate(`void (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", ${JSON.stringify(event)}))`);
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
