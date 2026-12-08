package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/Gerry3010/wate/internal/config"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"

	"github.com/Gerry3010/wate/internal/ctl"
	rootpkg "github.com/Gerry3010/wate/internal/root"
	"github.com/Gerry3010/wate/internal/theme"
)

// OpenRequest is emitted to the frontend as "ctl:open".
type OpenRequest struct {
	Path string `json:"path"`
	Line int    `json:"line"`
	Col  int    `json:"col"`
	Pane string `json:"pane"`
	Tab  string `json:"tab"`
}

// ActionRequest is emitted as "ctl:action".
type ActionRequest struct {
	Name string `json:"name"`
	Pane string `json:"pane"`
	Tab  string `json:"tab"`
}

// HookEvent is emitted as "agent:hook" (Claude Code hooks).
type HookEvent struct {
	Event string          `json:"event"`
	Pane  string          `json:"pane"`
	Tab   string          `json:"tab"`
	Data  json.RawMessage `json:"data"`
}

// CtlService owns the control socket and exposes its path to the frontend/shell env.
type CtlService struct {
	pty     *PtyService
	cfg     *ConfigService
	windows *WindowService
	bridge  *PaneBridge
	access  *AccessService
	// Restart is set after construction: the restart service needs the agent service, which
	// needs this one.
	Restart *RestartService
	// Root is set after construction too, for the same reason.
	Root *RootService
	// Notices is the bell, set after construction like the two above.
	Notices *NoticeService
	server  *ctl.Server
	// OnHook is set by the agent service.
	OnHook func(HookEvent)
	// registryDoubt is set once a session started a second time still did not register: then
	// wate stops starting unregistered sessions again for this run (see resumeUnregistered).
	registryDoubt atomic.Bool
	// primaryMu guards resigned: once shutdown has begun, the primary record stays gone.
	primaryMu sync.Mutex
	resigned  bool
}

func NewCtlService(pty *PtyService, cfg *ConfigService, windows *WindowService, bridge *PaneBridge, access *AccessService) *CtlService {
	return &CtlService{pty: pty, cfg: cfg, windows: windows, bridge: bridge, access: access}
}

// target picks the window a request is about, from the pane or tab it names.
func (c *CtlService) target(pane, tab string) *application.WebviewWindow {
	if c.windows == nil {
		return nil
	}
	w, _ := c.windows.windowFor(pane, tab)
	return w
}

func (c *CtlService) ServiceName() string { return "CtlService" }

func (c *CtlService) ServiceStartup(context.Context, application.ServiceOptions) error {
	s, err := ctl.Listen(ctl.SocketPath(os.Getpid()), c.handle)
	if err != nil {
		return err
	}
	c.server = s
	c.pty.SetSocketPath(s.Path())
	// Record the socket for later starts with the same config (see ctl.FindPrimary). A secondary
	// window must not take that role over from the instance that owns the session.
	if !c.cfg.Secondary {
		if err := os.MkdirAll(config.StateDir(), 0o755); err == nil {
			_ = os.WriteFile(ctl.PrimaryFile(config.StateDir()), []byte(s.Path()+"\n"), 0o600)
		}
		go c.keepPrimary(primaryCheck)
	}
	return nil
}

// primaryCheck is how often a running wate makes sure the primary record still names it.
const primaryCheck = 30 * time.Second

// keepPrimary puts the primary record back whenever it has gone. On 8 Dec 2026 it was missing
// while wate ran (since when, and why, nobody could tell), so a wate started by mistake took
// itself for the first one: it restored every tab and started a second root agent on the same
// session, which took Remote Control away from the real one.
func (c *CtlService) keepPrimary(every time.Duration) {
	t := time.NewTicker(every)
	defer t.Stop()
	for range t.C {
		c.primaryMu.Lock()
		if c.resigned {
			c.primaryMu.Unlock()
			return
		}
		if ensurePrimary(config.StateDir(), c.server.Path()) {
			slog.Warn("the primary record was gone; wrote it again", "socket", c.server.Path())
		}
		c.primaryMu.Unlock()
	}
}

// ensurePrimary writes ours into the primary record unless it names us already or another live
// wate holds it, and says whether it wrote.
func ensurePrimary(stateDir, ours string) bool {
	if data, err := os.ReadFile(ctl.PrimaryFile(stateDir)); err == nil {
		if strings.TrimSpace(string(data)) == ours {
			return false
		}
		// Clears a record whose wate is gone, and leaves one whose wate still runs.
		if _, err := ctl.FindPrimary(stateDir); err == nil {
			return false
		}
	}
	return os.WriteFile(ctl.PrimaryFile(stateDir), []byte(ours+"\n"), 0o600) == nil
}

func (c *CtlService) ServiceShutdown() error {
	c.Resign()
	if c.server != nil {
		return c.server.Close()
	}
	return nil
}

// Resign drops the primary-instance record (if it is ours). Called as soon as shutdown begins:
// the process stays alive for a few seconds while Claude sessions and shells wind down, and a
// wate started in that window must take over and restore the session rather than come up as
// an empty secondary window.
func (c *CtlService) Resign() {
	if c.server == nil {
		return
	}
	c.primaryMu.Lock()
	defer c.primaryMu.Unlock()
	c.resigned = true
	path := ctl.PrimaryFile(config.StateDir())
	if data, err := os.ReadFile(path); err == nil && strings.TrimSpace(string(data)) == c.server.Path() {
		_ = os.Remove(path)
	}
}

// SocketPath is what shells get as $WATE_SOCKET.
func (c *CtlService) SocketPath() string {
	if c.server == nil {
		return ""
	}
	return c.server.Path()
}

func (c *CtlService) handle(r ctl.Request) ctl.Response {
	app := application.Get()
	switch r.Cmd {
	case "ping":
		return ctl.Response{OK: true, Data: "pong"}
	case "open":
		p := r.Path
		if !filepath.IsAbs(p) {
			cwd, _ := os.Getwd()
			p = filepath.Join(cwd, p)
		}
		if _, err := os.Stat(p); err != nil {
			return ctl.Response{Error: err.Error()}
		}
		emitTo(c.target(r.Pane, r.Tab), "ctl:open", OpenRequest{Path: p, Line: r.Line, Col: r.Col, Pane: r.Pane, Tab: r.Tab})
		return ctl.Response{OK: true}
	case "new-window":
		cwd := r.Path
		if cwd != "" {
			if st, err := os.Stat(cwd); err != nil || !st.IsDir() {
				return ctl.Response{Error: "not a directory: " + cwd}
			}
		}
		if c.windows == nil {
			return ctl.Response{Error: "no window service"}
		}
		id, err := c.windows.NewWindow(context.Background(), cwd)
		if err != nil {
			return ctl.Response{Error: err.Error()}
		}
		return ctl.Response{OK: true, Data: id}
	case "new-tab":
		p := r.Path
		if st, err := os.Stat(p); err != nil || !st.IsDir() {
			return ctl.Response{Error: "not a directory: " + p}
		}
		w := c.target(r.Pane, r.Tab)
		emitTo(w, "ctl:new-tab", OpenRequest{Path: p})
		if w != nil {
			application.InvokeSync(func() {
				if w.IsMinimised() {
					w.UnMinimise()
				}
				w.Focus()
			})
		}
		return ctl.Response{OK: true}
	case "input":
		// Writes straight into the PTY of the pane (by WATE_PANE_ID) — no frontend round trip.
		if err := c.pty.WriteToPane(r.Pane, r.Text); err != nil {
			return ctl.Response{Error: err.Error()}
		}
		return ctl.Response{OK: true}
	case "restart":
		if c.Restart == nil {
			return ctl.Response{Error: "restarts are not set up"}
		}
		return ctl.Response{OK: true, Data: c.Restart.Announce(r.Text, r.Lines, true)}
	case "restart-status":
		if c.Restart == nil {
			return ctl.Response{Error: "restarts are not set up"}
		}
		return ctl.Response{OK: true, Data: c.Restart.Status()}
	case "restart-now":
		// Deliberately not an MCP tool: ending the user's terminal is the user's decision, and
		// an agent that wanted to do it anyway could already run pkill. What this is for is
		// scripting and the dialog's own button.
		if c.Restart == nil {
			return ctl.Response{Error: "restarts are not set up"}
		}
		go c.Restart.Proceed(r.Name != "quit")
		return ctl.Response{OK: true}
	case "restart-respond":
		if c.Restart == nil {
			return ctl.Response{Error: "restarts are not set up"}
		}
		if err := c.Restart.Respond(c.caller(r), r.Name, r.Lines, r.Text); err != nil {
			return ctl.Response{Error: err.Error()}
		}
		return ctl.Response{OK: true}
	case "pane-read", "pane-split", "pane-close", "pane-focus", "pane-list", "pane-status", "split-ratio", "pane-write", "pane-move":
		data, err := c.pane(r)
		if err != nil {
			return ctl.Response{Error: err.Error()}
		}
		return ctl.Response{OK: true, Data: data}
	case "debug":
		// Deliberately a broadcast: `wate ctl debug` should dump every window, not just one.
		app.Event.Emit("ctl:action", ActionRequest{Name: "__debug"})
		return ctl.Response{OK: true}
	case "action":
		if strings.TrimSpace(r.Name) == "" {
			return ctl.Response{Error: "action name required"}
		}
		emitTo(c.target(r.Pane, r.Tab), "ctl:action", ActionRequest{Name: r.Name, Pane: r.Pane, Tab: r.Tab})
		return ctl.Response{OK: true}
	case "import-theme":
		id, err := theme.ImportFile(r.Path, userThemesDir())
		if err != nil {
			return ctl.Response{Error: err.Error()}
		}
		if _, err := c.cfg.Set(map[string]any{"general.theme": id}); err != nil {
			return ctl.Response{Error: err.Error()}
		}
		return ctl.Response{OK: true, Data: id}
	case "hook":
		ev := HookEvent{Event: r.Event, Pane: r.Pane, Tab: r.Tab, Data: r.Data}
		// OnHook is always wired (main.go); there is no frontend listener for this.
		if c.OnHook != nil {
			c.OnHook(ev)
		}
		if text := c.tell(r); text != "" {
			return ctl.Response{OK: true, Data: text}
		}
		return ctl.Response{OK: true}
	case "notify":
		return c.notify(r)
	case "notifications":
		return c.notifications(r)
	case "notifications-read":
		return c.notificationsRead(r)
	case "sessions", "attention", "session-open", "tabs", "session-focus", "session-move", "session-remote-control", "tab-color",
		"restart-root", "restart-cancel", "restart-manifest", "session-resume":
		return c.root(r)
	default:
		slog.Debug("ctl: unknown command", "cmd", r.Cmd)
		return ctl.Response{Error: "unknown command " + r.Cmd}
	}
}

var errNoPane = errors.New("no such pane")

// tell is what wate has to say to the session a hook came from, "" for nothing.
//
// The hook is wate's only way into a running session that does not type into its terminal, so
// anything wate needs to tell the agent rides back on this reply and the hook prints it as
// context. Only some events have their output read; anything said on the others would be counted
// as said and never arrive. Usually there is nothing to say.
func (c *CtlService) tell(r ctl.Request) string {
	if !ctl.HookTellsClaude(r.Event) {
		return ""
	}
	var says []string
	if c.Restart != nil {
		if text := c.Restart.TellPane(r.Pane); text != "" {
			says = append(says, text)
		}
	}
	if c.Root != nil {
		if text := c.Root.Hint(r.Token, r.Event, watchCommand()); text != "" {
			says = append(says, text)
		}
	}
	return strings.Join(says, "\n\n")
}

// watchCommand is how the root agent starts its attention watcher.
func watchCommand() string {
	exe, err := os.Executable()
	if err != nil {
		exe = "wate"
	}
	return shellQuote(exe) + " ctl watch --once"
}

// shellQuote quotes s for a POSIX shell when it needs quoting.
func shellQuote(s string) string {
	if s != "" && !strings.ContainsAny(s, " \t\n'\"\\$`!*?[]{}()<>|&;#~") {
		return s
	}
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// root handles the commands only the root agent may send. The pane token is the proof — a pane
// id is a name anybody can send, which is why caller() is not used here.
func (c *CtlService) root(r ctl.Request) ctl.Response {
	if c.Root == nil || !c.pty.IsRootToken(r.Token) {
		return ctl.Response{Error: "only the root agent may ask for " + r.Cmd}
	}
	switch r.Cmd {
	case "sessions":
		return ctl.Response{OK: true, Data: c.Root.Sessions()}
	case "attention":
		return ctl.Response{OK: true, Data: c.Root.Attention()}
	case "session-open":
		return c.openSession(r)
	case "tabs":
		return c.listTabs()
	case "session-focus":
		return c.focusSession(r.Target)
	case "session-move":
		return c.moveSession(r.Target, r.Name)
	case "tab-color":
		return c.colorTab(r.Target, r.Name)
	case "restart-root", "restart-cancel", "restart-manifest":
		return c.restartRoot(r)
	case "session-resume":
		return c.resumeSessions(r.Name)
	case "session-remote-control":
		return c.switchRemoteControl(r.Target, r.Name)
	}
	return ctl.Response{Error: "unknown command " + r.Cmd}
}

// OpenedSession is what the frontend answers an open-session request with.
type OpenedSession struct {
	Tab      string `json:"tab"`
	TabTitle string `json:"tab_title"`
	Pane     string `json:"pane"`
	// NewTab is false when the session went into a tab that was already there.
	NewTab  bool `json:"new_tab"`
	Focused bool `json:"focused"`
	// Trusted is false when Claude Code will first ask whether to trust the directory.
	Trusted bool `json:"trusted"`
}

// sessionOpen is what the root agent asks for: a directory, a first prompt, the tab to put the
// session in (an id or a title; empty or unknown makes a new tab, titled as given), whether
// to go there, and whether to switch Remote Control on (under the session's name unless it
// names another; a name alone switches it on).
type sessionOpen struct {
	Cwd               string `json:"cwd"`
	Prompt            string `json:"prompt"`
	Tab               string `json:"tab"`
	Focus             bool   `json:"focus"`
	RemoteControl     bool   `json:"remote_control"`
	RemoteControlName string `json:"remote_control_name"`
}

// openSession starts Claude Code in the root agent's window. In the background unless asked
// otherwise: the user may be typing somewhere else, and a tab that takes the focus takes the
// keys. A directory Claude Code does not trust yet is the exception — the session would sit on
// that question where nobody sees it, before any hook could tell wate.
func (c *CtlService) openSession(r ctl.Request) ctl.Response {
	var args sessionOpen
	if len(r.Data) > 0 {
		if err := json.Unmarshal(r.Data, &args); err != nil {
			return ctl.Response{Error: "session-open: " + err.Error()}
		}
	}
	if args.Cwd == "" {
		args.Cwd, args.Prompt = r.Path, firstNonEmpty(args.Prompt, r.Text)
	}
	dir := config.ExpandHome(strings.TrimSpace(args.Cwd))
	if st, err := os.Stat(dir); dir == "" || err != nil || !st.IsDir() {
		return ctl.Response{Error: "not a directory: " + args.Cwd}
	}
	remote, err := remoteControlName(args.RemoteControlName)
	if err != nil {
		return ctl.Response{Error: err.Error()}
	}
	if err := c.Root.mayOpen(); err != nil {
		return ctl.Response{Error: err.Error()}
	}
	root := c.pty.RootPane()
	w := c.target(root, "")
	if w == nil {
		return ctl.Response{Error: "the root agent's window is gone"}
	}
	trusted := rootpkg.Trusted(dir)
	focus := args.Focus || !trusted
	name := filepath.Base(dir)
	if remote == "" && args.RemoteControl {
		remote = name
	}
	data, _ := json.Marshal(map[string]any{
		"cwd":     dir,
		"command": c.cfg.claudeArgs("", args.Prompt, name, remote),
		"tab":     strings.TrimSpace(args.Tab),
		"focus":   focus,
	})
	reply, err := c.bridge.ask(w, "open-session", root, string(data))
	if err != nil {
		return ctl.Response{Error: err.Error()}
	}
	var opened OpenedSession
	if err := json.Unmarshal([]byte(reply), &opened); err != nil || opened.Pane == "" {
		return ctl.Response{Error: "the window opened no session"}
	}
	opened.Focused, opened.Trusted = focus, trusted
	c.Root.Opened(opened.Pane)
	where := notificationBody(firstLine(args.Prompt, 120), dir, homeDir())
	switch {
	case !trusted:
		c.Root.Notify("Claude Code asks whether to trust a folder", where, opened.Pane)
	case !focus:
		c.Root.Notify("Root agent opened a session in "+opened.TabTitle, where, opened.Pane)
	}
	return ctl.Response{OK: true, Data: opened}
}

// listTabs asks every window for its tabs: their titles say what belongs together.
func (c *CtlService) listTabs() ctl.Response {
	type windowTabs struct {
		Window string          `json:"window"`
		Index  int             `json:"index"`
		Tabs   json.RawMessage `json:"tabs"`
	}
	out := []windowTabs{}
	if c.windows == nil {
		return ctl.Response{OK: true, Data: out}
	}
	for _, info := range c.windows.Windows() {
		win, ok := c.windows.byID(WindowID(info.ID))
		if !ok {
			continue
		}
		reply, err := c.bridge.ask(win, "tabs", "", "")
		if err != nil || !json.Valid([]byte(reply)) {
			slog.Debug("root: a window did not list its tabs", "window", info.ID, "err", err)
			continue
		}
		out = append(out, windowTabs{Window: info.ID, Index: info.Index, Tabs: json.RawMessage(reply)})
	}
	return ctl.Response{OK: true, Data: out}
}

// colorTab gives a tab (by id or title) a colour, or takes it away with an empty one. Each
// window is asked in turn, since only the window knows its tabs' titles; the first that has
// the tab answers.
func (c *CtlService) colorTab(tab, color string) ctl.Response {
	tab = strings.TrimSpace(tab)
	if tab == "" {
		return ctl.Response{Error: "tab-color needs a tab, by id or title"}
	}
	if c.windows == nil {
		return ctl.Response{Error: "no windows"}
	}
	data, _ := json.Marshal(map[string]string{"tab": tab, "color": strings.TrimSpace(color)})
	var last error
	for _, info := range c.windows.Windows() {
		win, ok := c.windows.byID(WindowID(info.ID))
		if !ok {
			continue
		}
		reply, err := c.bridge.ask(win, "tab-color", "", string(data))
		if err != nil {
			last = err
			continue
		}
		if !json.Valid([]byte(reply)) {
			return ctl.Response{OK: true, Data: reply}
		}
		return ctl.Response{OK: true, Data: json.RawMessage(reply)}
	}
	if last == nil {
		last = fmt.Errorf("no tab %q", tab)
	}
	return ctl.Response{Error: last.Error()}
}

// focusSession brings a session's pane to the front, in whichever window it is.
func (c *CtlService) focusSession(pane string) ctl.Response {
	tab, ok := c.pty.TabForPane(pane)
	if !ok || c.windows == nil {
		return ctl.Response{Error: "no such pane: " + pane}
	}
	win := c.windows.windowForTab(tab, pane)
	if win == "" {
		return ctl.Response{Error: "no window shows pane " + pane}
	}
	if err := c.windows.FocusPane(string(win), tab, pane); err != nil {
		return ctl.Response{Error: err.Error()}
	}
	return ctl.Response{OK: true}
}

// moveSession moves a session's pane into another tab of its window, by id or title; a title
// no tab has yet makes a new tab of that name.
func (c *CtlService) moveSession(pane, tab string) ctl.Response {
	if pane == "" || strings.TrimSpace(tab) == "" {
		return ctl.Response{Error: "session-move needs a pane and a tab"}
	}
	if pane == c.pty.RootPane() {
		return ctl.Response{Error: "the root agent does not live in a tab"}
	}
	if _, ok := c.pty.TabForPane(pane); !ok {
		return ctl.Response{Error: "no such pane: " + pane}
	}
	w := c.target(pane, "")
	if w == nil {
		return ctl.Response{Error: "no window shows pane " + pane}
	}
	data, _ := json.Marshal(map[string]string{"tab": strings.TrimSpace(tab)})
	reply, err := c.bridge.ask(w, "move-to", pane, string(data))
	if err != nil {
		return ctl.Response{Error: err.Error()}
	}
	if !json.Valid([]byte(reply)) {
		return ctl.Response{OK: true, Data: reply}
	}
	return ctl.Response{OK: true, Data: json.RawMessage(reply)}
}

func firstNonEmpty(v ...string) string {
	for _, s := range v {
		if s != "" {
			return s
		}
	}
	return ""
}

// caller is the pane a request came from: its token if it sent one, else what it claims.
//
// The token is minted per pane and handed to the shell, so a program in a pane proves where it
// is sitting rather than being taken at its word. Falling back to the claim keeps `wate ctl`
// usable from a script that only has a pane id — the point of the token is not to lock the
// socket down (it is 0600 on one user's machine) but to make naming somebody else's pane a
// deliberate act instead of the default.
func (c *CtlService) caller(r ctl.Request) string {
	if pane, ok := c.pty.PaneForToken(r.Token); ok {
		return pane
	}
	return r.Pane
}

// targetOf is the pane a request acts on: the one it names, else the caller's own.
//
// Who is asking and what is being acted on are two different things, and they have to stay
// that way — fold them together and every rights check passes, because the caller is always
// allowed to act on itself.
func targetOf(r ctl.Request, caller string) string {
	if r.Target != "" {
		return r.Target
	}
	return caller
}

// notEmpty says why a pane is more than a shell at its prompt, "" when it is just that.
func (c *CtlService) notEmpty(pane string) string {
	cmd, err := c.pty.Command(pane)
	if err != nil {
		return err.Error()
	}
	if cmd.Name != "" {
		return "it runs " + cmd.Name
	}
	if a := c.agents(); a != nil && a.ClaudePid(pane) != 0 {
		return "Claude Code runs in it"
	}
	return ""
}

// pane handles everything that acts on one pane, with the rights checked first.
func (c *CtlService) pane(r ctl.Request) (any, error) {
	from := c.caller(r)
	if from == "" {
		return nil, errors.New("no pane: run this from inside a wate pane, or pass --pane")
	}
	if _, ok := c.pty.SessionForPane(from); !ok {
		return nil, fmt.Errorf("no such pane %q", from)
	}
	target := targetOf(r, from)

	switch r.Cmd {
	case "pane-split":
		dir := r.Dir
		if dir == "" {
			dir = "row"
		}
		if dir != "row" && dir != "col" {
			return nil, fmt.Errorf("dir must be row or col, not %q", dir)
		}
		id, err := c.askPane(from, "split", map[string]any{"dir": dir, "ratio": r.Ratio})
		if err != nil {
			return nil, err
		}
		// Whoever asked for the pane owns it, and may read and write it without being granted
		// anything: it is the agent's own workspace, not the user's.
		c.access.Opened(from, id)
		return id, nil

	case "pane-list":
		return c.askPane(from, "list", map[string]any{})

	case "pane-status":
		// Answered from the backend, not the window: this is what a poll hits over and over
		// while it waits for a command to finish, and it has to be cheap and current rather
		// than a round trip through a web view that is busy drawing the output.
		if _, ok := c.pty.TabForPane(target); !ok {
			return nil, fmt.Errorf("no such pane %q", target)
		}
		if ct, _ := c.pty.TabForPane(from); ct != "" {
			if tt, _ := c.pty.TabForPane(target); tt != ct {
				return nil, fmt.Errorf("pane %q is in another tab", target)
			}
		}
		cmd, err := c.pty.Command(target)
		if err != nil {
			return nil, err
		}
		return cmd, nil

	case "split-ratio":
		if err := c.access.Allow(from, target, RightManage); err != nil {
			return nil, err
		}
		dir := r.Dir
		if dir == "" {
			dir = "row"
		}
		return c.askPane(target, "ratio", map[string]any{"dir": dir, "ratio": r.Ratio})

	case "pane-close":
		if err := c.access.Allow(from, target, RightManage); err != nil {
			if !c.pty.IsRootToken(r.Token) {
				return nil, err
			}
			// The root agent tidies up after sessions it ended and brought back elsewhere: a
			// pane left at its shell, with nothing running in it, it may close in any tab.
			if why := c.notEmpty(target); why != "" {
				return nil, fmt.Errorf("%v, and the root agent may close a pane there only when it is empty: %s", err, why)
			}
			return c.askPane(target, "close-empty", map[string]any{})
		}
		return c.askPane(target, "close", map[string]any{})

	case "pane-focus":
		if err := c.access.Allow(from, target, RightManage); err != nil {
			return nil, err
		}
		return c.askPane(target, "focus", map[string]any{})

	case "pane-read":
		if err := c.access.Allow(from, target, RightRead); err != nil {
			return nil, err
		}
		return c.askPane(target, "read", map[string]any{"lines": r.Lines})

	case "pane-move":
		// Only a pane the caller opened may be moved, so a user's pane cannot be carried off.
		// Ownership survives the move, but reach does not: while the pane sits in another tab
		// its owner cannot read or write it, because the tab is the boundary. Moving it back
		// is still allowed, and restores the rest.
		if !c.access.Owns(from, target) {
			return nil, fmt.Errorf("pane %q is not yours to move", target)
		}
		return c.askPane(target, "move", map[string]any{"to": r.Name})

	case "pane-write":
		if err := c.access.Allow(from, target, RightWrite); err != nil {
			return nil, err
		}
		if !c.access.Submits(from, target) {
			// Write without Read: the text lands on the prompt and the user presses Enter.
			return "", c.pty.WriteToPane(target, typable(r.Text))
		}
		line, enter := splitSubmit(r.Text)
		if line != "" {
			if err := c.pty.WriteToPane(target, line); err != nil {
				return nil, err
			}
			if enter {
				time.Sleep(submitDelay)
			}
		}
		if enter {
			if err := c.pty.WriteToPane(target, "\r"); err != nil {
				return nil, err
			}
		}
		return "", nil
	}
	return nil, fmt.Errorf("unknown command %q", r.Cmd)
}

// askPane puts a question to the window that owns `pane` and returns its answer.
func (c *CtlService) askPane(pane, kind string, args map[string]any) (string, error) {
	if c.bridge == nil {
		return "", errors.New("no pane bridge")
	}
	if _, ok := c.pty.SessionForPane(pane); !ok {
		return "", fmt.Errorf("no such pane %q", pane)
	}
	payload, err := json.Marshal(args)
	if err != nil {
		return "", err
	}
	return c.bridge.ask(c.target(pane, ""), kind, pane, string(payload))
}
