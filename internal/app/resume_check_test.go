package app

import (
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

	if why := a.BeginResume(ResumeStart{Pane: "pane-b", SessionID: "running"}); !strings.Contains(why, "running in pane pane-a") {
		t.Fatalf("a session running in another pane was not refused: %q", why)
	}
	if why := a.BeginResume(ResumeStart{Pane: "pane-a", SessionID: "running"}); why != "" {
		t.Fatalf("its own pane was refused: %q", why)
	}

	if why := a.BeginResume(ResumeStart{Pane: "pane-c", SessionID: "starting"}); why != "" {
		t.Fatalf("first start refused: %q", why)
	}
	if why := a.BeginResume(ResumeStart{Pane: "pane-d", SessionID: "starting"}); !strings.Contains(why, "a moment ago") {
		t.Fatalf("a session started in another pane a moment ago was not refused: %q", why)
	}
	if why := a.BeginResume(ResumeStart{Pane: "pane-c", SessionID: "starting", Retry: true}); why != "" {
		t.Fatalf("a second start in the same pane was refused: %q", why)
	}
	a.releaseResume("starting", "pane-c")
	if why := a.BeginResume(ResumeStart{Pane: "pane-d", SessionID: "starting"}); why != "" {
		t.Fatalf("a failed start kept its claim: %q", why)
	}

	// No session id (claude --continue): nothing to check against.
	if why := a.BeginResume(ResumeStart{Pane: "pane-e"}); why != "" {
		t.Fatalf("a start without a session id was refused: %q", why)
	}
}
