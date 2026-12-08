<img src="build/appicon.svg" width="72" align="left" alt="wate icon">

# wate — Wails Terminal Emulator

[![CI](https://github.com/Gerry3010/wate/actions/workflows/ci.yml/badge.svg)](https://github.com/Gerry3010/wate/actions/workflows/ci.yml)
[![Go](https://img.shields.io/github/go-mod/go-version/Gerry3010/wate?logo=go&logoColor=white)](go.mod)
[![Wails v3](https://img.shields.io/badge/Wails-v3-df0000?logo=wails&logoColor=white)](https://v3.wails.io)
[![Platforms](https://img.shields.io/badge/platforms-Linux%20%7C%20macOS-8b5cf6)](#building)
[![License: MIT](https://img.shields.io/badge/license-MIT-89b4fa.svg)](LICENSE)
[![Latest commit](https://img.shields.io/github/last-commit/Gerry3010/wate?color=a6e3a1)](https://github.com/Gerry3010/wate/commits/main)
[![Ko-fi](https://img.shields.io/badge/Ko--fi-support%20wate-ff5e5b?logo=ko-fi&logoColor=white)](https://ko-fi.com/gerre01)

A small, pretty terminal for Linux and macOS. Go backend, system WebView, no Electron.
(*wate* as in **W**ails **T**erminal **E**mulator — or *Why Another Terminal Emulator*. Pronounced like
"wait", which it never makes you do.)

Why: Warp is nice to look at but drowning in AI features. wate keeps the good parts —
blurred wallpaper, themes, sane split/tab keybinds, clickable links, a built-in
Markdown/code editor — and adds a *thin* Claude Code integration (launcher, status badge,
notifications, session sidebar) without any AI of its own.

![wate: terminal, Markdown preview, Claude Code pane and session sidebar](docs/screenshot.png)

> Status: usable daily driver on Linux (all planned features below work); macOS build untested so far.

## Features (planned → done)

- [x] Terminal panes via [xterm.js](https://xtermjs.org) (WebGL renderer) + `creack/pty`
- [x] Tabs and split panes with keyboard navigation, snapping dividers
- [x] Themes (TOML), blurred wallpaper / translucent window
- [x] Ctrl-click: URLs → browser, text files → built-in editor, everything else → default app
- [x] Editor pane (CodeMirror 6) with Code / Split / Preview modes for Markdown
- [x] `wate open <file>[:line]` from any wate shell opens the editor next to it
- [x] Session restore: tabs, splits, directories and open files come back on the next start
- [x] Settings pane (`Ctrl+,`) with theme preview cards and a keybinding recorder
- [x] Claude Code: launcher, tab badge, "waiting for input" notifications, session sidebar

## Keybindings (defaults)

| Action | Key |
|---|---|
| Split → new pane to the right | `Ctrl+Space` |
| Split → new pane below | `Ctrl+Shift+Space` |
| Focus pane left / right / up / down | `Shift+←` / `Shift+→` / `Shift+↑` / `Shift+↓` |
| Resize: move the nearest divider left / right / up / down | `Alt+Shift+←` / `→` / `↑` / `↓` |
| Close pane (last pane closes the tab) | `Ctrl+W` |
| Close tab (all its panes) | `Ctrl+Shift+W` |
| Swap pane with its neighbour | `Ctrl+Shift+Arrow` (or **Alt+drag** a pane onto another) |
| New tab / next / previous / tab *n* | `Ctrl+Shift+T` / `Ctrl+Tab` / `Ctrl+Shift+Tab` / `Alt+n` |
| Copy / paste | `Ctrl+Shift+C` / `Ctrl+Shift+V` (macOS also `Cmd+C` / `Cmd+V`) |
| Select text while a program owns the mouse | hold `Shift` while dragging (macOS: `Option`) |
| Jump / delete by word at the prompt | `Ctrl+←` / `Ctrl+→`, `Ctrl+Backspace` / `Ctrl+Delete` (`[terminal] word_keys`) |
| Launch Claude Code in the current directory | `Ctrl+Shift+K` |
| Toggle agent sidebar | `Ctrl+Shift+A` |
| Settings pane | `Ctrl+,` |
| Editor: cycle Code / Split / Preview | `Ctrl+Shift+P` |
| Editor: save | `Ctrl+S` |
| Search in terminal | `Ctrl+Shift+F` |
| Font bigger / smaller / reset | `Ctrl++` / `Ctrl+-` / `Ctrl+0` |

Everything is configurable in `~/.config/wate/config.toml` (created with the defaults on
first start). `[keys.darwin]` overrides bindings on macOS only. Terminal and editor appearance
are separate sections (`[terminal]`, `[editor]`): font, size, ligatures, line height, …
Default font is JetBrains Mono at 13px with ligatures. Powerline/Nerd-Font prompts (p10k,
starship) need a patched font: the default stack tries `JetBrainsMono Nerd Font` first —
Arch: `ttf-jetbrains-mono-nerd`, macOS: `brew install font-jetbrains-mono-nerd-font`.

## Installing

Grab a build from the [Releases](https://github.com/Gerry3010/wate/releases) page:

- **Linux x86_64:** `.AppImage` (portable), `.deb`, `.rpm`, or a plain `.tar.gz` with the binary.
- **macOS (Apple Silicon + Intel):** `.dmg` / `.app.zip`. The bundle is ad-hoc signed, so on the
  first start right-click → *Open* (or `xattr -d com.apple.quarantine wate.app`).

Every tag `vX.Y.Z` is built by the [release workflow](.github/workflows/release.yml); the notes come
from [CHANGELOG.md](CHANGELOG.md) and each asset has a SHA-256 in `SHA256SUMS.txt`.

## Building

Requirements: Go 1.24+, Node 20+, and the platform toolchain:

- **Linux:** GTK 4 and WebKitGTK 6.0 dev packages — Arch: `gtk4 webkitgtk-6.0`,
  Debian/Ubuntu: `libgtk-4-dev libwebkitgtk-6.0-dev`.
- **macOS:** Xcode command line tools.

```sh
go install github.com/wailsapp/wails/v3/cmd/wails3@v3.0.0-beta.18
make build      # → bin/wate
make dev        # hot-reloading dev build
make test       # go test + vitest
```

## Claude Code

No AI inside wate — just a good seat for Claude Code:

- `Ctrl+Shift+K` starts `claude` in a new pane in the current directory (`[claude] command`).
- Any pane running Claude gets a status dot in its tab: blue = working, yellow = waiting for
  you, green = finished. The pane frame lights up while Claude waits.
- `Ctrl+Shift+A` opens the session sidebar (directory, state, last message, how full the context
  window is); click a row to jump. The sort menu can put the fullest context on top.
  wate sizes the window as Claude Code does: 1M from the first turn for Opus 4.7 and later,
  Sonnet 5, Haiku 5, Fable and Mythos, 200k for older models. `[claude] context_window` overrides
  it, which is needed only with `CLAUDE_CODE_DISABLE_1M_CONTEXT` set.
- Copying out of Claude Code works: it hands the text to the terminal with OSC 52, and wate puts
  it on the clipboard (`[terminal] osc52 = false` turns that off; a program can never *read* the
  clipboard). Claude Code owns the mouse, so drag with `Shift` held to select text yourself.
- When a session finishes or needs you while you are looking elsewhere, it goes into the bell in
  the tab bar. In wate it shows as a banner for a few seconds; with wate in the background, the
  desktop gets one notification that counts what is unread. Sessions can post to the bell
  themselves (`wate_notify`, `wate ctl notify`) and read it (`wate_notifications`).

Process detection works out of the box. For precise states run **`wate install-hooks`** once:
it registers `wate hook <event>` for `SessionStart`, `UserPromptSubmit`, `Notification`, `Stop`
and `SessionEnd` in `~/.claude/settings.json` (existing hooks are kept, a backup is written).
Outside wate the hooks are silent no-ops.

### Root agent

Turn on `[root] enabled` and wate starts one more Claude Code session that keeps an eye on
every other session in every window. It runs in a panel over the tabs: the Root button in the
bottom right corner, the button in the Claude sidebar or `Ctrl+Shift+O` brings it up. `[root]
layout` (or the panel's own pane menu) decides how it opens: as a drawer from the right, a
floating panel, or dropping down from the top. The drawer and the drop-down stop at the Claude
sidebar while it is open. With `[root] docked` they sit beside the terminals, which make room
for them while they are open. Drag the panel's free edge to resize it; the floating panel takes
any edge or corner. Drag the root pane's bar to move the panel anywhere in the window: a drawer
or a drop-down comes off its edge and floats where you let go, at the size it had. wate keeps
the size in `[root]`, in percent of the window, between 320 × 160 pixels and 85 %, and the
floating panel's place in `overlay_x` and `overlay_y`; "Back to the middle" in the pane menu
centres it again.

wate does the watching itself, without a model. A session that has sat on a permission prompt
or ended on a question for `waiting_minutes` (10) without you looking at it goes into a queue,
and so does one whose context is `context_percent` (85) full. The root agent waits on that
queue with a background command, `wate ctl watch --once`, which ends as soon as something
arrives. Its ending is what wakes the agent, so an hour with nothing to report costs nothing.

Once awake it reads the session's transcript and picks one of three things: a desktop
notification that takes you to the pane, an answer sent to the session with Claude Code's own
SendMessage, or a new session (at most `max_sessions` at once, 3 by default). Anything it does
on its own, it tells you about. It cannot grant permissions.

New sessions go where they belong: the root agent reads the titles of your tabs and adds the
session as a split to the one that fits, or opens a tab with a fitting name. When you asked for
the session it takes you there; when it opened one on its own, the session stays in the
background. A directory Claude Code does not trust yet always comes to the front, because the
session first asks you about that. A session it finds in the wrong tab it only moves once you
have agreed. Outside its own tab it may close only empty panes, shells at their prompt with
nothing running and no session offered for resuming, such as the one a session leaves behind
when it moves.

Ask it for Remote Control and it switches it on. In a running session wate enters
`/remote-control` at the prompt, as the sidebar's menu does, but only while the session waits
at an empty prompt line; if it is busy, shows a dialog or has text on the prompt, nothing is
typed and the agent tells you. A session it opens can start with Remote Control on, and its
session list shows which sessions have it on, with the link to continue them at.

Its extra tools (`wate_sessions`, `wate_tabs`, `wate_session_open`, `wate_session_focus`,
`wate_session_move`, `wate_session_remote_control`, `wate_tab_color`, `wate_restart`,
`wate_restart_status`, `wate_restart_cancel`, `wate_restart_manifest`, `wate_session_resume`) are
not offered to other sessions, and wate answers them only for the root agent's own pane, which it
recognises by that pane's token. Its session is continued across restarts, and its auto-memory belongs to
`[root] cwd`. `[root] instructions` replaces the built-in instructions with a file of your own,
where `{{WATCH}}` stands for the watcher command.

It needs the hooks (`wate install-hooks`). Without them wate cannot tell a permission prompt
from a finished turn.

`[claude] subagent_depth = 1` puts `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH` into every pane:
sessions may start subagents, and those start none of their own.

### Desktop integration (Linux)

`make install` puts `wate` in `~/.local/bin` with a desktop entry that declares
`MimeType=inode/directory`, so folders offer *Open With → wate*. `make install-nautilus` adds a
first-level **Open in wate** entry to Nautilus' context menu (folder and background; needs the
`nautilus-python` package). `wate <dir>` opens the directory as a new tab in the running wate
(or starts one) — handy for launcher keybindings like Super+T.

## Shell integration

wate loads a small zsh snippet automatically (via `ZDOTDIR`, no rc-file edits) that emits the
working directory (OSC 7) and prompt marks (OSC 133). That is what makes new panes open in the
current directory and — like kitty — lets wate resize without the duplicated-prompt artifact
xterm.js-based terminals otherwise show with powerlevel10k. Disable with
`shell_integration = false`. bash and fish: `source ~/.config/wate/shell/wate.bash` /
`source ~/.config/wate/shell/wate.fish` in your rc file.

Claude Code is told that `Ctrl+Backspace` is a word delete (`CLAUDE_CODE_BS_AS_CTRL_BACKSPACE`):
it reads the `0x08` every terminal sends for that key as a plain backspace on Linux and macOS
otherwise, so the key would behave differently inside it than in the shell.

The snippet also binds the word-wise keys: `[terminal] word_keys` picks the modifier —
`"ctrl"` (default: `Ctrl+←/→` jumps, `Ctrl+Backspace` / `Ctrl+Delete` deletes a word), `"alt"`,
`"both"` or `"off"`. zsh gets them from the first prompt, i.e. after your own rc has had its say;
a changed setting applies to panes opened afterwards.

## CLI

Every shell started by wate has `$WATE_SOCKET`, `$WATE_PANE_ID` and `$WATE_TAB_ID` set, so the
`wate` binary can talk to the running instance:

```sh
wate open README.md:12      # open in an editor pane next to this terminal
wate ctl action split_down  # run any keybinding action by name
wate ctl input 'ls\n'       # type into the current pane
wate ctl notify 'Build failed' 'three tests are red'   # a notification in the bell
wate ctl notifications      # what is unread, as JSON
```

## Configuration

`Ctrl+,` opens the settings pane — vertical tabs for Themes, Background, Terminal, Editor,
Shell & Startup, Claude Code and Keybindings (click a binding, press the new keys). Every option
from `config.toml` is there. Saving edits the file in place: comments, order and your own keys
survive, and changes apply live. Editing the file by hand works just as well.

### Themes

Five themes are built in (Catppuccin Mocha, Dracula, Nord, Gruvbox Dark, Tokyo Night). wate
also **imports Ghostty and Alacritty colour schemes**, which means every scheme in
[iTerm2-Color-Schemes](https://github.com/mbadolato/iTerm2-Color-Schemes) (400+) works:
open a file in its `ghostty/` or `alacritty/` folder, copy the text and use *Settings → Themes →
Paste theme…* (give it a name), or import the downloaded file (*Import file…* or
`wate theme import <file>`). Your themes appear in their own group above the built-in ones, can be
deleted from their card, and live in `~/.config/wate/themes/<id>.toml` where you can tweak them;
the "Browse compatible themes" button links to the catalog. See [`internal/config/defaults.toml`](internal/config/defaults.toml) for every
key with its default. `wate --config <file>` uses a different file.

### Window size and second windows

`[window] width/height` is the default size; with `remember_size = true` (default) wate reopens
at the last size, position and maximised state. Starting wate while it is already running opens a
fresh window at the default size with a single tab; that window neither restores nor overwrites
the saved session — the first window owns it. `wate <dir>` still opens a tab in the running window.

### Import from another terminal

*Settings → Import* lists the terminals it finds on the machine — **Warp, Ghostty, Alacritty
and kitty** — with what each one can contribute: colour theme, font (family, size, ligatures),
window opacity, background image, key bindings, and for Warp the **saved tabs with their split
layouts, working directories, titles and colours** — optionally with Warp's **command history**:
the recent blocks (command + output) of every pane are replayed as scrollback, so the new tab
starts where the old one left off. Tick what you want and import; everything else stays untouched. Warp tabs are read from its SQLite database with the `sqlite3` command-line tool
(preinstalled on macOS, a small package on Linux).

### Sessions, tab titles and colours

The `⌄` button at the right of the tab bar (or a right-click on empty tab-bar space) saves the
current tabs — layouts, directories, open files, titles, colours and the terminal scrollback — under
a name and reopens saved sessions later (the scrollback comes back as dimmed history above a fresh
prompt). Sessions are plain JSON in `~/.config/wate/sessions/`. Double-click a tab to
rename it; right-click for colours.

The same menu lists **window backups**. wate keeps one per window, in
`~/.local/state/wate/backups.json`: the tabs with their layouts, directories, open files, titles,
colours and the Claude Code session of each pane, without the scrollback. A backup follows its
window as it changes and stays after the window is closed. A click opens it in a new window, and
the dialog that follows offers to reopen its agents, leaving out any session that is running
right now. Backups of closed windows go after 30 days; at most 20 are kept.

A tab names itself after the shell prompt: the working directory with `~` for home, parent
directories shortened when the path grows long (`~/Sy/GO-Projekte/wate`), and `ssh <host>` while an
ssh session is running in the focused pane. Hovering the tab shows the shell's own title and the
full path.

### Translucent window on GNOME

`mode = "translucent"` relies on the compositor for blur. On GNOME install
[Blur my Shell](https://extensions.gnome.org/extension/3193/blur-my-shell/) and add
`org.wails.wate` (or the `wate` window class) to its *Applications* whitelist.
`mode = "wallpaper"` blurs an image of your choice inside the window and works everywhere.

## Support

If wate makes your terminal life nicer, you can [buy Gerry a coffee on Ko-fi](https://ko-fi.com/gerre01) ☕

## License

MIT — see [LICENSE](LICENSE).
