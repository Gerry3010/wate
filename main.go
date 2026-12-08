package main

import (
	"context"
	"embed"
	"fmt"
	"log"
	"log/slog"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
	"github.com/wailsapp/wails/v3/pkg/services/notifications"

	"github.com/Gerry3010/wate/internal/agent"
	"github.com/Gerry3010/wate/internal/app"
	"github.com/Gerry3010/wate/internal/cli"
	"github.com/Gerry3010/wate/internal/config"
	"github.com/Gerry3010/wate/internal/ctl"
	"github.com/Gerry3010/wate/internal/wallpaper"
)

// Frontend build output, embedded into the binary.
//
//go:embed all:frontend/dist
var assets embed.FS

func main() {
	if len(os.Args) > 1 {
		switch os.Args[1] {
		case "-h", "--help", "help":
			fmt.Print(cli.Usage)
			return
		case "open", "ctl", "hook", "install-hooks", "theme", "mcp":
			os.Exit(cli.Run(os.Args[1:]))
		}
	}
	cfgPath := config.Path()
	initialCwd := ""
	newWindow, standalone := false, false
	args := os.Args[1:]
	for i := 0; i < len(args); i++ {
		switch {
		case args[i] == "--new-window":
			newWindow = true
		case args[i] == "--standalone":
			standalone = true
		case args[i] == "--config" && i+1 < len(args):
			cfgPath = args[i+1]
			i++
		case args[i] == "--cwd" && i+1 < len(args):
			initialCwd = args[i+1]
			i++
		case !strings.HasPrefix(args[i], "-"):
			// `wate <dir>`: open a directory (Nautilus "Open in wate", launchers).
			initialCwd = args[i]
		default:
			// Not passed over: `wate --version` once started a whole second wate, which took
			// itself for the first one (8 Dec 2026).
			fmt.Fprintf(os.Stderr, "wate: unknown option %s\n\n%s", args[i], cli.Usage)
			os.Exit(2)
		}
	}
	if initialCwd != "" {
		if abs, err := filepath.Abs(initialCwd); err == nil {
			initialCwd = abs
		}
		if st, err := os.Stat(initialCwd); err != nil || !st.IsDir() {
			initialCwd = filepath.Dir(initialCwd)
		}
	}

	// A running wate (same config) takes this over: a new tab by default, a window on request.
	// --standalone is the way out, for debugging and for a throwaway WATE_CONFIG_DIR.
	if !standalone && (initialCwd != "" || newWindow) {
		if sock, err := ctl.FindPrimary(config.StateDir()); err == nil {
			cmd := ctl.Request{Cmd: "new-tab", Path: initialCwd}
			if newWindow {
				cmd = ctl.Request{Cmd: "new-window", Path: initialCwd}
			}
			if resp, err := ctl.Send(sock, cmd); err == nil && resp.OK {
				return
			}
		}
	}

	cfgSvc := app.NewConfigService(cfgPath)
	cfgSvc.InitialCwd = initialCwd
	// A second wate (first one still running) opens a plain default window and must not
	// touch the first one's saved session or window geometry.
	if _, err := ctl.FindPrimary(config.StateDir()); err == nil {
		cfgSvc.Secondary = true
	}
	winSvc := app.NewWindowService(cfgSvc)
	stateSvc := app.NewStateService(winSvc)
	ptySvc := app.NewPtyService(cfgSvc.Current, winSvc)
	paneBridge := app.NewPaneBridge()
	accessSvc := app.NewAccessService(ptySvc)
	ctlSvc := app.NewCtlService(ptySvc, cfgSvc, winSvc, paneBridge, accessSvc)
	themeSvc := app.NewThemeService(cfgSvc.Current)
	notifySvc := notifications.New()
	noticeSvc := app.NewNoticeService(notifySvc, winSvc, ptySvc)
	ctlSvc.Notices = noticeSvc
	agentSvc := app.NewAgentService(ptySvc, ctlSvc, cfgSvc.Current, noticeSvc, winSvc)
	restartSvc := app.NewRestartService(agentSvc, winSvc, cfgSvc.Current)
	ctlSvc.Restart = restartSvc
	app.AskAtPrompts(restartSvc, ctlSvc)
	app.PrepareRelaunch(restartSvc, ctlSvc)
	rootSvc := app.NewRootService(agentSvc, ptySvc, cfgSvc.Current)
	ctlSvc.Root = rootSvc
	rootStop := make(chan struct{})
	go rootSvc.Run(rootStop)
	winSvc.ConfirmClose = restartSvc.ConfirmClose
	// Quitting: hand the primary role to whoever starts next, then let Claude Code shut down
	// before the shells get their SIGHUP.
	winSvc.OnClosed = func(key string) { stateSvc.Remove(key) }
	ptySvc.BeforeKill = func(ctx context.Context) {
		// Shutting down: every window is about to close, and they must keep their tabs.
		winSvc.MarkQuitting()
		ctlSvc.Resign()
		restartSvc.Forget()
		close(rootStop)
		agentSvc.StopSessions(ctx)
	}
	wp := &wallpaper.Handler{Path: func() string { return cfgSvc.Current().Background.Wallpaper }}

	// Before the toolkit draws anything: GSK reads its renderer from the environment.
	app.PreferStableRenderer()
	// Before the first pane: a Claude Code session that started wate must not reach them.
	app.ForgetLaunchingClaude()

	application.RegisterEvent[app.ConfigResponse]("config:changed")
	application.RegisterEvent[app.OpenRequest]("ctl:open")
	application.RegisterEvent[app.ActionRequest]("ctl:action")
	application.RegisterEvent[app.OpenRequest]("ctl:new-tab")
	application.RegisterEvent[agent.Session]("agent:status")
	application.RegisterEvent[app.ActivateTab]("window:activate-tab")
	application.RegisterEvent[app.ActivateTab]("window:release-tab")
	application.RegisterEvent[app.TabTransfer]("window:adopt-tab")
	application.RegisterEvent[app.DropRequest]("window:drop")
	application.RegisterEvent[app.FullscreenState]("window:fullscreen")
	application.RegisterEvent[app.PaneRequest]("pane:request")
	application.RegisterEvent[app.AccessState]("access:changed")
	application.RegisterEvent[app.RestartStatus]("restart:changed")
	application.RegisterEvent[app.RestartStatus]("restart:expired")
	application.RegisterEvent[app.NoticeChange]("notices:changed")
	application.RegisterEvent[app.BellRequest]("notices:open")
	application.RegisterEvent[app.CloseRequest]("window:confirm-close")

	wapp := application.New(application.Options{
		Name:        "wate",
		Description: "Wails Terminal Emulator",
		// Only ever says no while a restart the user started is still being arranged; the
		// ordinary ways of closing wate are untouched.
		ShouldQuit: restartSvc.MayQuit,
		Services: []application.Service{
			application.NewService(cfgSvc),
			application.NewService(ctlSvc),
			application.NewService(ptySvc),
			application.NewService(themeSvc),
			application.NewService(notifySvc),
			application.NewService(agentSvc),
			application.NewService(noticeSvc),
			application.NewService(&app.LogService{}),
			application.NewService(&app.OpenerService{}),
			application.NewService(&app.FileService{}),
			application.NewService(stateSvc),
			application.NewService(&app.SessionService{}),
			application.NewService(&app.AgentStateService{}),
			application.NewService(winSvc),
			application.NewService(paneBridge),
			application.NewService(accessSvc),
			application.NewService(restartSvc),
			application.NewService(app.NewImportService(cfgSvc)),
			application.NewServiceWithOptions(wp, application.ServiceOptions{Name: "Wallpaper", Route: "/wallpaper"}),
		},
		Assets: application.AssetOptions{
			Handler: application.AssetFileServerFS(assets),
		},
		Mac: application.MacOptions{
			ApplicationShouldTerminateAfterLastWindowClosed: true,
		},
	})

	// Reopen the windows of the last run. A window finds its tabs by state key, so the key has
	// to come from the file rather than from the id minted this time round.
	keys := []string{"w-1"}
	if !cfgSvc.Secondary {
		if blobs := stateSvc.LoadAll(); len(blobs) > 0 {
			keys = keys[:0]
			for _, b := range blobs {
				keys = append(keys, b.Key)
			}
		}
	}
	restore := "session"
	if cfgSvc.Secondary {
		restore = "empty"
		keys = []string{"w-1"}
	}
	// The root agent lives in one window: the one it was in last time, else the first. Never
	// in a secondary instance — that has its own session table and sees only its own panes.
	rootHost := ""
	if !cfgSvc.Secondary {
		if rootHost = app.RootHost(stateSvc.LoadAll()); rootHost == "" {
			rootHost = keys[0]
		}
	}
	for i, key := range keys {
		var saved *app.WindowState
		if cfg := cfgSvc.Current(); cfg.Window.RememberSize && !cfgSvc.Secondary {
			if st, ok := app.LoadWindowStateFor(key); ok {
				saved = &st
			}
		}
		o := app.OpenWindowOptions{
			Geometry: saved, Restore: restore, StateKey: key,
			Track:   !cfgSvc.Secondary,
			Persist: !cfgSvc.Secondary,
			Root:    key == rootHost,
		}
		// The directory from the command line belongs to the first window only.
		if i == 0 {
			o.Cwd = initialCwd
		}
		if _, err := winSvc.Open(o); err != nil {
			log.Fatalln("could not open a window:", err)
		}
	}
	wapp.Event.OnApplicationEvent(events.Common.ApplicationStarted, func(*application.ApplicationEvent) {
		winSvc.MarkStarted()
		app.ApplyNativeTheme(themeSvc)
		app.ApplyNativeBackground(cfgSvc.Current())
	})
	cfgSvc.OnChange = func() { app.ApplyNativeTheme(themeSvc) }

	stopWatch, err := app.WatchConfig(cfgPath, func() { cfgSvc.Reload() })
	if err != nil {
		log.Println("config watch disabled:", err)
	} else {
		defer stopWatch()
	}

	// A SIGINT/SIGTERM (logout, `kill`, a crashing launcher) quits like closing the window
	// does, so the shutdown sequence still runs: Claude sessions first, then the shells.
	go func() {
		sig := make(chan os.Signal, 1)
		signal.Notify(sig, os.Interrupt, syscall.SIGTERM)
		<-sig
		// A signal is an order. Whatever is being arranged, it does not outrank this.
		restartSvc.Allow()
		wapp.Quit()
	}()

	if err := wapp.Run(); err != nil {
		log.Fatal(err)
	}

	// A restart is "quit, then start again". Doing it here, after everything has shut down
	// and the session has been written, means the new wate finds a tidy house: the socket is
	// gone, the shells are gone, and the saved tabs are the ones that were on screen.
	//
	// A new process rather than syscall.Exec, which looks tidier but is not: exec keeps the
	// calling thread's signal mask, and the Go runtime has most signals blocked on the thread
	// it happens to run on — the replacement came up ignoring SIGTERM, which is a terminal
	// that cannot be closed from a script. Starting a child in its own session has none of
	// that, and --standalone keeps it from trying to hand itself back to the instance that
	// is on its way out.
	if restartSvc.Relaunch() {
		if err := relaunch(); err != nil {
			log.Println("restart:", err)
		}
	}
}

// relaunch starts a fresh wate and lets this one finish.
func relaunch() error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	args := []string{}
	for _, a := range os.Args[1:] {
		if a != "--standalone" && a != "--new-window" {
			args = append(args, a)
		}
	}
	args = append(args, "--standalone")
	cmd := exec.Command(exe, args...)
	cmd.Env = os.Environ()
	cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	slog.Info("restarting", "args", args)
	return cmd.Start()
}
