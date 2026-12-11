package agent

import (
	"testing"
	"time"
)

const (
	idMail  = "25de0e32-ae16-416e-9d0e-2add22e9df35"
	idOther = "b9d853c5-9a49-4d70-b6d8-67ffac2a40e3"
)

func paneSession(tr *Tracker, pane string) Session {
	for _, s := range tr.List() {
		if s.PaneID == pane {
			return s
		}
	}
	return Session{}
}

// On 11 Dec 2026 a pane whose session no hook reached was saved without an id, and bringing it
// back guessed. Its transcript, which Claude Code names after the session, says which it is.
func TestASessionNoHookReachesIsKnownByItsTranscript(t *testing.T) {
	home := t.TempDir()
	dir := project(t, home, "/w")
	tr := NewTracker()
	tick := clock(tr)
	var changes []Session
	tr.OnChange = func(s Session) { changes = append(changes, s) }
	tr.Observe("p1", "t1", true, "/w")
	own := session(t, dir, idMail, "read my mail", 100, tr.now().Add(time.Second))
	tick(transcriptRetry)
	tr.RefreshContexts(home, 0)
	if s := paneSession(tr, "p1"); s.SessionID != idMail || s.TranscriptPath != own {
		t.Fatalf("not known by its transcript: %+v", s)
	}
	if last := changes[len(changes)-1]; last.SessionID != idMail {
		t.Fatalf("the id was not handed on: %+v", last)
	}
	// A hook naming that transcript for another pane takes the guess back, and the id with it.
	tr.Hook("p2", "t1", "SessionStart", []byte(`{"session_id":"`+idMail+`","cwd":"/w","transcript_path":"`+own+`"}`))
	if s := paneSession(tr, "p1"); s.SessionID != "" || s.TranscriptPath != "" {
		t.Fatalf("kept an id that is another pane's: %+v", s)
	}
	// A transcript not named like a session names none.
	tr.Observe("p3", "t1", true, "/v")
	notes := session(t, project(t, home, "/v"), "notes", "a note", 100, tr.now().Add(time.Second))
	tick(transcriptRetry)
	tr.RefreshContexts(home, 0)
	if s := paneSession(tr, "p3"); s.TranscriptPath != notes || s.SessionID != "" {
		t.Fatalf("an id from a file not named after a session: %+v", s)
	}
}

func TestASessionWateResumesIsKnownByTheIDItWasStartedWith(t *testing.T) {
	home := t.TempDir()
	dir := project(t, home, "/w")
	tr := NewTracker()
	tick := clock(tr)
	// Written long before: a guess would never take it, and the session need not say anything.
	path := session(t, dir, idMail, "read my mail", 100, tr.now().Add(-time.Hour))
	tr.Expect("p1", idMail)
	tick(2 * time.Second)
	tr.Observe("p1", "t1", true, "/w")
	if s := paneSession(tr, "p1"); s.SessionID != idMail {
		t.Fatalf("started by id, yet: %+v", s)
	}
	tick(transcriptRetry)
	tr.RefreshContexts(home, 0)
	if s := paneSession(tr, "p1"); s.TranscriptPath != path || s.Title != "read my mail" || s.SessionID != idMail {
		t.Fatalf("its transcript was not found by id: %+v", s)
	}
	// A hook's word replaces wate's.
	tr.Hook("p1", "t1", "SessionStart", []byte(`{"session_id":"`+idOther+`"}`))
	if s := paneSession(tr, "p1"); s.SessionID != idOther {
		t.Fatalf("the hook's id did not win: %+v", s)
	}
	// The word is for the next session in that pane, and only for a while.
	tr.Expect("p2", idOther)
	tick(expectHold)
	tr.Observe("p2", "t1", true, "/w")
	if s := paneSession(tr, "p2"); s.SessionID != "" {
		t.Fatalf("an old expectation named a later session: %+v", s)
	}
}

func TestNewestSessionLeavesOutTheBusyOnes(t *testing.T) {
	home := t.TempDir()
	dir := project(t, home, "/w")
	session(t, dir, idMail, "older", 1, fixedTime(1))
	session(t, dir, idOther, "newer", 1, fixedTime(2))
	session(t, dir, "notes", "not a session", 1, fixedTime(3))
	if got := NewestSession(home, "/w", nil); got != idOther {
		t.Fatalf("newest: %q", got)
	}
	if got := NewestSession(home, "/w", map[string]bool{idOther: true}); got != idMail {
		t.Fatalf("with the newest busy: %q", got)
	}
	if got := NewestSession(home, "/w", map[string]bool{idOther: true, idMail: true}); got != "" {
		t.Fatalf("with all busy: %q", got)
	}
	if got := NewestSession(home, "", nil); got != "" {
		t.Fatalf("without a directory: %q", got)
	}
}
