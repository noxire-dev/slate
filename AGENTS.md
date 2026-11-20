# Working on slate

slate is a notepad for Windows 11: a Tauri 2 app with a TypeScript/CodeMirror front end (`src/`) in WebView2 and a
Rust side (`src-tauri/src/`). It keeps every tab without asking, renders markdown in a Read view, has optional vim
keys, and has no network code. Its users are developers who work beside coding agents and read the markdown those
agents write. It is meant for public release, so strangers install it. `PRODUCT.md` says who it is for,
`DESIGN.md` how it looks, and `LOOSE-ENDS.md` what is fixed, open, and was checked on the real exe.

## Words

- **tab set / workspace**: the tabs for one project folder (`ws-<folder>-<hash>.json`). Only `slate -w` picks one.
- **session**: the state files slate writes about 400 ms after each edit. `Session` in `src/session.ts` owns them.
- **Read**: the rendered markdown view of a tab (Ctrl+E). **scratch**: a note slate keeps, not a file on disk.
- **grant**: permission to read or write a path (`src-tauri/src/grants.rs`). **set aside**: a state file that
  failed to load or decrypt, moved out of the way and named in the status bar.
- **vault**: DPAPI encryption of unsaved text at rest (`src-tauri/src/vault.rs`).

## Ways to hurt yourself

1. **The user's real tabs.** Live data is in `%LOCALAPPDATA%\dev.mirako.slate\`: unsaved text, settings, `keys.json`,
   the vimrc, `grants.json`. `bun run tauri dev` uses the same identifier, so it reads and writes that folder. Never
   delete, hand-edit or "reset" anything there. Never kill a running slate.
2. **Single instance.** A second launch hands its files to the window that is already running. `slate x.md` from a
   test lands in the user's window.
3. **Data-loss paths.** Saving, closing, quitting and switching workspaces are where text gets lost. A change there
   gets a failing case in `src/session.test.ts` first.
4. **The file-access rule.** The page must not grant itself access. Pickers live on the Rust side, and nothing in the
   page writes the grant list. Keep it that way.
5. **No network.** Do not add a fetch, an update check, telemetry or a CDN font. The CSP in `tauri.conf.json`
   allows none, and the README promises none.
6. Other agents may be working in this repo. Check `git status` before committing and commit only your own files.

## Hit every surface

- A command: the `commands` list in `src/main.ts`. Its `name`, `aliases`, `hint` and `keys` feed the palette, the
  `:` bar and `keys.json`. Add it to `README.md` if users need to know.
- A command-line flag: `HELP` and the parser in `src-tauri/src/lib.rs`, the `Launch` type in `src/store.ts`, and the
  README's agent table.
- A Rust command: `generate_handler!` in `lib.rs`, a method on the `Store` interface in `src/store.ts`, and the fake
  in `session.test.ts`. Window or plugin permissions go in `src-tauri/capabilities/default.json`.
- A setting: `Settings` and `defaults` in `src/settings.ts`, the `settings-form` in `index.html`, and its wiring in
  `src/main.ts`.
- Done or found something: tick or add it in `LOOSE-ENDS.md`, and say how it was checked (typechecked, browser
  build, or real exe).

## Checks

Run from the repo root unless noted.

- `bun test` prints `15 pass` and `0 fail` (as of 2026-11-20; the count grows).
- `bunx tsc --noEmit` prints nothing.
- `cargo test` in `src-tauri/` ends `test result: ok. 8 passed; 0 failed`.
- `bun run tauri build` builds the installer into `src-tauri/target/release/bundle/nsis/`. It is slow; run it only
  when the installer itself changed.
- `Session` logic is tested through a fake `Store` (`fakeStore()` in `session.test.ts`). Never test against the real
  data folder.

## Windows

- `.gitattributes` forces LF (`* text=auto eol=lf`). Saved user files keep their own line endings and encoding
  (UTF-8, BOM, UTF-16).

## Finishing a change

1. The surfaces above that apply, changed.
2. `bun test`, `bunx tsc --noEmit` and, if Rust changed, `cargo test` all pass.
3. `LOOSE-ENDS.md` updated, saying whether it was seen on the real exe or only typechecked.
4. `git status` re-checked, then commit only your files with a plain message that says what changed.
