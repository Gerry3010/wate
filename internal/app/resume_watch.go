package app

import (
	"encoding/json"
	"log/slog"
	"time"

	"github.com/Gerry3010/wate/internal/agent"
)

// ResumeStart is what the frontend tells the backend just before it brings a Claude Code
// session back in a pane, whichever way that was asked for: the pane's Resume block, "Reopen
// N agents?", or the root agent.
type ResumeStart struct {
	Pane      string `json:"pane"`
	SessionID string `json:"session_id"`
	Title     string `json:"title"`
	Cwd       string `json:"cwd"`
	Tab       string `json:"tab"`
	// Retry marks wate's own second start of a session that came up unregistered.
	Retry bool `json:"retry"`
}

// resumeClaimHold is how long a session started in one pane is kept from being started in
// another while nothing shows it running yet. Claude takes a second or two to show up; after a
// failed start the claim is given back at once.
const resumeClaimHold = 2 * time.Minute

type resumeClaim struct {
	pane string
	at   time.Time
}

// resumeTiming is how a resume is watched: Claude has to show up within Within, still be there
// Settle after it did, and have registered itself (~/.claude/sessions/<pid>.json) within
// Register after it showed up. Each pane is looked at every Every.
type resumeTiming struct{ Within, Settle, Register, Every time.Duration }

// Claude Code writes its record a second or two after it starts.
var resumeChecks = resumeTiming{Within: 30 * time.Second, Settle: 8 * time.Second, Register: 20 * time.Second, Every: time.Second}

type resumeOutcome int

const (
	resumeUp resumeOutcome = iota
	// resumeDidNotStart: Claude never came up in time, or came up and ended at once.
	resumeDidNotStart
	// resumeUnregistered: Claude runs but never wrote its record, so Claude Code's own
	// SendMessage and ListAgents cannot find it, and wate cannot tell whether it sits at its
	// prompt (Remote Control, restart rounds).
	resumeUnregistered
)

// watchResume follows a pane a resume was typed into until it can tell how it went. Typing a
// command is no proof that anything started: on 26 Nov 2026 one of 35 sessions never came up,
// and on 4 Dec all 29 that came back after a reboot ran without ever registering.
func watchResume(pane string, claudePid func(pane string) int, registered func(pid int) bool, t resumeTiming) resumeOutcome {
	start := time.Now()
	var seen time.Time
	for {
		now := time.Now()
		pid := claudePid(pane)
		switch {
		case pid != 0 && seen.IsZero():
			seen = now
		case pid == 0 && !seen.IsZero():
			// It came up and is gone again.
			return resumeDidNotStart
		case pid == 0 && now.Sub(start) >= t.Within:
			return resumeDidNotStart
		case pid != 0 && now.Sub(seen) >= t.Settle && registered(pid):
			return resumeUp
		case pid != 0 && now.Sub(seen) >= t.Register:
			return resumeUnregistered
		}
		time.Sleep(t.Every)
	}
}

// watchResume watches one resume and deals with how it went.
func (c *CtlService) watchResume(r ResumeStart) {
	agents := c.agents()
	if agents == nil {
		return
	}
	registered := func(pid int) bool {
		_, err := agent.ReadProcState(homeDir(), pid)
		return err == nil
	}
	switch watchResume(r.Pane, agents.ClaudePid, registered, resumeChecks) {
	case resumeUp:
		if r.Retry {
			slog.Info("resume: registered on the second start", "pane", r.Pane, "session", r.SessionID)
		}
	case resumeDidNotStart:
		agents.releaseResume(r.SessionID, r.Pane)
		c.resumeFailed(r)
	case resumeUnregistered:
		c.resumeUnregistered(r)
	}
}

func (c *CtlService) agents() *AgentService {
	if c.Root == nil {
		return nil
	}
	return c.Root.agents
}

// resumeFailed puts a session's Resume block back in its pane and says so in the bell.
func (c *CtlService) resumeFailed(r ResumeStart) {
	slog.Warn("resume: Claude did not come up", "pane", r.Pane, "session", r.SessionID)
	data, _ := json.Marshal(r)
	if w := c.target(r.Pane, ""); w != nil {
		if _, err := c.bridge.ask(w, "reoffer", r.Pane, string(data)); err != nil {
			slog.Debug("resume: could not offer the session again", "pane", r.Pane, "err", err)
		}
	}
	c.resumeNotice(r, "A session did not come back",
		"Claude did not start, or ended at once. Its Resume block is back in the pane.")
}

// resumeUnregistered starts a session once more that came back without registering. It came
// back moments ago and waits at an empty prompt, so ending it and starting it again costs
// nothing, and every session started later on 4 Dec registered at once. A second start that
// does not register either means something else is wrong (Claude Code may keep its records
// elsewhere by now): then wate stops trying for this run and only says so.
func (c *CtlService) resumeUnregistered(r ResumeStart) {
	slog.Warn("resume: Claude came up without registering", "pane", r.Pane, "session", r.SessionID, "retry", r.Retry)
	if r.Retry {
		c.registryDoubt.Store(true)
	}
	if r.Retry || c.registryDoubt.Load() {
		c.unregisteredNotice(r)
		return
	}
	agents := c.agents()
	if s, ok := agents.forPane(r.Pane); ok && s.Phase == agent.PhaseWorking {
		// Somebody gave it work in the meantime; it is theirs now.
		c.unregisteredNotice(r)
		return
	}
	if in, err := c.askPane(r.Pane, "claude-input", map[string]any{}); err != nil || in != "empty" {
		c.unregisteredNotice(r)
		return
	}
	pid := agents.ClaudePid(r.Pane)
	if pid == 0 {
		return
	}
	if _, left := agent.StopProcesses([]int{pid}, 10*time.Second); left > 0 {
		c.unregisteredNotice(r)
		return
	}
	r.Retry = true
	data, _ := json.Marshal(r)
	if _, err := c.bridge.ask(c.target(r.Pane, ""), "resume-in", r.Pane, string(data)); err != nil {
		slog.Warn("resume: could not start the session again", "pane", r.Pane, "err", err)
		agents.releaseResume(r.SessionID, r.Pane)
		c.resumeFailed(r)
	}
}

func (c *CtlService) unregisteredNotice(r ResumeStart) {
	c.resumeNotice(r, "A session is not registered",
		"Claude Code runs but did not register it, so other sessions cannot message it and Remote Control cannot be switched on. Restarting it fixes that.")
}

func (c *CtlService) resumeNotice(r ResumeStart, title, body string) {
	if c.Notices == nil {
		return
	}
	where := ""
	if r.Tab != "" {
		where = " in tab " + r.Tab
	}
	c.Notices.post(Notice{
		Kind: "wate", Key: "wate:resume:" + r.Pane, Pane: r.Pane,
		Title: title,
		Body:  firstNonEmpty(r.Title, r.SessionID) + where + ": " + body,
	})
}
