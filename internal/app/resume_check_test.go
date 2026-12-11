package app

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/Gerry3010/wate/internal/agent"
)

func TestAResumeIsWatchedUntilItIsKnownHowItWent(t *testing.T) {
	fast := resumeTiming{Within: 60 * time.Millisecond, Settle: 30 * time.Millisecond, Register: 80 * time.Millisecond, Every: 5 * time.Millisecond}
	cases := []struct {
		name       string
		pid        func(el time.Duration) int
		registered bool
		want       resumeOutcome
	}{
		{"comes up, registers and stays", func(el time.Duration) int { return up(el > 10*time.Millisecond) }, true, resumeUp},
		{"comes up and ends at once", func(el time.Duration) int { return up(el > 10*time.Millisecond && el < 20*time.Millisecond) }, true, resumeDidNotStart},
		{"never comes up", func(time.Duration) int { return 0 }, true, resumeDidNotStart},
		{"comes up but never registers", func(el time.Duration) int { return up(el > 10*time.Millisecond) }, false, resumeUnregistered},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			start := time.Now()
			pid := func(string) int { return c.pid(time.Since(start)) }
			got := watchResume("pane", pid, func(int) bool { return c.registered }, fast)
			if got != c.want {
				t.Fatalf("outcome %d, want %d", got, c.want)
			}
		})
	}
}

func up(b bool) int {
	if b {
		return 42
	}
	return 0
}

// On 4 Dec 2026 one session came back in two panes: a pane it had failed to come up in still
// offered it, beside the pane it had been opened in afterwards.
func TestASessionIsBroughtBackInOnePaneOnly(t *testing.T) {
	a := &AgentService{tracker: agent.NewTracker(), claims: map[string]resumeClaim{}}
	a.tracker.Hook("pane-a", "tab", "SessionStart", []byte(`{"session_id":"running"}`))

	if why := a.BeginResume(ResumeStart{Pane: "pane-b", SessionID: "running"}).Refused; !strings.Contains(why, "running in pane pane-a") {
		t.Fatalf("a session running in another pane was not refused: %q", why)
	}
	if why := a.BeginResume(ResumeStart{Pane: "pane-a", SessionID: "running"}).Refused; why != "" {
		t.Fatalf("its own pane was refused: %q", why)
	}

	if why := a.BeginResume(ResumeStart{Pane: "pane-c", SessionID: "starting"}).Refused; why != "" {
		t.Fatalf("first start refused: %q", why)
	}
	if why := a.BeginResume(ResumeStart{Pane: "pane-d", SessionID: "starting"}).Refused; !strings.Contains(why, "a moment ago") {
		t.Fatalf("a session started in another pane a moment ago was not refused: %q", why)
	}
	if why := a.BeginResume(ResumeStart{Pane: "pane-c", SessionID: "starting", Retry: true}).Refused; why != "" {
		t.Fatalf("a second start in the same pane was refused: %q", why)
	}
	a.releaseResume("starting", "pane-c")
	if why := a.BeginResume(ResumeStart{Pane: "pane-d", SessionID: "starting"}).Refused; why != "" {
		t.Fatalf("a failed start kept its claim: %q", why)
	}
}

// On 11 Dec 2026, after a reboot, two panes saved without a session id were brought back with
// `claude --continue`, and each got the newest conversation in its directory: one running in
// another tab already.
func TestAPaneWithoutASessionIDNeverGetsOneRunningElsewhere(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	const (
		own     = "25de0e32-ae16-416e-9d0e-2add22e9df35"
		running = "b9d853c5-9a49-4d70-b6d8-67ffac2a40e3"
		older   = "0a3c56d1-1111-4b2b-9c9c-5f0e8d2a7b10"
	)
	cwd := "/home/x/Sonstiges"
	dir := filepath.Join(home, ".claude", "projects", "-home-x-Sonstiges")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	for i, id := range []string{older, own, running} {
		p := filepath.Join(dir, id+".jsonl")
		if err := os.WriteFile(p, []byte("{}\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		at := time.Now().Add(time.Duration(i-3) * time.Hour)
		_ = os.Chtimes(p, at, at)
	}
	a := &AgentService{tracker: agent.NewTracker(), claims: map[string]resumeClaim{}}
	a.tracker.Hook("pane-9", "tab", "SessionStart", []byte(`{"session_id":"`+running+`","cwd":"`+cwd+`"}`))

	if v := a.BeginResume(ResumeStart{Pane: "pane-2", Cwd: cwd}); v.SessionID != own || v.Refused != "" {
		t.Fatalf("first pane: %+v, want %s", v, own)
	}
	// The next one is being brought back in pane-2 now.
	if v := a.BeginResume(ResumeStart{Pane: "pane-3", Cwd: cwd}); v.SessionID != older {
		t.Fatalf("second pane: %+v, want %s", v, older)
	}
	if v := a.BeginResume(ResumeStart{Pane: "pane-4", Cwd: cwd}); v.SessionID != "" || !strings.Contains(v.Refused, "no conversation") {
		t.Fatalf("third pane, with every conversation busy: %+v", v)
	}
	if v := a.BeginResume(ResumeStart{Pane: "pane-5"}); v.SessionID != "" || v.Refused == "" {
		t.Fatalf("without a directory: %+v", v)
	}
	// A session in the directory that wate knows no id for may own the newest transcript.
	a.tracker.Observe("pane-7", "tab", true, "/home/x/Other")
	if v := a.BeginResume(ResumeStart{Pane: "pane-6", Cwd: "/home/x/Other"}); v.SessionID != "" || !strings.Contains(v.Refused, "pane-7") {
		t.Fatalf("beside a session without an id: %+v", v)
	}
}
