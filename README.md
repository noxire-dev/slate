# slate

A notepad for Windows, macOS and Linux with no network code, no account, no AI and no telemetry. It keeps every tab without asking, and it renders the markdown your coding agents write.

## What it does

- **Keeps everything.** Text is written to disk about 400 ms after you type it. Quitting never asks "save changes?", and every tab is back at the next launch, saved to a file or not. Closed one by mistake? Ctrl+Shift+T brings it back until you quit.
- **Reads markdown.** Flip any tab to Read (Ctrl+E) for a rendered page with highlighted code, tables, task lists, a heading outline (Ctrl+Shift+O), find (Ctrl+F) and a copy button on code blocks. Links to other files open as tabs, and code cited as `src/session.ts:120` opens at that line. Web links open in your browser.
- **Follows files that change.** When an agent rewrites a file you have open, the tab reloads on its own. If you had unsaved edits, they are kept, and saving asks before overwriting the newer file.
- **Goes back to the last save.** Click "Edited" in the status bar, or run `:changes`, to see what differs from the file, and revert any single change. `:revert` drops them all. Ctrl+Z undoes either.
- **Vim keys, built in and optional.** Turn them on in Settings or with `:vim`. Mappings and `:set` lines live in a vimrc (`:vimrc`). Yanks go to the system clipboard.
- **A tab set per project, when you ask for one.** `slate -w` opens the tabs of the git repository you are in (or of that folder). Without `-w`, files open in whichever set is on screen. `:ws forget <name>` takes one off the switcher.
- **One list of everything it can do.** Ctrl+Shift+P, or `:` with vim keys on.

On a Mac, read Ctrl as Command.

## Install

Download it from the [latest release](https://github.com/noxire-dev/slate/releases/latest).

**Windows.** Run `slate_x.y.z_x64-setup.exe`. It installs for your user only and needs no administrator rights. It adds a Start menu entry, puts `slate` on your PATH, and offers itself for `.md`, `.txt` and a few other text files. Uninstalling takes all of that back out.

The installer is not code-signed yet, so Windows SmartScreen will warn. Choose "More info", then "Run anyway".

**macOS** 14.5 or later. Open the `.dmg` and drag slate to Applications. It runs on Apple silicon and Intel. Apple has not notarised it yet, so macOS blocks the first launch: allow it under System Settings, Privacy & Security. To use `slate` in a terminal, link it once:

```
sudo ln -s /Applications/slate.app/Contents/MacOS/slate /usr/local/bin/slate
```

**Linux.** Install the `.deb` or `.rpm`, or run the `.AppImage`. It needs WebKitGTK 2.44 or later (Ubuntu 24.04, Fedora 40). The packages put `slate` on your PATH.

On macOS and Linux, `slate plan.md` keeps the terminal busy if slate wasn't running yet. Add `&`, or open slate first. `slate add` always returns.

## Use it from an agent

The command line is the whole API.

| Command | What happens |
|---|---|
| `slate plan.md` | Opens the file and brings slate to the front. |
| `slate --read plan.md` | The same, rendered. |
| `slate add plan.md` | Queues the file without taking focus. The tab is marked unread. |
| `slate add --scratch notes.md` | Copies the text into a note slate keeps. The file itself is not opened. |
| `slate -w plan.md` | Uses this project's own tab set. Works with `add` too. |
| `slate -h` | Lists all of the above. |

`add` works whether slate is running or not. If it is not, the tab is filed and waiting at the next launch.

For Claude Code, one line in `CLAUDE.md` is enough:

```
After writing a plan, report or review file, run `slate add --read <file>`.
```

## Privacy

slate makes no network requests. There is no update check, no crash reporting and no analytics. The only thing that leaves the app is a link you click, which opens in your default browser.

Your tabs, settings and vimrc live in one folder, and unsaved text is encrypted there. There is no password to forget.

| | Folder | What locks it |
|---|---|---|
| Windows | `%LOCALAPPDATA%\dev.mirako.slate\` | DPAPI, tied to your Windows account |
| macOS | `~/Library/Application Support/dev.mirako.slate/` | a key in your login Keychain |
| Linux | `~/.local/share/dev.mirako.slate/` | a key in your keyring (GNOME Keyring, KDE Wallet) |

On a Linux without a keyring, the key is a file in that same folder that only you can read. Someone who copies the whole folder can then read your notes.

 A copy of those files, from a backup, a synced folder, another account or a pulled disk, can't be read. Software running as you can still read them, because slate has to. So a notepad is still not a password manager. Settings, `keys.json` and the vimrc stay plain text so you can edit them by hand. Files you save are written exactly as you typed them.

slate reads and writes only files you pointed at: picked in a dialog, dropped on the window, named on the command line, or allowed in a prompt. A markdown file cannot make it open anything else.

## Build from source

You need [Bun](https://bun.sh) and [Rust](https://rustup.rs).

```
bun install
bun test
bun run tauri build
```

The installers land in `src-tauri/target/release/bundle/`. On Linux, install [Tauri's system packages](https://v2.tauri.app/start/prerequisites/#linux) first. `bun run tauri dev` runs it with live reload.

## Licence

MIT. See [LICENSE](LICENSE). The bundled fonts and libraries keep their own licences, listed in [THIRD-PARTY-LICENSES.md](THIRD-PARTY-LICENSES.md).
