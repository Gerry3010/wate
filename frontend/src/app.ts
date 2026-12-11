import { Clipboard, Window } from "@wailsio/runtime";

import { AccessService, AgentService, ConfigService, NoticeService, OpenerService, PaneBridge, RestartService, PtyService, SessionService, StateService, ThemeService, WindowService, type Access, type AccessState, type Config, type NoticeChange, type Resolved, type RestartStatus, type Session, type Target } from "./api";
import { backupOf, describeBackup, worthKeeping, fromImported, parseWindow, remapTree, ResumeOffers, type ImportedTab, type SavedClaude, type SavedPane, type SavedTab, type SavedWindow } from "./session";
import { AgentStore } from "./agent/store";
import { updateBadge } from "./agent/badge";
import { closeMenu, type MenuEntry } from "./ui/menu";
import { closeConfirm, showConfirm } from "./ui/confirm";
import { NoticeBell } from "./notices/bell";
import { Sidebar, shortPath } from "./sidebar/sidebar";
import { applyTheme, xtermTheme } from "./theme/apply";
import { Keymap, claimsChord } from "./keymap/keymap";
import { perf, takePerf } from "./perf";
import { keys, logKey, takeKeys } from "./keys-debug";
import { boxAt, dropText, dropZone, droppedPaths, shellCommand, zoneRect, zoneSplit, type Box, type DropZone } from "./drop";
import { DropHighlight, installDragMotion } from "./drop-overlay";
import { leaf, neighbor, type Dir, type Direction } from "./layout/tree";
import { moveItem } from "./tabs/order";
import type { Pane } from "./pane";
import { Tab, nextId, noteId } from "./tabs/tab";
import { findTab } from "./tabs/resolve";
import { dockable, fabRight, RootPanel, ROOT_LAYOUTS, rootLayout, type Obstacle } from "./root/panel";
import { TabBar, TAB_COLORS, tabColorValue } from "./tabs/tabbar";
import { TerminalPane, type PaneNotice } from "./terminal/pane";
import { statusView, type StatusHost } from "./terminal/status";
import { EditorPane } from "./editor/pane";
import { SettingsPane } from "./settings/pane";

/** Is the event inside a CodeMirror editor? Then the editor owns the drop, not us. */
function inEditor(target: EventTarget | null): boolean {
  return !!(target as HTMLElement | null)?.closest?.(".cm-editor");
}

/** A Claude Code session in the shape the session file keeps. */
function savedOf(s: Session): SavedClaude {
  return {
    title: s.title || s.message || "Claude Code",
    sessionId: s.session_id || undefined,
    cwd: s.cwd || undefined,
    model: s.context?.model || undefined,
    contextPercent: s.context_percent || undefined,
  };
}

/** Is the pane's shell at its prompt, with nothing running in front of it? */
function atShell(p: TerminalPane): boolean {
  return p.running === "";
}

/** Where a new pane goes: which pane is split, in which direction, and on which side of it. */
export interface SplitAt {
  dir?: Dir;
  target?: string | null;
  before?: boolean;
  /** Share of the divider the *new* pane should get (0..1); the default is an even split. */
  ratio?: number;
}

/** Top-level UI state: tabs, panes, keybindings and the actions they trigger. */
/** Scrollback kept per pane (bytes of ANSI text): named sessions keep more than the auto-restore file. */
const SESSION_SCROLLBACK = 256 * 1024;

/** How long a dragged pane has to rest on a tab button before that tab comes forward. */
const SPRING_MS = 400;
/** Where the backend files the root agent's pane: it is in no tab, and the id is only a name. */
const ROOT_TAB = "tab-root";
const RESTORE_SCROLLBACK = 48 * 1024;

/** How often a window saves its state even when nothing told it to (see the constructor). */
const PERIODIC_SAVE_MS = 3 * 60 * 1000;
/**
 * Sessions brought back together start this far apart. On 4 Dec 2026 all 29 sessions wate
 * started in the same second after a reboot ran without registering with Claude Code; every
 * one started on its own later did register.
 */
const RESUME_SPACING_MS = 1500;

export class WateApp {
  readonly tabs: Tab[] = [];
  active: Tab | null = null;
  private tabBar: TabBar;
  private content = document.createElement("div");
  private main = document.createElement("div");
  readonly agents = new AgentStore();
  /** The root agent's panel, over the tabs (see RootPanel). */
  readonly rootPanel: RootPanel;
  /** wate's notification list, in the tab bar (see NoticeBell). */
  readonly bell: NoticeBell;
  /** The "time's up" question while it is on screen, so the round ending can take it away. */
  private expiredCard: HTMLElement | null = null;
  /** The "Reopen N agents?" question while it is on screen (see resumeForRoot). */
  private reopenCard: HTMLElement | null = null;
  private sidebar: Sidebar;
  private keymap: Keymap;
  private fontDelta = 0;
  private theme?: Resolved;
  private saveTimer?: ReturnType<typeof setTimeout>;
  private restoring = false;

  configPath = "";

  constructor(root: HTMLElement, public config: Config) {
    this.keymap = new Keymap(config.keys, config.general.passthrough ?? []);
    this.tabBar = new TabBar({
      activate: (t) => this.activate(t),
      close: (t) => this.closeTab(t),
      newTab: () => this.newTab(),
      openSettings: () => this.openSettings(),
      renameTab: (t, title) => {
        t.customTitle = title;
        t.onChange?.();
      },
      colorTab: (t, color) => {
        t.color = color;
        t.onChange?.();
      },
      requestRender: () => this.refreshChrome(),
      moveTab: (t, to) => this.moveTab(t, to),
      otherWindows: async () => {
        const all = (await WindowService.Windows().catch(() => [])) ?? [];
        return all.filter((w) => w.id !== this.windowId).map((w) => ({ id: w.id, index: w.index }));
      },
      moveTabToWindow: (t, to) => void this.moveTabToWindow(t, to),
      dropTabOutside: (t, x, y) => void this.dropTabOutside(t, x, y),
      prepareRestart: () => void this.prepareRestart(),
      listSessions: async () => (await SessionService.List()) ?? [],
      saveSession: (name) => void this.saveNamedSession(name),
      openSession: (id) => void this.openNamedSession(id),
      deleteSession: (id) => void SessionService.Delete(id).catch((err) => console.warn("delete session:", err)),
      listBackups: async () => (await StateService.Backups().catch(() => null)) ?? [],
      restoreBackup: (id) => void StateService.RestoreBackup(id).catch((err) => console.warn("restore backup:", err)),
      deleteBackup: (id) => void StateService.DeleteBackup(id).catch((err) => console.warn("delete backup:", err)),
      openImport: () => this.openSettings("import"),
      agentStatus: (t) => this.agents.forTab(t.id),
    });
    this.sidebar = new Sidebar(this.agents, {
      jumpTo: (s) => this.jumpToSession(s),
      launch: () => void this.launchClaude(),
      restartNow: () => void RestartService.Finish(),
      restartCancel: () => void RestartService.Cancel().catch((err) => console.warn("restart:", err)),
      launchLabel: this.keymap.label("launch_claude") || "Launch",
      toggleLabel: this.keymap.label("toggle_sidebar"),
      onVisibility: () => {
        this.active?.render();
        this.placeRootFab();
      },
      sendToPane: (paneId, text) => void PtyService.WriteToPane(paneId, text).catch((err) => console.warn("write to pane:", err)),
      resume: (sessionId, cwd) => void this.resumeClaude(sessionId, cwd),
      windowId: () => this.windowId,
      openRoot: () => void this.openRoot(),
      rootEnabled: () => this.config.root.enabled,
    });
    this.content.className = "content";
    this.main.className = "main";
    this.main.append(this.content, this.sidebar.element);
    this.rootPanel = new RootPanel(this.keymap.label("open_root"));
    this.rootPanel.setLayout(rootLayout(config.root.layout), config.root.docked);
    this.rootPanel.setSizes(config.root);
    this.rootPanel.onVisibility = (open) => {
      // Closing it hands the keys back to whatever was in front before.
      if (!open) this.active?.focusPane();
      this.reportFocus();
      this.placeRootFab();
    };
    window.addEventListener("resize", () => this.placeRootFab());
    this.rootPanel.onResize = (sizes) => {
      this.placeRootFab();
      const values = Object.fromEntries(Object.entries(sizes).map(([k, v]) => [`root.${k}`, v]));
      void ConfigService.Set(values).catch((err) => console.warn("root panel size:", err));
    };
    // Dragged by its bar, the panel floats: out of its dock first, then where it is let go.
    this.rootPanel.onFloat = () => {
      this.rootPanel.setLayout("overlay", false);
      this.placeRootPanel();
    };
    this.rootPanel.onMoved = (sizes) => {
      this.placeRootFab();
      const values = Object.fromEntries(Object.entries(sizes).map(([k, v]) => [`root.${k}`, v]));
      void ConfigService.Set({ ...values, "root.layout": "overlay" }).catch((err) => console.warn("root panel place:", err));
    };
    this.bell = new NoticeBell({
      open: (id) => void NoticeService.Open(id).catch((err) => console.warn("open notice:", err)),
      markAllRead: () => void NoticeService.MarkAllRead().catch((err) => console.warn("notices:", err)),
      clear: () => void NoticeService.Clear().catch((err) => console.warn("notices:", err)),
    });
    this.tabBar.addTool(this.bell.button);
    NoticeService.List().then((l) => this.bell.update(l)).catch(() => {});
    root.append(this.tabBar.element, this.main, this.rootPanel.element, this.rootPanel.fab, this.bell.banners);
    this.placeRootPanel();
    // Docked, the root panel and the terminals are on screen together, and moving between them
    // need not change any tab's focus: only the DOM's focus says which one has the keys.
    document.addEventListener("focusin", () => this.reportFocus());
    window.addEventListener("keydown", (e) => this.onKey(e), { capture: true });
    // A dropped file would otherwise navigate the WebView to file:///… — the image then covers
    // every pane and only a restart brings them back. So wate takes the drop itself (see drop.ts).
    for (const type of ["dragenter", "dragover"] as const) {
      window.addEventListener(type, (e) => {
        if (inEditor(e.target)) return;
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
      }, { capture: true });
    }
    window.addEventListener("drop", (e) => this.onDrop(e), { capture: true });
    this.drops = new DropHighlight(root);
    installDragMotion({ move: (x, y) => this.previewDrop(x, y), leave: () => this.endDrag() });
    window.addEventListener("focus", () => this.reportFocus());
    window.addEventListener("blur", () => this.reportFocus());
    this.agents.subscribe(() => this.onAgentsChanged());
    AgentService.List().then((l) => this.agents.replaceAll(l ?? [])).catch(() => {});
    window.addEventListener("beforeunload", () => void this.saveSession(true));
    // Besides every change: every few minutes, so session.json and the backup never lag far
    // behind what is on screen (a session's title or context moves without a layout change).
    window.setInterval(() => void this.saveSession(), PERIODIC_SAVE_MS);
  }

  // ---- session persistence ------------------------------------------------

  /** Debounced: called after every structural change. */
  /** Set for windows opened while another wate runs: they neither restore nor save the session. */
  /** This window's name, as Wails and the backend know it. */
  windowId = "";
  /** "session" restores this window's saved tabs, "backup" the ones a backup put in its slot;
   *  "empty" starts clean. */
  restoreMode = "session";
  /** Whether this window writes its tabs back — separate from whether it restored any. */
  persist = true;
  /** This window's slot in session.json and window.json; stable across runs. */
  stateKey = "w-1";
  /** Whether the root agent's tab lives in this window (see Bootstrap.Root). */
  hostsRoot = false;

  private saveDeadline = 0;

  /** The drop preview, and when the native path last delivered one (the DOM fallback defers to it). */
  private drops?: DropHighlight;
  private lastNativeDrop = 0;
  /** Pane geometry for the drag in progress: measuring it per motion event would make the whole
   *  window (terminal included) lay out again several times a second. */
  private dragRects?: (Box & { id: string })[];
  /** What the last drop resolved to — `wate ctl debug` prints it. */
  private lastDrop?: { paths: string[]; x: number; y: number; pane: string | null; zone: DropZone };

  scheduleSave() {
    if (this.restoring || !this.persist || !this.config.general.restore_session) return;
    const now = Date.now();
    // Debounced, but with a ceiling: a busy pane would otherwise push the save out forever.
    if (this.saveTimer && now > this.saveDeadline) return;
    if (!this.saveTimer) this.saveDeadline = now + 5000;
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      void this.saveSession();
    }, 800);
  }

  async saveSession(immediate = false): Promise<void> {
    if (this.restoring || !this.persist || !this.config.general.restore_session) return;
    perf.saves++;
    const state = await this.snapshot(immediate, RESTORE_SCROLLBACK);
    await StateService.Save(JSON.stringify(state)).catch((err) => console.warn("session save:", err));
    // The window's backup, which outlives it (tab bar dropdown). Written only when it changed:
    // most saves are about terminal text, which the backup leaves out.
    const backup = backupOf(state);
    const json = backup && worthKeeping(backup) && JSON.stringify(backup);
    if (json && json !== this.lastBackup) {
      this.lastBackup = json;
      await StateService.SaveBackup(json).catch((err) => console.warn("backup save:", err));
    }
  }

  /** The backup last written, so an unchanged one is not written again. */
  private lastBackup = "";

  /** Serialise this window's tabs (layout, cwds, open files, titles, colours, and — with
   *  scrollback — the terminal text). Each window saves only itself; the backend keeps the
   *  slots apart. */
  async snapshot(immediate = false, scrollback = 0): Promise<SavedWindow> {
    const tabs: SavedTab[] = [];
    for (const t of this.tabs) {
      if (!t.tree) continue;
      const panes: SavedPane[] = [];
      for (const p of t.panes.values()) {
        if (p instanceof EditorPane) panes.push({ id: p.id, kind: "editor", path: p.path });
        else if (p instanceof TerminalPane) {
          // lastKnownCwd is what OSC 7 reported; only ask the backend when the shell stayed quiet.
          const cwd = p.lastKnownCwd() || (immediate ? "" : await p.cwd().catch(() => ""));
          panes.push({
            id: p.id,
            kind: "terminal",
            cwd,
            replay: scrollback > 0 ? p.serialize(scrollback) || undefined : undefined,
            claude: this.claudeOf(p),
          });
        }
      }
      if (panes.length === 0) continue;
      tabs.push({ tree: t.tree, focused: t.focusedId, panes, title: t.customTitle || undefined, color: t.color || undefined });
    }
    const active = this.active ? this.tabs.indexOf(this.active) : 0;
    return { key: this.stateKey, active: Math.max(active, 0), tabs, root: this.rootPanel.pane ? true : undefined };
  }

  /** Store the current tabs under a name (tab bar dropdown). */
  async saveNamedSession(name: string): Promise<void> {
    try {
      const w = await this.snapshot(false, SESSION_SCROLLBACK);
      // Named sessions stay on the v1 shape: Go counts .tabs[].panes to show "3 tabs, 5 panes".
      await SessionService.Save(name, JSON.stringify({ version: 1, active: w.active, tabs: w.tabs }));
    } catch (err) {
      console.warn("save session:", err);
    }
  }

  /** Open a named session: its tabs are added after the current ones. */
  async openNamedSession(id: string): Promise<void> {
    try {
      const saved = parseWindow(await SessionService.Load(id));
      if (!saved) throw new Error("session file is empty or invalid");
      const opened = await this.openTabs(saved.tabs);
      const active = opened[Math.min(saved.active, opened.length - 1)];
      if (active) this.activate(active);
    } catch (err) {
      console.warn("open session:", err);
    }
  }

  /** Open tabs delivered by the importer (Warp etc.). */
  async importTabs(tabs: ImportedTab[]): Promise<number> {
    const opened = await this.openTabs(fromImported(tabs));
    if (opened[0]) this.activate(opened[0]);
    return opened.length;
  }

  /**
   * The start came up without any tabs to restore, yet an earlier run left a backup: offer it.
   * This is the way back when session.json lost a window (on 25 Nov 2026 closing the last
   * window dropped its slot, and the next start had one empty tab).
   */
  async offerLastLayout(): Promise<void> {
    const last = await StateService.LastBackup().catch(() => null);
    const saved = last && parseWindow(last.data);
    const summary = last && describeBackup(last.data);
    if (!last || !saved || !summary || !worthKeeping(saved)) return;
    const when = new Date(last.saved_at);
    const at = Number.isNaN(when.getTime())
      ? ""
      : ` from ${when.toDateString() === new Date().toDateString() ? "" : `${when.toLocaleDateString([], { day: "numeric", month: "short" })} `}${when.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
    const count = [`${summary.tabs} tab${summary.tabs === 1 ? "" : "s"}`, summary.agents ? `${summary.agents} agent${summary.agents === 1 ? "" : "s"}` : ""].filter(Boolean).join(", ");
    showConfirm(
      "Reopen your last layout?",
      `wate started without its tabs. The newest backup${at} holds ${count}:`,
      [
        { label: "Not now", onSelect: () => {} },
        { label: "Reopen", primary: true, onSelect: () => void this.adoptLayout(saved) },
      ],
      { list: saved.tabs.map((t, i) => t.title || describeBackup(JSON.stringify({ ...saved, tabs: [t] }))?.label || `Tab ${i + 1}`) },
    );
  }

  /** Open a backup's tabs in this window, in place of the one fresh shell it started with. */
  private async adoptLayout(saved: SavedWindow): Promise<void> {
    const fresh = this.tabs.length === 1 && this.tabs[0].panes.size === 1 ? this.tabs[0] : null;
    this.restoring = true;
    let opened: Tab[] = [];
    try {
      opened = await this.openTabs(saved.tabs);
      const active = opened[saved.active] ?? opened[0];
      if (active) this.activate(active);
      this.active?.focusPane();
    } finally {
      this.restoring = false;
    }
    if (fresh && opened.length) this.closeTab(fresh);
    this.offerReopen(opened);
    this.scheduleSave();
  }

  /** Rebuild tabs from the saved state; returns false when nothing was restored. */
  async restoreSession(): Promise<boolean> {
    const asked = this.restoreMode === "backup" || (this.restoreMode === "session" && this.config.general.restore_session);
    if (!asked) return false;
    const saved = parseWindow(await StateService.Load().catch(() => ""));
    if (!saved) return false;
    this.restoring = true;
    try {
      const opened = await this.openTabs(saved.tabs);
      const active = opened[saved.active];
      if (active) this.activate(active);
      this.active?.focusPane();
      this.offerReopen(opened);
      return this.tabs.length > 0;
    } finally {
      this.restoring = false;
    }
  }

  /** Create tabs from saved descriptions (session restore, named sessions, imports). */
  private async openTabs(saved: SavedTab[]): Promise<Tab[]> {
    const opened: Tab[] = [];
    // A session that runs right now, in this window or another, is not offered again: a window
    // brought back from a backup, or a named session, can name one, and a second
    // `claude --resume` of it would have two Claudes writing one transcript.
    const live = await this.liveSessionIds();
    // Nor is one session offered by two panes: on 4 Dec 2026 a pane it had failed to come up
    // in still pointed at it, beside the pane it had been opened in afterwards.
    const offered = new Set<string>();
    for (const st of saved) {
      const tab = new Tab();
      tab.customTitle = st.title ?? "";
      tab.color = st.color ?? "";
      this.wireTab(tab);
      const map = new Map<string, string>();
      const panes: Pane[] = [];
      const starts: Promise<unknown>[] = [];
      for (const sp of st.panes) {
        if (sp.kind === "editor") {
          const pane = this.makeEditor(tab, sp.path);
          map.set(sp.id, pane.id);
          panes.push(pane);
          starts.push(pane.load().catch((err) => {
            console.warn("restore editor:", err);
            tab.remove(pane.id);
          }));
        } else {
          const pane = this.makeTerminal(tab, { cwd: sp.cwd, replay: sp.replay, visible: false });
          const sid = sp.claude?.sessionId;
          if (sp.claude && !(sid && (live.has(sid) || offered.has(sid)))) {
            if (sid) offered.add(sid);
            this.offers.remember(pane.id, sp.claude);
            pane.setNotice(this.claudeNotice(pane, sp.claude));
          }
          map.set(sp.id, pane.id);
          panes.push(pane);
          starts.push(pane.start());
        }
      }
      const tree = remapTree(st.tree, map);
      if (!tree || panes.length === 0) continue;
      this.tabs.push(tab);
      // Attach without activating: tabs come up hidden (no GPU renderer yet) and the caller
      // picks the one to show; the tab bar is refreshed once at the end.
      if (!tab.element.parentElement) this.content.appendChild(tab.element);
      tab.restore(tree, panes, st.focused ? map.get(st.focused) ?? null : null);
      // One broken pane must not stop the remaining tabs from opening (and must never make
      // the next auto-save forget them).
      const results = await Promise.allSettled(starts);
      for (const r of results) if (r.status === "rejected") console.warn("restore pane:", r.reason);
      opened.push(tab);
    }
    if (this.active) this.refreshChrome(this.active);
    this.scheduleSave();
    return opened;
  }

  // ---- Claude Code --------------------------------------------------------

  /** The Claude Code sessions running in any wate window now. */
  private async liveSessionIds(): Promise<Set<string>> {
    const all = (await AgentService.List().catch(() => null)) ?? [];
    return new Set(all.filter((s) => s.status !== "idle" && s.session_id).map((s) => s.session_id));
  }

  /** The Claude Code session running in a pane, in the shape the session file keeps. */
  private claudeOf(p: TerminalPane): SavedClaude | undefined {
    const s = this.agents.forPane(p.id);
    // A pane restored from the file has nothing live in it; without the fallback its offer
    // to resume would be dropped by the very next save.
    return this.offers.forSave(p.id, s && savedOf(s));
  }

  /** The block a restored pane shows where its Claude session was: one click brings it back. */
  private claudeNotice(pane: TerminalPane, c: SavedClaude): PaneNotice {
    const cmd = () => this.config.claude.command || "claude";
    return {
      title: c.title,
      detail: [c.cwd ? shortPath(c.cwd) : "", c.model ?? "", c.contextPercent ? `context ${c.contextPercent} %` : ""].filter(Boolean).join("  ·  "),
      action: c.sessionId ? "Resume" : "Continue",
      // The hint is the short form; what actually runs carries the flags as well, and the
      // inline MCP definition among them is far too long to put in front of anybody. Without
      // a session id the backend picks the conversation when the block is pressed.
      hint: c.sessionId ? `${cmd()} --resume ${c.sessionId}` : "The newest conversation in this folder that is not open in another pane",
      onActivate: () => void this.reopenIn(pane, c).then(() => pane.focus()),
    };
  }

  /**
   * Bring a pane's Claude session back where it was. Starts queue up behind each other, a
   * moment apart; resolves once this one has been typed in, or refused.
   */
  private reopenIn(pane: TerminalPane, c: SavedClaude, retry = false): Promise<boolean> {
    const turn = this.resumeLine.then(() => this.startResume(pane, c, retry));
    this.resumeLine = turn.then(() => new Promise((done) => window.setTimeout(done, RESUME_SPACING_MS)));
    return turn;
  }

  private async startResume(pane: TerminalPane, c: SavedClaude, retry: boolean): Promise<boolean> {
    if (this.paneById(pane.id) !== pane) return false;
    // The backend has the last word: it knows every window's sessions, and watches the start.
    // For a pane saved without a session id it also picks the conversation: never
    // `claude --continue`, which on 11 Dec 2026 took one running in another tab.
    const cwd = c.cwd || (await pane.cwd().catch(() => ""));
    const verdict = await AgentService.BeginResume({
      pane: pane.id,
      session_id: c.sessionId ?? "",
      title: c.title,
      cwd,
      tab: this.tabOfPane(pane.id)?.title ?? "",
      retry,
    }).catch((err) => {
      console.warn("resume:", err);
      // Without the backend's word a known session still comes back, an unknown one does not.
      return { session_id: c.sessionId ?? "", refused: c.sessionId ? "" : String(err) };
    });
    const id = verdict.session_id;
    if (verdict.refused || !id) {
      console.warn(`resume in ${pane.id}: ${verdict.refused || "no session to resume"}`);
      this.offers.forget(pane.id);
      this.scheduleSave();
      return false;
    }
    this.ended.delete(pane.id);
    // Through ClaudeArgs, not assembled here: a session brought back this way has to come back
    // with the same flags one wate starts itself, or it returns without the pane tools and
    // cannot answer a restart with anything but the shell.
    const cmd = this.config.claude.command || "claude";
    const args = (await ConfigService.ClaudeArgs(id).catch(() => null)) ?? [cmd, "--resume", id];
    pane.runCommand(shellCommand(args));
    return true;
  }

  /**
   * After a restore, ask once whether the agents should all come back: the same as pressing
   * every pane's Resume, without going through the tabs to find them. "Not now" leaves the
   * blocks where they are, so any of them can still be brought back by hand.
   */
  private offerReopen(tabs: Tab[]) {
    const waiting: [TerminalPane, SavedClaude][] = [];
    for (const tab of tabs) {
      for (const p of tab.panes.values()) {
        if (!(p instanceof TerminalPane) || !p.hasNotice()) continue;
        // A pane saved without a session id keeps its block for a click: which conversation
        // was in it is a guess, and not one to make for every pane at once.
        const c = this.offers.offerFor(p.id);
        if (c?.sessionId) waiting.push([p, c]);
      }
    }
    if (waiting.length === 0) return;
    const n = waiting.length;
    this.reopenCard = showConfirm(
      n === 1 ? "Reopen the agent?" : `Reopen ${n} agents?`,
      `Claude Code was running in ${n === 1 ? "one pane" : `${n} panes`} of this window:`,
      [
        { label: "Not now", onSelect: () => {} },
        {
          label: "Reopen",
          primary: true,
          onSelect: () => {
            // Without moving the focus: the user stays in the pane they were in, and the
            // sessions come up in the background tabs where they were.
            for (const [p, c] of waiting) {
              // The root agent may have brought some back already; a second resume would
              // type the command into the running session.
              if (!p.hasNotice()) continue;
              p.dismissNotice();
              void this.reopenIn(p, c);
            }
          },
        },
      ],
      { list: waiting.map(([, c]) => c.title) },
    );
  }

  /** Backend event: a session changed. */
  onAgentStatus(s: Session) {
    this.agents.apply(s);
    if (s.status === "idle") {
      // Remembered for wate_session_resume with this id, which may bring it back right here.
      if (s.session_id && this.paneById(s.pane_id) instanceof TerminalPane) this.ended.set(s.pane_id, savedOf(s));
      return;
    }
    this.ended.delete(s.pane_id);
    if (s.session_id) this.retireOffersOf(s.session_id, s.pane_id);
  }

  /**
   * A session runs in pane now: any other pane still offering it is out of date, and resuming
   * it there would put a second Claude on its transcript.
   */
  private retireOffersOf(session: string, pane: string) {
    let changed = false;
    for (const t of this.tabs) {
      for (const p of t.panes.values()) {
        if (p.id === pane || !(p instanceof TerminalPane) || this.offers.offerFor(p.id)?.sessionId !== session) continue;
        this.offers.forget(p.id);
        p.dismissNotice();
        changed = true;
      }
    }
    if (changed) this.scheduleSave();
  }

  /** Last status painted per pane, so an unchanged one costs no DOM work. */
  private paneStatus = new Map<string, string>();

  /** Resume offers carried over from the state file; see ResumeOffers. */
  private offers = new ResumeOffers();

  /** The session that ended last in each pane, while the pane has no other (onAgentStatus). */
  private ended = new Map<string, SavedClaude>();

  /** Where the next session start queues up (reopenIn). */
  private resumeLine: Promise<unknown> = Promise.resolve();

  /** The tab button a dragged pane is resting on, and since when. */
  private springTab: { id: string; at: number } | null = null;

  /** What the backend says about each pane: who opened it, what it has been opened up to. */
  private access = new Map<string, AccessState>();

  /** Fold a pane's standing into its status bar. The bar itself skips an unchanged repaint. */
  private refreshBars() {
    const none: Access = { read: false, write: false, manage: false };
    const root = this.rootPanel.pane;
    if (root) {
      const st = this.access.get(root.id);
      root.bar.update({ ...statusView({ openedByAgent: false, agentStatus: this.agents.forPane(root.id)?.status, command: "", access: st?.access ?? none }), label: "Root agent" });
    }
    for (const t of this.tabs) {
      for (const p of t.panes.values()) {
        if (!(p instanceof TerminalPane)) continue;
        const st = this.access.get(p.id);
        p.bar.update(
          statusView({
            openedByAgent: !!st?.owner,
            agentStatus: this.agents.forPane(p.id)?.status,
            command: p.running,
            access: st?.access ?? none,
          }),
        );
      }
    }
  }

  /**
   * The window was asked to close while agents were still working in it.
   *
   * Closing it would end them mid-thought, so the close was called off and this asks instead.
   * "Wait, then close" puts the same question to the agents in this window rather than to the
   * user, and closes the window once they have answered. It never restarts anything; only the
   * Sessions menu does that.
   */
  onConfirmClose(req: { agents: number }) {
    const n = req.agents;
    showConfirm(
      `${n} ${n === 1 ? "agent is" : "agents are"} still running`,
      "Closing this window ends their sessions. You can ask them whether now is a good moment.",
      [
        { label: "Cancel", onSelect: () => {} },
        { label: "Wait, then close", onSelect: () => void this.prepareClose() },
        {
          label: "Close now",
          danger: true,
          onSelect: () => void RestartService.AllowClose().then(() => Window.Close()),
        },
      ],
    );
  }

  /** A restart round opened, changed or ended. */
  onRestartChanged(st: Parameters<typeof this.sidebar.setRestart>[0]) {
    // A window being closed asks only its own agents; the other windows have no part in it.
    const mine = st?.pending && (!st.window || st.window === this.windowId) ? st : null;
    // The time's-up question is moot once the round is over, more time was given, or everyone
    // has agreed after all.
    if (this.expiredCard?.isConnected && (!mine || !mine.expired || (!mine.unanswered && !mine.waiting))) closeConfirm();
    // The panel is where the round is shown, so it has to be open to be of any use.
    if (mine) this.sidebar.toggle(true);
    this.sidebar.setRestart(mine);
  }

  /** A notice came in or was read: the bell follows, and a new one shows as a banner. */
  onNotices(ch: NoticeChange) {
    this.bell.update(ch);
    if (ch.banner) this.bell.banner(ch.banner);
  }

  /** A click on the desktop summary: wate comes up with the list open. */
  openBell() {
    this.bell.openPanel();
  }

  /**
   * The round's deadline ran out with agents still silent or asking for more time. wate does
   * not end them by itself; it asks, in the middle of the window, what now.
   */
  onRestartExpired(st: RestartStatus) {
    const verb = st.window ? "Close" : st.relaunch ? "Restart" : "Quit";
    const what = st.window ? "close this window" : st.relaunch ? "restart wate" : "quit wate";
    const open = (st.rows ?? []).filter((r) => r.verdict !== "go");
    const until = st.deadline ? new Date(st.deadline).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
    const minutes = this.config.claude.restart_deadline || 5;
    const silent = open.filter((r) => r.verdict !== "wait").length;
    const title = silent && open.length === silent
      ? `${silent} ${silent === 1 ? "agent has" : "agents have"} not answered`
      : `${open.length} ${open.length === 1 ? "agent is" : "agents are"} not ready`;
    this.expiredCard = showConfirm(
      `Time's up: ${title}`,
      `You wanted to ${what}${until ? ` at ${until}` : ""}. Still open:`,
      [
        { label: "Cancel", onSelect: () => void RestartService.Cancel().catch((err) => console.warn("restart:", err)) },
        { label: `Wait ${minutes} more min`, onSelect: () => void RestartService.Extend(minutes).catch((err) => console.warn("restart:", err)) },
        { label: `${verb} now`, danger: true, onSelect: () => void RestartService.Finish().catch((err) => console.warn("restart:", err)) },
      ],
      {
        list: open.map((r) => {
          const said = r.verdict === "wait"
            ? `needs ${r.minutes || "a few"} more min${r.note ? ` · ${r.note}` : ""}`
            : r.asked ? "asked, no answer" : "could not be asked";
          return `${r.title || r.pane} — ${said}`;
        }),
      },
    );
  }

  /** Ask every running session whether wate may restart (the Sessions menu). */
  async prepareRestart(): Promise<void> {
    await RestartService.Announce("", this.config.claude.restart_deadline || 5, true).catch((err) => console.warn("restart:", err));
  }

  /** Ask the agents in this window whether it may close; the countdown then closes it. */
  async prepareClose(): Promise<void> {
    await RestartService.AnnounceClose(this.config.claude.restart_deadline || 5).catch((err) => console.warn("close:", err));
  }

  /** A pane's standing changed in the backend (a grant, or an agent opening a pane). */
  onAccessChanged(state: AccessState) {
    this.access.set(state.pane, state);
    this.refreshBars();
  }

  private statusHost(): StatusHost {
    return {
      access: (id) => this.access.get(id)?.access ?? { read: false, write: false, manage: false },
      setAccess: (id, a) => void AccessService.Grant(id, a).catch((err) => console.warn("grant:", err)),
      closePane: (id) => {
        const tab = this.tabOfPane(id);
        const pane = this.paneById(id);
        if (tab && pane) this.closePane(tab, pane);
      },
      paneEntries: (id) => {
        const from = this.tabOfPane(id);
        const entries: MenuEntry[] = [];
        if (from && from.panes.size > 1) entries.push({ label: "Move to new tab", onSelect: () => void this.movePaneToNewTab(id) });
        this.tabs.forEach((t, i) => {
          if (t !== from) entries.push({ label: `Move to tab ${i + 1}`, hint: t.title, onSelect: () => void this.movePane(id, t) });
        });
        return entries;
      },
    };
  }

  private onAgentsChanged() {
    this.tabBar.render(this.tabs, this.active);
    const root = this.rootPanel.pane;
    this.rootPanel.setStatus(root ? this.agents.forPane(root.id)?.status ?? "" : "");
    for (const t of this.tabs) {
      for (const p of t.panes.values()) {
        const s = this.agents.forPane(p.id);
        const status = s ? `${s.status}|${s.context_percent}|${s.title}` : "";
        if (this.paneStatus.get(p.id) === status) continue;
        this.paneStatus.set(p.id, status);
        p.element.classList.toggle("agent-waiting", s?.status === "waiting");
        p.element.classList.toggle("agent-done", s?.status === "done");
        if (p instanceof TerminalPane) {
          updateBadge(p.element, s, {
            session: () => this.agents.forPane(p.id),
            allSessions: () => {
              closeMenu();
              this.sidebar.toggle(true);
            },
          });
        }
      }
    }
    this.refreshBars();
    // Which panes hold which session belongs in the saved state, so a restore can offer them
    // again even if the save on quit does not get through.
    const sig = this.agents
      .list()
      .map((s) => `${s.pane_id}:${s.session_id}:${s.title}`)
      .sort()
      .join("|");
    if (sig !== this.claudeSig) {
      this.claudeSig = sig;
      this.scheduleSave();
    }
  }

  /** Signature of the live Claude sessions, to notice when the set changes. */
  private claudeSig = "";

  private lastFocusReport = "";

  private reportFocus() {
    const panel = this.rootPanel;
    const inPanel = panel.open && (!panel.docked || panel.element.contains(document.activeElement));
    const pane = (inPanel ? panel.pane?.id : this.active?.focusedId) ?? "";
    const key = `${pane}|${document.hasFocus()}`;
    // The backend answers a focus report with an agent:status event, which repaints the
    // chrome — so only report when it actually says something new.
    if (key === this.lastFocusReport) return;
    this.lastFocusReport = key;
    AgentService.SetFocus(pane, document.hasFocus()).catch(() => {});
  }

  async launchClaude(): Promise<void> {
    const tab = this.active ?? (await this.newTab());
    await this.addTerminal(tab, "row", { command: (await ConfigService.ClaudeArgs("")) ?? undefined });
  }

  // ---- moving a tab between windows -------------------------------------

  /** Serialise one tab, keeping its pane ids: the receiving window re-attaches by them. */
  private async snapshotTab(tab: Tab): Promise<SavedTab | null> {
    const whole = await this.snapshot(false, SESSION_SCROLLBACK);
    return whole.tabs.find((t) => t.panes.some((p) => tab.panes.has(p.id))) ?? null;
  }

  /**
   * Hand a tab to another window (or to a new one, when `to` is empty). The tab is only let
   * go once the other side confirms it has it — see window:release-tab.
   */
  async moveTabToWindow(tab: Tab, to: string, index = -1): Promise<void> {
    const saved = await this.snapshotTab(tab);
    if (!saved) return;
    const live: Record<string, string> = {};
    for (const p of tab.panes.values()) {
      if (p instanceof TerminalPane && p.session) live[p.id] = p.session;
    }
    try {
      await WindowService.TransferTab({ to, index, tab_id: tab.id, tab: saved as unknown as Record<string, unknown>, live });
    } catch (err) {
      console.warn("move tab:", err);
    }
  }

  /**
   * A tab let go outside this window: onto another window, or onto nothing — which is how a
   * tab becomes its own window.
   */
  async dropTabOutside(tab: Tab, x: number, y: number): Promise<void> {
    let target = "";
    try {
      target = (await WindowService.WindowAt(Math.round(x), Math.round(y))) ?? "";
    } catch (err) {
      console.warn("window at:", err);
    }
    // Over another window: it takes the tab. Anywhere else — the desktop, or still over this
    // window, which is where the gesture ends when you simply pull a tab off the bar — the
    // tab gets a window of its own.
    await this.moveTabToWindow(tab, target === this.windowId ? "" : target);
  }

  /** The other window has the tab now: drop ours without killing the shells. */
  releaseTab(tabId: string) {
    const i = this.tabs.findIndex((t) => t.id === tabId);
    if (i < 0) return;
    const tab = this.tabs[i];
    this.tabs.splice(i, 1);
    tab.detach();
    if (this.active === tab) {
      this.active = null;
      const next = this.tabs[Math.min(i, this.tabs.length - 1)];
      if (next) this.activate(next);
      else void Window.Close();
    }
    this.refreshChrome();
    this.scheduleSave();
  }

  /** Take in a tab handed over by another window, re-attaching to its running shells. */
  async adoptTab(t: { tab: SavedTab; live: Record<string, string>; index: number; tab_id: string }): Promise<void> {
    const st = t.tab;
    const tab = new Tab();
    tab.customTitle = st.title ?? "";
    tab.color = st.color ?? "";
    tab.onChange = () => {
      this.refreshChrome(tab);
      this.scheduleSave();
    };
    tab.onLayout = (focused) => this.sidebar.cutEdge(focused);
    this.wirePaneDrag(tab);
    const panes = new Map<string, Pane>();
    for (const sp of st.panes) {
      if (sp.kind === "editor") {
        const ed = this.makeEditor(tab, sp.path);
        panes.set(sp.id, ed);
        continue;
      }
      // Same pane id, adopt: the shell is still running and keeps its own WATE_PANE_ID.
      // The replay carries the visible history across; the live shell then continues into it.
      // A line or two can fall in the seam — what the old pane received between the snapshot
      // and the handover — which is a far better trade than arriving with a blank screen.
      const adopt = !!t.live[sp.id];
      const pane = this.makeTerminal(tab, { id: sp.id, adopt, cwd: sp.cwd, replay: sp.replay, visible: true });
      // A tab handed over from another window brings its resume offers with it: an adopted
      // pane still has its live session, but one that had only the offer would lose it here.
      this.offers.remember(sp.id, sp.claude);
      panes.set(sp.id, pane);
    }
    const at = t.index < 0 || t.index > this.tabs.length ? this.tabs.length : t.index;
    this.tabs.splice(at, 0, tab);
    this.content.appendChild(tab.element);
    tab.restore(st.tree, [...panes.values()], st.focused);
    await Promise.allSettled([...panes.values()].map((p) => ("start" in p ? (p as { start(): Promise<void> }).start() : Promise.resolve())));
    for (const [id] of panes) PtyService.Retab(id, tab.id).catch(() => {});
    this.activate(tab);
    this.refreshChrome();
    this.scheduleSave();
    WindowService.TabAdopted(t.tab_id).catch((err) => console.warn("confirm adopt:", err));
  }

  /** Reopen an ended session where it left off: `claude --resume <id>` in its old directory. */
  async resumeClaude(sessionId: string, cwd: string): Promise<void> {
    const tab = this.active ?? (await this.newTab());
    await this.addTerminal(tab, "row", { cwd: cwd || undefined, command: (await ConfigService.ClaudeArgs(sessionId)) ?? undefined });
  }

  private jumpToSession(s: Session) {
    if (s.pane_id === this.rootPanel.pane?.id) {
      this.rootPanel.show();
      return;
    }
    const tab = this.tabs.find((t) => t.id === s.tab_id) ?? this.tabs.find((t) => t.panes.has(s.pane_id));
    if (!tab) {
      // The sidebar lists every window's sessions, so this one may well live elsewhere.
      if (s.window_id && s.window_id !== this.windowId) {
        void WindowService.FocusPane(s.window_id, s.tab_id, s.pane_id).catch((err) => console.warn("focus pane:", err));
      }
      return;
    }
    this.activate(tab);
    if (tab.panes.has(s.pane_id)) {
      tab.setFocus(s.pane_id);
      tab.focusPane();
    }
  }

  async applyConfig(config: Config) {
    this.config = config;
    this.keymap = new Keymap(config.keys, config.general.passthrough ?? []);
    await this.loadTheme();
    this.rootPanel.setLayout(rootLayout(config.root.layout), config.root.docked);
    this.rootPanel.setSizes(config.root);
    this.placeRootPanel();
    this.rootPanel.pane?.applyConfig(config.terminal, this.fontDelta, this.termTheme());
    // Switched on in the settings: no restart needed.
    if (config.root.enabled) void this.ensureRoot();
    for (const p of this.allPanes()) {
      if (p instanceof TerminalPane) p.applyConfig(config.terminal, this.fontDelta, this.termTheme());
      else if (p instanceof SettingsPane) p.applyConfig(config);
    }
  }

  /** Open (or focus) the settings pane in the active tab. */
  openSettings(section?: string) {
    // One settings pane per window: jump to it if it is already open somewhere.
    for (const t of this.tabs) {
      for (const p of t.panes.values()) {
        if (p instanceof SettingsPane) {
          this.activate(t);
          t.setFocus(p.id);
          p.focus();
          if (section) p.show(section);
          return;
        }
      }
    }
    // Split the active tab when it holds a single pane; a busy tab gets a dedicated one instead.
    const tab = this.active && this.active.panes.size <= 1 ? this.active : this.createTab();
    const pane: SettingsPane = new SettingsPane({
      paneId: nextId("pane"),
      config: this.config,
      configPath: this.configPath,
      keyLabels: {},
      onOpenConfigFile: () => void this.openEditor(tab, this.configPath),
      onClose: () => this.removePane(tab, pane),
      onImportTabs: (tabs) => this.importTabs(tabs),
    });
    tab.add(pane, "row");
    pane.focus();
    if (section) pane.show(section);
  }

  /** Fetch the resolved theme and push it into CSS + panes. */
  async loadTheme() {
    try {
      this.theme = await ThemeService.Get();
    } catch (err) {
      console.warn("theme:", err);
      if (!this.theme) return;
    }
    applyTheme(this.theme!, this.config.background);
    this.applyEditorVars();
  }

  private termTheme(): Record<string, string> | undefined {
    return this.theme ? xtermTheme(this.theme, this.config.background) : undefined;
  }

  // ---- tabs -------------------------------------------------------------

  async newTab(opts: { cwd?: string; command?: string[] } = {}): Promise<Tab> {
    const tab = this.createTab();
    await this.addTerminal(tab, "row", opts);
    return tab;
  }

  /** Create, register and activate an empty tab. */
  private createTab(): Tab {
    const tab = new Tab();
    this.wireTab(tab);
    this.tabs.push(tab);
    this.activate(tab);
    return tab;
  }

  /** Create and register a tab without showing it: the caller fills it with restore(). */
  private hiddenTab(): Tab {
    const tab = new Tab();
    this.wireTab(tab);
    this.tabs.push(tab);
    if (!tab.element.parentElement) this.content.appendChild(tab.element);
    return tab;
  }

  /** What every tab needs from the window, however it came about. */
  private wireTab(tab: Tab) {
    tab.onChange = () => {
      this.refreshChrome(tab);
      if (tab === this.active) this.reportFocus();
      this.scheduleSave();
    };
    tab.onLayout = (r) => this.sidebar.cutEdge(tab === this.active ? r : null);
    this.wirePaneDrag(tab);
  }

  // ---- the root agent ---------------------------------------------------

  /** Start the root agent, when this window hosts it and has none yet. It runs in its panel,
   *  hidden; a fresh session shows the panel once, because Claude Code may first ask whether
   *  to trust the directory, and its first overview is worth seeing. */
  async ensureRoot(): Promise<void> {
    if (!this.hostsRoot || !this.config.root.enabled || this.rootPanel.pane || this.rootStarting) return;
    this.rootStarting = true;
    try {
      const command = await ConfigService.RootArgs();
      if (!command?.length || this.rootPanel.pane) return;
      const pane = this.makeRootPane(command);
      this.rootPanel.mount(pane);
      this.reportTabs();
      this.scheduleSave();
      await pane.start();
      if (command.includes("--session-id")) this.rootPanel.show();
    } catch (err) {
      console.warn("root agent:", err);
    } finally {
      this.rootStarting = false;
    }
  }

  private rootStarting = false;

  /** The pane the root agent runs in. It belongs to no tab: ROOT_TAB stands in for one where
   *  the backend wants to know where a pane lives. */
  private makeRootPane(command: string[]): TerminalPane {
    const pane: TerminalPane = new TerminalPane({
      paneId: nextId("pane"),
      tabId: ROOT_TAB,
      root: true,
      cwd: this.config.root.cwd,
      command,
      visible: false,
      terminal: this.config.terminal,
      theme: this.termTheme(),
      fontDelta: this.fontDelta,
      keyFilter: (e) => this.actionFor(e) === null,
      onExit: () => this.rootEnded(pane),
      onTitle: () => {},
      onOpenFile: (t) => {
        if (this.active) this.openTarget(this.active, t);
      },
    });
    pane.bar.setHost(this.rootStatusHost());
    pane.setStatusVisible(true);
    return pane;
  }

  /** The root agent's session ended (it was closed, or it quit). */
  private rootEnded(pane: TerminalPane) {
    if (this.rootPanel.pane !== pane) return;
    AgentService.Forget(pane.id).catch(() => {});
    AccessService.Forget(pane.id).catch(() => {});
    this.rootPanel.unmount();
    pane.dispose();
    this.reportTabs();
    this.scheduleSave();
    this.active?.focusPane();
  }

  /** The root agent's pane menu: how the panel opens, and hiding it. */
  private rootStatusHost(): StatusHost {
    const host = this.statusHost();
    return {
      ...host,
      closePane: () => {
        const pane = this.rootPanel.pane;
        if (pane) this.rootEnded(pane);
      },
      paneEntries: () => {
        const current = rootLayout(this.config.root.layout);
        return [
          { header: "Panel" },
          ...ROOT_LAYOUTS.map(([layout, label]): MenuEntry => ({
            label,
            checked: layout === current,
            onSelect: () => void ConfigService.Set({ "root.layout": layout }).catch((err) => console.warn("root layout:", err)),
          })),
          ...(current === "overlay" && this.rootPanel.offCentre
            ? [{ label: "Back to the middle", onSelect: () => void ConfigService.Set({ "root.overlay_x": 50, "root.overlay_y": 50 }).catch((err) => console.warn("root panel place:", err)) }]
            : []),
          {
            label: "Docked",
            hint: dockable(current) ? "beside the terminals" : "not while floating",
            checked: this.config.root.docked && dockable(current),
            disabled: !dockable(current),
            onSelect: () => void ConfigService.Set({ "root.docked": !this.config.root.docked }).catch((err) => console.warn("root docked:", err)),
          },
          { label: "Hide panel", hint: this.keymap.label("open_root"), onSelect: () => this.rootPanel.hide() },
        ];
      },
    };
  }

  /**
   * Put the root panel where its layout wants it. Floating, it lies over everything; docked, it
   * is a flex item that takes its room from the terminals: in .main between them and the sidebar
   * (where the floating drawer appears too, so the sidebar stays at the window's edge either
   * way) or between the tab bar and .main.
   */
  private placeRootPanel() {
    const el = this.rootPanel.element;
    const app = this.main.parentElement;
    if (!app) return;
    const had = el.contains(document.activeElement);
    switch (this.rootPanel.dockedAt) {
      case "side":
        if (el.parentElement !== this.main || el.nextElementSibling !== this.sidebar.element) this.main.insertBefore(el, this.sidebar.element);
        break;
      case "top":
        if (el.nextElementSibling !== this.main) app.insertBefore(el, this.main);
        break;
      default:
        if (el.nextElementSibling !== this.rootPanel.fab) app.insertBefore(el, this.rootPanel.fab);
    }
    // Moving an element takes the focus out of it.
    if (had && !el.contains(document.activeElement)) this.rootPanel.pane?.focus();
    this.placeRootFab();
  }

  /** Keep the Root button clear of the sidebar and of the root panel itself (see fabRight). */
  private placeRootFab() {
    // A floating drawer or drop-down stops at the sidebar rather than covering it.
    const sidebar = this.sidebar?.element;
    const beside = sidebar && !sidebar.hidden ? `${Math.round(sidebar.getBoundingClientRect().width)}px` : "0px";
    if (this.rootPanel && this.rootPanel.element.style.getPropertyValue("--root-right") !== beside) {
      this.rootPanel.element.style.setProperty("--root-right", beside);
      if (this.rootPanel.open) this.rootPanel.pane?.relayout();
    }
    const obstacles: Obstacle[] = [];
    for (const el of [this.sidebar?.element, this.rootPanel?.element]) {
      if (!el || el.hidden) continue;
      const r = el.getBoundingClientRect();
      if (r.width > 0) obstacles.push({ left: r.left, right: r.right, bottom: r.bottom });
    }
    const right = `${fabRight(obstacles, window.innerWidth, window.innerHeight)}px`;
    if (this.rootPanel && this.rootPanel.fab.style.right !== right) this.rootPanel.fab.style.right = right;
  }

  /** Show or hide the root agent's panel, wherever the agent lives, starting it if need be. */
  async openRoot(): Promise<void> {
    if (!this.config.root.enabled) {
      this.openSettings("root");
      return;
    }
    if (this.rootPanel.pane) {
      this.rootPanel.toggle();
      return;
    }
    const running = await PtyService.RootPane().catch(() => "");
    if (running) {
      // It lives in another window: that one shows its panel (see activateTab).
      const s = this.agents.forPane(running);
      if (s?.window_id) void WindowService.FocusPane(s.window_id, ROOT_TAB, running).catch((err) => console.warn("focus root:", err));
      return;
    }
    // Asked for here, so here is where it lives from now on.
    this.hostsRoot = true;
    await this.ensureRoot();
    this.rootPanel.show();
  }

  /**
   * A session the root agent opened: Claude Code as a split in the tab it named, or in a new tab
   * (titled as named, when it named one nobody has). In the background unless it asked to go
   * there — the user may be typing somewhere else, and a pane that took the focus would take
   * the keys. Answered before the shell is up: the backend stops waiting after a few seconds,
   * and spawns queue up behind each other.
   */
  private openSessionFor(data: string): string {
    const args = JSON.parse(data || "{}") as { cwd?: string; command?: string[]; tab?: string; focus?: boolean };
    if (!args.command?.length) throw new Error("nothing to run");
    const spec = (args.tab ?? "").trim();
    const at = findTab(this.tabs.map((t) => ({ id: t.id, title: t.title })), spec);
    const existing = at >= 0 ? this.tabs[at] : undefined;
    const tab = existing ?? this.hiddenTab();
    if (!existing && spec) tab.customTitle = spec;
    const pane = this.makeTerminal(tab, { cwd: args.cwd, command: args.command, visible: tab === this.active });
    if (existing) {
      // Into the tab beside what is there; the focus inside it stays put unless asked.
      const before = tab.focusedId;
      tab.add(pane, "row", before ?? undefined);
      if (!args.focus && before) tab.setFocus(before);
    } else {
      tab.restore(leaf(pane.id), [pane], pane.id);
    }
    this.refreshChrome();
    this.scheduleSave();
    const started = pane.start().catch((err) => console.warn("open session:", err));
    if (args.focus) {
      // Docked, the panel covers nothing and may stay.
      if (!this.rootPanel.docked) this.rootPanel.hide();
      this.activate(tab);
      tab.setFocus(pane.id);
      void started.then(() => pane.focus());
    }
    return JSON.stringify({ tab: tab.id, tab_title: tab.title, pane: pane.id, new_tab: !existing });
  }

  /** Every tab of this window, for the root agent to see what belongs where. */
  private listTabsFor(): string {
    return JSON.stringify(
      this.tabs.map((t, i) => ({
        id: t.id,
        title: t.title,
        color: t.color,
        index: i + 1,
        active: t === this.active,
        panes: [...t.panes.values()].map((p) => ({
          id: p.id,
          kind: p.kind,
          cwd: p instanceof TerminalPane ? p.lastKnownCwd() : "",
          command: p instanceof TerminalPane ? p.running : "",
          session: this.agents.forPane(p.id)?.title ?? "",
        })),
      })),
    );
  }

  /**
   * Bring back the Claude sessions this window's restored panes offer, for the root agent: the
   * one with this session id, or all of them. The same as pressing each pane's Resume.
   */
  private resumeForRoot(data: string): string {
    const args = JSON.parse(data || "{}") as { session?: string; skip?: string[] };
    const want = String(args.session ?? "").trim();
    // Sessions another window has just started, and those running anywhere now.
    const taken = new Map<string, string>((args.skip ?? []).map((id) => [id, "started in another window"]));
    for (const s of this.agents.list()) if (s.session_id) taken.set(s.session_id, `running in pane ${s.pane_id}`);
    const done: { tab: string; pane: string; session_id: string; title: string; cwd: string; skipped?: string }[] = [];
    const entry = (t: Tab, p: Pane, c: SavedClaude, skipped?: string) => ({ tab: t.title, pane: p.id, session_id: c.sessionId ?? "", title: c.title, cwd: c.cwd ?? "", ...(skipped && { skipped }) });
    for (const t of this.tabs) {
      for (const p of t.panes.values()) {
        if (!(p instanceof TerminalPane) || !p.hasNotice()) continue;
        const c = this.offers.offerFor(p.id);
        if (!c || (want && c.sessionId !== want)) continue;
        if (!c.sessionId) {
          // Not brought back with the others, the same as the "Reopen" question leaves it.
          done.push(entry(t, p, c, "no session id was saved for this pane; its Resume block stays, and pressing it continues the newest conversation in its directory that is not open in another pane"));
          continue;
        }
        const why = taken.get(c.sessionId);
        if (why) {
          // Out of date here: the session is back somewhere else.
          p.dismissNotice();
          this.offers.forget(p.id);
          done.push(entry(t, p, c, `session ${c.sessionId} is ${why}; this pane no longer offers it`));
          continue;
        }
        taken.set(c.sessionId, `started in pane ${p.id}`);
        p.dismissNotice();
        void this.reopenIn(p, c);
        done.push(entry(t, p, c));
      }
    }
    // Asked for by id and running already: say where, rather than that nothing offers it.
    const why = want && !done.some((d) => d.session_id === want) ? taken.get(want) : undefined;
    if (why) done.push({ tab: "", pane: "", session_id: want, title: "", cwd: "", skipped: `session ${want} is ${why}` });
    // Asked for by id and offered nowhere: a pane where it ended, back at its shell, will do.
    if (want && !taken.has(want)) {
      for (const t of this.tabs) {
        for (const p of t.panes.values()) {
          const c = this.ended.get(p.id);
          if (!(p instanceof TerminalPane) || c?.sessionId !== want || this.agents.forPane(p.id) || !atShell(p)) continue;
          taken.set(want, `started in pane ${p.id}`);
          void this.reopenIn(p, c);
          done.push(entry(t, p, c));
          break;
        }
        if (taken.has(want)) break;
      }
    }
    // The "Reopen N agents?" question is answered once nothing is left to reopen.
    if (done.length && this.reopenCard?.isConnected && !this.anyReopenOffer()) closeConfirm();
    return JSON.stringify(done);
  }

  /**
   * Start a session once more in a pane where it came back without registering with Claude
   * Code (the backend has ended it, see resumeUnregistered).
   */
  private resumeIn(paneId: string, data: string): string {
    const pane = this.paneById(paneId);
    if (!(pane instanceof TerminalPane)) throw new Error(`no such pane ${paneId}`);
    const r = JSON.parse(data || "{}") as { session_id?: string; title?: string; cwd?: string };
    if (!r.session_id) throw new Error("no session to resume");
    void this.reopenIn(pane, { title: r.title || "Claude Code", sessionId: r.session_id, cwd: r.cwd || undefined }, true);
    return "";
  }

  /**
   * Offer a session for resuming again in a pane where resuming it did not take: Claude never
   * came up, or ended at once. The backend watched; this puts the Resume block back.
   */
  private reofferIn(paneId: string, data: string): string {
    const pane = this.paneById(paneId);
    if (!(pane instanceof TerminalPane)) throw new Error(`no such pane ${paneId}`);
    if (pane.hasNotice()) return "";
    const r = JSON.parse(data || "{}") as { session_id?: string; title?: string; cwd?: string };
    // The offer may have been retired by a Claude that ran for a moment; the backend's word
    // is enough to make a new one.
    const c = this.offers.offerFor(paneId) ?? (r.session_id ? { title: r.title || "Claude Code", sessionId: r.session_id, cwd: r.cwd || undefined } : undefined);
    if (!c) throw new Error(`pane ${paneId} has no session to offer`);
    this.offers.remember(paneId, c);
    pane.setNotice(this.claudeNotice(pane, c));
    this.scheduleSave();
    return "";
  }

  /** Whether any restored pane in this window still offers a session the "Reopen" question covers. */
  private anyReopenOffer(): boolean {
    for (const t of this.tabs) {
      for (const p of t.panes.values()) if (p instanceof TerminalPane && p.hasNotice() && this.offers.offerFor(p.id)?.sessionId) return true;
    }
    return false;
  }

  /** Colour the tab the root agent named (by id or title); an empty colour takes it away. */
  private colorForRoot(data: string): string {
    const args = JSON.parse(data || "{}") as { tab?: string; color?: string };
    // The colour first: every window gives the same answer to a wrong one, so it is the one
    // that comes back, not "no such tab" from whichever window was asked last.
    const color = String(args.color ?? "").trim().toLowerCase();
    if (color && !tabColorValue(color)) {
      throw new Error(`unknown colour ${JSON.stringify(color)}: use ${TAB_COLORS.map(([n]) => n).join(", ")}, or #rrggbb`);
    }
    const at = findTab(this.tabs.map((t) => ({ id: t.id, title: t.title })), String(args.tab ?? ""));
    const tab = this.tabs[at];
    if (!tab) throw new Error(`no tab ${JSON.stringify(args.tab ?? "")} in this window`);
    tab.color = color;
    tab.onChange?.();
    this.refreshChrome();
    return JSON.stringify({ tab: tab.id, title: tab.title, color });
  }

  /** Move a pane into the tab the root agent named; a title nobody has yet makes a new tab. */
  private async moveForRoot(paneId: string, data: string): Promise<string> {
    const spec = String((JSON.parse(data || "{}") as { tab?: string }).tab ?? "").trim();
    const from = this.tabOfPane(paneId);
    if (!from) throw new Error(`no such pane ${paneId}`);
    const at = findTab(this.tabs.map((t) => ({ id: t.id, title: t.title })), spec);
    let to = at >= 0 ? this.tabs[at] : undefined;
    if (to === from) return JSON.stringify({ tab: from.id, tab_title: from.title, moved: false });
    if (!to) {
      if (!(await this.movePaneToNewTab(paneId))) throw new Error("a pane on its own is already a tab");
      to = this.tabOfPane(paneId);
      if (to && spec) {
        to.customTitle = spec;
        to.onChange?.();
      }
    } else if (!(await this.movePane(paneId, to))) {
      throw new Error("that pane is already there");
    }
    return JSON.stringify({ tab: to?.id ?? "", tab_title: to?.title ?? "", moved: true });
  }

  /**
   * Let a pane dragged out of this tab land in another one: on its button, or in it once it is
   * in front. Every tab needs this, whichever way it came about — a new tab used to miss it, and
   * its panes could only be moved about inside it.
   */
  private wirePaneDrag(tab: Tab) {
    tab.onPaneDragMove = (paneId, x, y) => this.paneDragMove(tab, paneId, x, y);
    tab.onPaneDragDrop = (paneId, x, y) => void this.paneDragDrop(tab, paneId, x, y);
  }

  activate(tab: Tab) {
    if (this.active === tab) return;
    this.scheduleSave();
    this.active?.element.classList.remove("active");
    for (const p of this.active?.panes.values() ?? []) p.setVisible?.(false);
    this.active = tab;
    tab.element.classList.add("active");
    if (!tab.element.parentElement) this.content.appendChild(tab.element);
    for (const p of tab.panes.values()) p.setVisible?.(true);
    tab.render();
    this.refreshChrome(tab);
    tab.focusPane();
  }

  closeTab(tab: Tab) {
    const i = this.tabs.indexOf(tab);
    if (i < 0) return;
    this.tabs.splice(i, 1);
    tab.dispose();
    this.scheduleSave();
    if (this.active === tab) {
      this.active = null;
      const next = this.tabs[Math.min(i, this.tabs.length - 1)];
      if (next) this.activate(next);
      else void Window.Close();
    }
    this.refreshChrome();
  }

  /**
   * Answer a question the backend asked about one pane.
   *
   * Everything else the backend sends is a command and needs no reply; these are the few
   * things only the frontend knows, because the terminal's screen lives in xterm.js. The id
   * goes back with the answer so the waiting caller can be matched up again.
   */
  async handlePaneRequest(req: { id: string; kind: string; pane: string; data: string }): Promise<void> {
    let data = "";
    let err = "";
    try {
      data = await this.answerPaneRequest(req);
    } catch (e) {
      err = e instanceof Error ? e.message : String(e);
    }
    try {
      await PaneBridge.Reply(req.id, data, err);
    } catch (e) {
      // Nothing left to do: whoever asked is waiting on a timeout that will fire shortly.
      console.warn("pane reply:", e);
    }
  }

  private async answerPaneRequest(req: { kind: string; pane: string; data: string }): Promise<string> {
    // Asked on the root agent's behalf, about no pane in particular.
    if (req.kind === "open-session") return this.openSessionFor(req.data);
    if (req.kind === "tabs") return this.listTabsFor();
    if (req.kind === "move-to") return this.moveForRoot(req.pane, req.data);
    if (req.kind === "tab-color") return this.colorForRoot(req.data);
    if (req.kind === "resume") return this.resumeForRoot(req.data);
    if (req.kind === "reoffer") return this.reofferIn(req.pane, req.data);
    if (req.kind === "resume-in") return this.resumeIn(req.pane, req.data);
    // The root agent's pane lies over the tabs, in none of them; a restart round still has to
    // be able to see whether its input box is free.
    const root = this.rootPanel.pane;
    if (req.kind === "claude-input" && root && root.id === req.pane) return root.claudeInput();
    const pane = this.paneById(req.pane);
    const tab = this.tabOfPane(req.pane);
    if (!pane || !tab) throw new Error(`no such pane ${req.pane}`);
    const args = JSON.parse(req.data || "{}") as { lines?: number; dir?: Dir; ratio?: number };
    switch (req.kind) {
      case "read": {
        if (!(pane instanceof TerminalPane)) throw new Error(`pane ${req.pane} is not a terminal`);
        return pane.snapshot(args.lines || undefined);
      }
      case "claude-input": {
        if (!(pane instanceof TerminalPane)) throw new Error(`pane ${req.pane} is not a terminal`);
        return pane.claudeInput();
      }
      case "split": {
        const dir: Dir = args.dir === "col" ? "col" : "row";
        const made = await this.addTerminal(tab, dir, { agent: true }, { target: req.pane, ratio: args.ratio || undefined });
        return made.id;
      }
      case "ratio": {
        const dir: Dir = args.dir === "col" ? "col" : "row";
        if (!args.ratio) throw new Error("ratio must say how much");
        if (!tab.setSplitRatio(req.pane, dir, args.ratio)) throw new Error(`pane ${req.pane} has no ${dir} divider next to it`);
        return "";
      }
      case "move": {
        const to = String((args as { to?: string }).to ?? "new");
        if (to === "new" || to === "") {
          if (!(await this.movePaneToNewTab(req.pane))) throw new Error("a pane on its own is already a tab");
          return "";
        }
        const n = Number(to);
        const dest = this.tabs[n - 1];
        if (!dest) throw new Error(`there is no tab ${to}`);
        if (!(await this.movePane(req.pane, dest))) throw new Error("that pane is already there");
        return "";
      }
      case "close":
        this.closePane(tab, pane);
        return "";
      case "close-empty": {
        // The root agent, outside its own tab: only a pane nothing is left in. The backend
        // has looked already; this is the last look before it goes.
        if (!(pane instanceof TerminalPane)) throw new Error(`pane ${req.pane} is not a terminal`);
        if (!atShell(pane)) throw new Error(`pane ${req.pane} runs ${pane.running}`);
        if (this.agents.forPane(pane.id)) throw new Error(`Claude Code runs in pane ${req.pane}`);
        const offer = pane.hasNotice() ? this.offers.offerFor(pane.id) : undefined;
        if (offer) throw new Error(`pane ${req.pane} still offers "${offer.title}" for resuming; wate_session_resume brings it back`);
        this.closePane(tab, pane);
        return "";
      }
      case "focus":
        this.activate(tab);
        tab.setFocus(req.pane);
        return "";
      case "list": {
        const rows = await Promise.all(
          [...tab.panes.values()].map(async (p) => ({
            id: p.id,
            kind: p.kind,
            focused: p.id === tab.focusedId,
            cwd: await p.cwd().catch(() => ""),
            command: p instanceof TerminalPane ? p.running : "",
          })),
        );
        return JSON.stringify(rows);
      }
      default:
        throw new Error(`unknown pane request ${req.kind}`);
    }
  }

  /**
   * Move a pane into another tab of this window, shell and scrollback intact.
   *
   * Nothing is rebuilt: a pane is a JavaScript object with a WebSocket and an xterm instance,
   * and only its parent element changes. The backend is told which tab it is in now, because
   * that is what decides who may reach it — the WATE_TAB_ID frozen into its shell does not
   * move with it and must not be believed (see PtyService.Retab).
   */
  async movePane(paneId: string, to: Tab, at?: SplitAt): Promise<boolean> {
    const from = this.tabOfPane(paneId);
    if (!from || from === to) return false;
    const pane = from.detachPane(paneId);
    if (!pane) return false;
    if (from.panes.size === 0) this.closeTab(from);
    to.add(pane, at?.dir ?? "row", at?.target ?? to.focusedId, at?.before ?? false);
    if (at?.ratio !== undefined) to.setSplitRatio(pane.id, at.dir ?? "row", at.ratio);
    await PtyService.Retab(pane.id, to.id).catch((err) => console.warn("retab:", err));
    this.activate(to);
    to.setFocus(pane.id);
    pane.relayout();
    this.refreshChrome();
    this.scheduleSave();
    return true;
  }

  /** Move a pane out into a tab of its own. */
  async movePaneToNewTab(paneId: string): Promise<boolean> {
    const from = this.tabOfPane(paneId);
    if (!from || from.panes.size < 2) return false;
    return this.movePane(paneId, this.createTab());
  }

  /**
   * A pane is being dragged: does the app want this point rather than the tab it came from?
   *
   * Yes when the pointer is over a tab button (which is a destination), and yes once another
   * tab is in front, because then the panes under the pointer are not the source tab's any
   * more. Resting on a tab button brings that tab forward, so a pane can be aimed at a
   * particular spot in it rather than only dumped in.
   */
  private paneDragMove(from: Tab, paneId: string, x: number, y: number): boolean {
    const overId = this.tabBar.tabIdAt(x, y);
    if (overId) {
      this.tabBar.showPaneTarget(overId === from.id && this.active === from ? null : overId);
      this.drops?.hide();
      const over = this.tabs.find((t) => t.id === overId);
      if (over && over !== this.active) {
        const now = performance.now();
        if (this.springTab?.id !== overId) this.springTab = { id: overId, at: now };
        else if (now - this.springTab.at >= SPRING_MS) {
          this.springTab = null;
          this.activate(over);
        }
      } else {
        this.springTab = null;
      }
      return true;
    }
    this.springTab = null;
    this.tabBar.showPaneTarget(null);
    if (this.active === from) {
      this.drops?.hide();
      return false;
    }
    // Over another tab's panes: show where it would land there, since the source tab's own
    // preview cannot speak for a layout it is not part of.
    const dest = this.active;
    const box = dest ? boxAt(dest.rects(), x, y) : undefined;
    if (box && box.id !== paneId) this.drops?.show(zoneRect(box, dropZone(box, x, y)), dropZone(box, x, y));
    else this.drops?.hide();
    return true;
  }

  /** The pane was let go somewhere the source tab does not own. */
  private async paneDragDrop(from: Tab, paneId: string, x: number, y: number): Promise<void> {
    this.springTab = null;
    this.tabBar.showPaneTarget(null);
    this.drops?.hide();
    const overId = this.tabBar.tabIdAt(x, y);
    const onButton = overId ? this.tabs.find((t) => t.id === overId) : undefined;
    const dest = onButton && onButton !== from ? onButton : this.active !== from ? this.active : null;
    if (!dest) return;
    let at: SplitAt | undefined;
    const box = boxAt(dest.rects(), x, y);
    if (box && box.id !== paneId) {
      const zone = dropZone(box, x, y);
      const split = zoneSplit(zone);
      if (split) at = { target: box.id, dir: split.dir, before: split.before };
    }
    await this.movePane(paneId, dest, at);
  }

  /** The tab of this window that holds this pane, if any. */
  private tabOfPane(id: string): Tab | undefined {
    return this.tabs.find((t) => t.panes.has(id));
  }

  /** The pane with this id, in whichever tab of this window holds it. */
  private paneById(id: string): Pane | undefined {
    for (const t of this.tabs) {
      const p = t.panes.get(id);
      if (p) return p;
    }
    return undefined;
  }

  /** Put `tab` at index `to`. The saved session stores tabs in bar order, so the reorder has
   *  to land before the next snapshot — hence refresh first, save second. */
  moveTab(tab: Tab, to: number) {
    const from = this.tabs.indexOf(tab);
    const next = moveItem(this.tabs, from, to);
    if (next === this.tabs) {
      this.refreshChrome();
      return;
    }
    this.tabs.splice(0, this.tabs.length, ...next);
    this.refreshChrome();
    this.scheduleSave();
  }

  /** The focused pane's directory, so a new window opens where this one is looking. */
  private async activeCwd(): Promise<string> {
    return (await this.active?.focused?.cwd().catch(() => "")) ?? "";
  }

  /** Shift the active tab one place along the bar (move_tab_left / move_tab_right). */
  private nudgeTab(delta: number) {
    const tab = this.active;
    if (!tab) return;
    this.moveTab(tab, this.tabs.indexOf(tab) + delta);
  }

  private lastWindowTitle = "";
  private lastTabReport = "";

  /**
   * Tell the backend which tabs and panes this window holds. It is the only place that knows,
   * and the backend needs it to route a ctl request or a hook to the right window.
   */
  private reportTabs() {
    const tabs = this.tabs.map((t) => t.id);
    const panes = this.tabs.flatMap((t) => [...t.panes.keys()]);
    // The root agent's pane is in no tab, but the backend has to find its window all the same.
    if (this.rootPanel.pane) {
      tabs.push(ROOT_TAB);
      panes.push(this.rootPanel.pane.id);
    }
    const sig = tabs.join(",") + "|" + panes.join(",");
    if (sig === this.lastTabReport) return;
    this.lastTabReport = sig;
    void WindowService.SetTabs({ tabs, panes }).catch((err) => console.warn("report tabs:", err));
  }

  /** Bring a tab (and optionally one of its panes) to the front — see window:activate-tab. */
  activateTab(tabId: string, paneId?: string) {
    if (paneId && paneId === this.rootPanel.pane?.id) {
      this.rootPanel.show();
      return;
    }
    // The pane first: it may have moved tab since whoever asked last looked (a notification
    // clicked minutes after it went out).
    const tab = (paneId ? this.tabOfPane(paneId) : undefined) ?? this.tabs.find((t) => t.id === tabId);
    if (!tab) return;
    if (!this.rootPanel.docked) this.rootPanel.hide();
    this.activate(tab);
    if (paneId && tab.panes.has(paneId)) {
      tab.setFocus(paneId);
      tab.focusPane();
    }
  }

  private refreshChrome(tab?: Tab) {
    this.tabBar.render(this.tabs, this.active);
    this.reportTabs();
    // Panes come and go here, and a pane with no agent never reaches the agent tick.
    this.refreshBars();
    if (!this.active || (tab && tab !== this.active)) return;
    const title = `${this.active.title} — wate`;
    if (title === this.lastWindowTitle) return;
    this.lastWindowTitle = title;
    void Window.SetTitle(title).catch(() => {});
  }

  // ---- panes ------------------------------------------------------------

  private makeTerminal(tab: Tab, opts: { cwd?: string; command?: string[]; replay?: string; visible?: boolean; id?: string; adopt?: boolean; agent?: boolean }): TerminalPane {
    const owner = () => this.tabOfPane(pane.id) ?? tab;
    if (opts.id) noteId(opts.id);
    const pane: TerminalPane = new TerminalPane({
      // An adopted pane keeps its id: that is how the backend finds the shell it already has,
      // and it is what the shell's own WATE_PANE_ID says.
      paneId: opts.id ?? nextId("pane"),
      adopt: opts.adopt,
      agent: opts.agent,
      tabId: tab.id,
      cwd: opts.cwd ?? "",
      command: opts.command,
      replay: opts.replay,
      visible: opts.visible,
      terminal: this.config.terminal,
      theme: this.termTheme(),
      fontDelta: this.fontDelta,
      keyFilter: (e) => this.actionFor(e) === null,
      // Looked up when they fire, not captured: a pane can be moved to another tab, and a
      // callback still pointing at the tab it was born in would act on a tab that no longer
      // holds it, and an exit would leave the pane on screen.
      onExit: () => this.removePane(owner(), pane),
      onTitle: () => owner().onChange?.(),
      onOpenFile: (t) => this.openTarget(owner(), t),
    });
    pane.bar.setHost(this.statusHost());
    return pane;
  }

  private async addTerminal(tab: Tab, dir: Dir, opts: { cwd?: string; command?: string[]; agent?: boolean } = {}, at?: SplitAt): Promise<TerminalPane> {
    // A new split starts where the pane it was asked for is looking — which is the focused one
    // from the keyboard, but the *asking* one when a request named it.
    const beside = (at?.target && tab.panes.get(at.target)) || tab.focused;
    const cwd = opts.cwd ?? (await beside?.cwd().catch(() => "")) ?? "";
    const pane = this.makeTerminal(tab, { ...opts, cwd });
    tab.add(pane, dir, at?.target ?? tab.focusedId, at?.before ?? false);
    // splitLeaf always halves; a requested size is applied to the pane that was just added.
    if (at?.ratio !== undefined) tab.setSplitRatio(pane.id, dir, at.ratio);
    this.scheduleSave();
    await pane.start();
    pane.focus();
    return pane;
  }

  /** Ctrl-click target: text files go to an editor pane, everything else to the OS. */
  openTarget(tab: Tab, t: Target) {
    if (t.kind === "file" && t.text) {
      void this.openEditor(tab, t.path, t.line, t.col);
      return;
    }
    OpenerService.Open(t.path).catch((err) => console.warn("open failed", err));
  }

  /** Open (or focus) an editor for path; by default split to the right of the focused pane. */
  async openEditor(tab: Tab, path: string, line?: number, col?: number, at?: SplitAt): Promise<void> {
    for (const p of tab.panes.values()) {
      if (p instanceof EditorPane && p.path === path) {
        tab.setFocus(p.id);
        if (line) p.gotoLine(line, col);
        p.focus();
        return;
      }
    }
    const pane = this.makeEditor(tab, path, line, col);
    try {
      tab.add(pane, at?.dir ?? "row", at?.target ?? tab.focusedId, at?.before ?? false);
      this.scheduleSave();
      await pane.load();
      pane.focus();
    } catch (err) {
      console.warn("editor:", err);
      tab.remove(pane.id);
      tab.focusPane();
    }
  }

  private makeEditor(tab: Tab, path: string, line?: number, col?: number): EditorPane {
    const owner = () => this.tabOfPane(pane.id) ?? tab;
    const pane: EditorPane = new EditorPane({
      paneId: nextId("pane"),
      path,
      line,
      col,
      editor: this.config.editor,
      // Same reason as the terminal's: an editor can be moved to another tab too.
      onTitle: () => owner().onChange?.(),
      onClose: () => void this.closePane(owner(), pane),
      onLink: (href, fromDir) => this.openPreviewLink(owner(), href, fromDir),
    });
    return pane;
  }

  private openPreviewLink(tab: Tab, href: string, fromDir: string) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(href)) {
      OpenerService.OpenURL(href).catch((err) => console.warn(err));
      return;
    }
    const clean = href.split("#")[0];
    if (!clean) return;
    void OpenerService.Resolve(fromDir, [clean]).then((ts) => {
      const t = ts?.[0];
      if (t && t.kind !== "missing") this.openTarget(tab, t);
    });
  }

  /** Close a pane, asking about unsaved editor changes first. */
  private async closePane(tab: Tab, pane: Pane) {
    if (pane instanceof EditorPane && !(await pane.confirmClose())) return;
    this.removePane(tab, pane);
  }

  private removePane(tab: Tab, pane: Pane) {
    AgentService.Forget(pane.id).catch(() => {});
    AccessService.Forget(pane.id).catch(() => {});
    this.access.delete(pane.id);
    this.paneStatus.delete(pane.id);
    this.offers.forget(pane.id);
    this.ended.delete(pane.id);
    tab.remove(pane.id);
    if (tab.isEmpty) this.closeTab(tab);
    else tab.focusPane();
    this.scheduleSave();
  }

  /** Editor font settings live in CSS variables so CodeMirror and the preview pick them up. */
  private applyEditorVars() {
    const e = this.config.editor;
    const root = document.documentElement;
    root.style.setProperty("--editor-font", e.font);
    root.style.setProperty("--editor-font-size", `${e.font_size + this.fontDelta}px`);
    root.style.setProperty("--editor-line-height", String(e.line_height || 1.5));
    root.style.setProperty("--editor-ligatures", e.ligatures ? "normal" : "none");
  }

  private allPanes(): Pane[] {
    return this.tabs.flatMap((t) => Array.from(t.panes.values()));
  }

  // ---- actions ----------------------------------------------------------

  /** The OS dropped files on the window (see internal/app/drop.go for why this comes from Go). */
  onFilesDropped(req: { paths: string[] | null; x: number; y: number }) {
    this.lastNativeDrop = Date.now();
    void this.handleDrop(req.paths ?? [], req.x, req.y);
  }

  /**
   * A drop that did reach the DOM. Only engines that hand over the paths get here (WebKitGTK does
   * not), so this is a fallback — and it stays quiet right after a native drop rather than acting
   * on the same files twice.
   */
  private onDrop(e: DragEvent) {
    // CodeMirror reads a dropped file into the buffer itself; everywhere else the default is
    // a navigation away from the app, so it never gets to run.
    if (inEditor(e.target)) return;
    e.preventDefault();
    const paths = droppedPaths(e.dataTransfer);
    if (paths.length === 0 || Date.now() - this.lastNativeDrop < 400) return;
    void this.handleDrop(paths, e.clientX, e.clientY);
  }

  /** Paint what the drop under the cursor would do. */
  private previewDrop(x: number, y: number) {
    this.dragRects ??= this.active?.rects();
    const hit = this.dragRects ? boxAt(this.dragRects, x, y) : undefined;
    if (!hit) {
      this.drops?.hide();
      return;
    }
    const zone = dropZone(hit, x, y);
    this.drops?.show(zoneRect(hit, zone), zone);
  }

  /** The drag is over (or gone): forget the measurements and take the preview down. */
  private endDrag() {
    this.dragRects = undefined;
    this.drops?.hide();
  }

  /**
   * One entry for every drop, wherever it came from: dropped in the middle of a pane the paths are
   * typed into it, dropped near an edge the pane splits towards that edge and the file opens there.
   */
  async handleDrop(paths: string[], x: number, y: number): Promise<void> {
    this.endDrag();
    const tab = this.active;
    if (!tab || paths.length === 0) return;
    const hit = boxAt<Box & { id: string }>(tab.rects(), x, y);
    const zone = hit ? dropZone(hit, x, y) : "center";
    this.lastDrop = { paths, x, y, pane: hit?.id ?? null, zone };
    // Next to every pane (the tab bar, the sidebar): treat it as a drop into the focused pane
    // rather than losing the files.
    const pane = (hit ? tab.panes.get(hit.id) : undefined) ?? tab.focused;
    if (!pane) return;
    if (pane.id !== tab.focusedId) {
      tab.setFocus(pane.id);
      tab.focusPane();
    }
    const split = hit ? zoneSplit(zone) : null;
    if (!split) {
      if (pane instanceof TerminalPane) pane.term.paste(dropText(paths));
      else if (pane instanceof EditorPane) pane.insertText(dropText(paths).trimEnd());
      pane.focus();
      return;
    }
    await this.openBeside(tab, pane.id, split, paths);
  }

  /**
   * The edge case: a new pane on the given side of `target`. A single text file opens in an editor,
   * a single directory becomes a shell that starts there, and everything else — an image, a PDF,
   * several files at once — becomes a shell with the paths already typed in.
   */
  private async openBeside(tab: Tab, target: string, split: { dir: Dir; before: boolean }, paths: string[]): Promise<void> {
    const at = { target, before: split.before };
    if (paths.length === 1) {
      const [t] = (await OpenerService.Resolve("", paths).catch(() => [])) ?? [];
      if (t?.kind === "dir") {
        await this.addTerminal(tab, split.dir, { cwd: t.path }, at);
        return;
      }
      if (t?.kind === "file" && t.text) {
        await this.openEditor(tab, t.path, t.line, t.col, { dir: split.dir, ...at });
        return;
      }
    }
    const pane = await this.addTerminal(tab, split.dir, {}, at);
    pane.pasteSoon(dropText(paths));
  }

  /** The action a key event stands for here, or null when the key belongs to the pane. */
  private actionFor(e: KeyboardEvent): string | null {
    const action = this.keymap.match(e);
    return action && claimsChord(action, this.active?.focused instanceof EditorPane) ? action : null;
  }

  private onKey(e: KeyboardEvent) {
    logKey(e);
    const action = this.actionFor(e);
    if (!action) return;
    e.preventDefault();
    e.stopPropagation();
    void this.run(action);
  }

  /**
   * Run a keybind action. `from` is the pane a control-socket request came from.
   *
   * Without it, an action sent by something sitting in a background tab would land on whichever
   * tab happens to be in front — so `wate ctl action split_right` from a pane the user is not
   * looking at used to split the wrong tab. A keystroke has no origin pane and keeps using the
   * active tab, which is the same thing from the keyboard's point of view.
   */
  async run(action: string, from?: string): Promise<void> {
    const origin = from ? this.tabOfPane(from) : undefined;
    const tab = origin ?? this.active;
    // Split beside the pane that asked, not beside whatever was last focused over there.
    const at = origin ? { target: from } : undefined;
    if (action === "__debug") {
      this.debugDump();
      return;
    }
    if (action === "__keys") {
      keys.recording = !keys.recording;
      takeKeys();
      console.warn("[keys] recording", keys.recording);
      return;
    }
    if (action.startsWith("__drop")) {
      await this.debugDrop(action.slice("__drop".length).trim());
      return;
    }
    if (action === "__reattach") {
      await this.debugReattach();
      return;
    }
    if (action === "__perf") {
      // Timing costs a little on the hot path, so it is off until someone asks for it.
      perf.timing = !perf.timing;
      takePerf();
      console.warn("[perf] timing", perf.timing);
      return;
    }
    const m = /^tab_(\d)$/.exec(action);
    if (m) {
      const t = this.tabs[Number(m[1]) - 1];
      if (t) this.activate(t);
      return;
    }
    switch (action) {
      case "split_right":
        if (tab) await this.addTerminal(tab, "row", {}, at);
        break;
      case "split_down":
        if (tab) await this.addTerminal(tab, "col", {}, at);
        break;
      case "focus_left":
      case "focus_right":
      case "focus_up":
      case "focus_down":
        this.focusDir(action.slice("focus_".length) as Direction);
        break;
      case "swap_left":
      case "swap_right":
      case "swap_up":
      case "swap_down":
        tab?.swapDir(action.slice("swap_".length) as Direction);
        break;
      case "resize_left":
      case "resize_right":
      case "resize_up":
      case "resize_down":
        tab?.resize(action.slice("resize_".length) as Direction);
        break;
      case "close_pane":
        if (tab?.focused) await this.closePane(tab, tab.focused);
        break;
      case "close_tab":
        if (tab) this.closeTab(tab);
        break;
      case "editor_save":
        if (tab?.focused instanceof EditorPane) await tab.focused.save();
        break;
      case "editor_mode":
        if (tab?.focused instanceof EditorPane) tab.focused.cycleMode();
        break;
      case "search":
        if (tab?.focused instanceof EditorPane) tab.focused.openSearch();
        break;
      case "launch_claude":
        await this.launchClaude();
        break;
      case "open_root":
        await this.openRoot();
        break;
      case "toggle_sidebar":
        this.sidebar.toggle();
        break;
      case "open_settings":
        this.openSettings();
        break;
      case "new_tab":
        await this.newTab();
        break;
      case "move_tab_to_new_window":
        if (this.active) await this.moveTabToWindow(this.active, "");
        break;
      case "new_window":
        await WindowService.NewWindow(await this.activeCwd());
        break;
      case "move_tab_left":
        this.nudgeTab(-1);
        break;
      case "move_tab_right":
        this.nudgeTab(1);
        break;
      case "next_tab":
        this.cycleTab(1);
        break;
      case "prev_tab":
        this.cycleTab(-1);
        break;
      case "copy":
        await this.copy();
        break;
      case "paste":
        await this.paste();
        break;
      case "font_bigger":
        this.zoom(1);
        break;
      case "font_smaller":
        this.zoom(-1);
        break;
      case "font_reset":
        this.zoom(0);
        break;
      default:
        console.warn("unhandled action", action);
    }
  }

  /**
   * Hidden: act out an OS file drop, so drag and drop can be exercised over the control socket
   * without a mouse — `wate ctl action '__drop {"x":700,"y":420,"paths":["/etc/hosts"]}'`, or the
   * short form `wate ctl action __drop 700 420 /etc/hosts`. With `"motion": true` it only paints
   * the preview for two seconds.
   */
  private async debugDrop(arg: string) {
    let spec: { x: number; y: number; paths?: string[]; motion?: boolean };
    try {
      if (arg.startsWith("{")) {
        spec = JSON.parse(arg);
      } else {
        const [sx, sy, ...rest] = arg.split(/\s+/).filter(Boolean);
        spec = { x: Number(sx), y: Number(sy), paths: rest.length ? [rest.join(" ")] : [] };
      }
    } catch (err) {
      console.warn("[drop] bad argument", arg, err);
      return;
    }
    if (spec.motion) {
      this.previewDrop(spec.x, spec.y);
      setTimeout(() => this.endDrag(), 2000);
    } else {
      await this.handleDrop(spec.paths ?? [], spec.x, spec.y);
    }
    console.warn("[drop]", this.lastDrop ?? spec);
  }

  /** Rendering/state summary for `wate ctl debug`; ends up in the Go log. */
  /**
   * Prove the re-attach path without involving a second window: drop the focused pane and
   * build a new one over the very same shell. If the shell dies or output goes missing here,
   * moving a tab between windows would do the same.
   */
  private async debugReattach() {
    const tab = this.active;
    const old = tab?.focused;
    if (!tab || !(old instanceof TerminalPane)) {
      console.warn("[reattach] no terminal pane focused");
      return;
    }
    const paneId = old.id;
    const replay = old.serialize(RESTORE_SCROLLBACK);
    const where = tab.tree;
    old.detach();
    tab.panes.delete(paneId);
    const pane = this.makeTerminal(tab, { id: paneId, adopt: true, replay, visible: true });
    tab.panes.set(paneId, pane);
    tab.tree = where; // the layout still names this pane; only the object behind it changed
    tab.render();
    await pane.start();
    tab.setFocus(paneId);
    tab.focusPane();
    console.warn("[reattach] pane", paneId, "re-attached");
  }

  private debugDump() {
    const cs = getComputedStyle(document.body);
    const root = document.documentElement;
    const panes = this.allPanes().map((p) => {
      const r = p.element.getBoundingClientRect();
      const term = p instanceof TerminalPane ? p.term : null;
      return {
        id: p.id,
        kind: p.kind,
        rect: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)],
        canvases: p.element.querySelectorAll("canvas").length,
        rowsWidth: p.element.querySelector(".xterm-rows")?.clientWidth,
        rowOverflow: Math.max(0, ...Array.from(p.element.querySelectorAll(".xterm-rows > div")).map((d) => d.scrollWidth - d.clientWidth)),
        cols: term?.cols,
        rows: term?.rows,
        geometry: p instanceof TerminalPane ? p.geometry() : undefined,
        buffer: term ? { type: term.buffer.active.type, baseY: term.buffer.active.baseY, cursorY: term.buffer.active.cursorY, length: term.buffer.active.length } : undefined,
        line0: term?.buffer.active.getLine(0)?.translateToString(true).slice(0, 60),
      };
    });
    console.warn("[debug]", {
      theme: this.theme?.id,
      bgMode: root.dataset.bgMode,
      bodyBg: cs.backgroundColor,
      vars: { bg: root.style.getPropertyValue("--bg"), surface: root.style.getPropertyValue("--surface") },
      size: [window.innerWidth, window.innerHeight],
      visibility: document.visibilityState,
      tabs: this.tabs.length,
      perf: takePerf(),
      lastDrop: this.lastDrop,
      keys: keys.recording ? takeKeys() : undefined,
      panes,
    });
  }

  private focusDir(dir: Direction) {
    const tab = this.active;
    if (!tab?.focusedId) return;
    const next = neighbor(tab.rects(), tab.focusedId, dir);
    if (next) {
      tab.setFocus(next);
      tab.focusPane();
    }
  }

  private cycleTab(delta: number) {
    if (!this.active || this.tabs.length < 2) return;
    const i = this.tabs.indexOf(this.active);
    this.activate(this.tabs[(i + delta + this.tabs.length) % this.tabs.length]);
  }

  private async copy() {
    const p = this.active?.focused;
    const sel = p instanceof TerminalPane ? p.term.getSelection() : p instanceof EditorPane ? p.selectedText() : "";
    if (sel) await Clipboard.SetText(sel);
  }

  private async paste() {
    const p = this.active?.focused;
    const text = await Clipboard.Text();
    if (!text) return;
    if (p instanceof TerminalPane) p.term.paste(text);
    else if (p instanceof EditorPane) p.insertText(text);
  }

  private zoom(step: number) {
    this.fontDelta = step === 0 ? 0 : this.fontDelta + step;
    this.applyEditorVars();
    for (const p of this.allPanes()) if (p instanceof TerminalPane) p.applyConfig(this.config.terminal, this.fontDelta, this.termTheme());
  }
}
