package tui

import (
	"context"
	"image/color"
	"os"
	"path/filepath"
	"testing"

	"charm.land/lipgloss/v2"
	"keykit/ink"
)

// The theme switcher's font word "hp" turns on the hp inks, and any other
// word brings the app's own colors back; the board reads it from
// XDG_STATE_HOME on its theme tick.
func TestSkinFollowsThemeState(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("XDG_STATE_HOME", dir)
	if err := os.MkdirAll(filepath.Join(dir, "theme"), 0o755); err != nil {
		t.Fatal(err)
	}
	write := func(name, v string) {
		if err := os.WriteFile(filepath.Join(dir, "theme", name), []byte(v+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	same := func(a, b color.Color) bool {
		r1, g1, b1, a1 := a.RGBA()
		r2, g2, b2, a2 := b.RGBA()
		return r1 == r2 && g1 == g2 && b1 == b2 && a1 == a2
	}
	write("mode", "dark")
	write("font", "modern")
	opts := options()
	opts.FixedTheme, opts.FollowTheme = false, true
	m := New(context.Background(), opts)
	own := m.styles.Text.GetForeground()
	if m.skin != "" || m.styles.Faint.GetItalic() {
		t.Fatal("font modern: want the app's own look")
	}

	write("font", "hp")
	m = send(m, themeTickMsg{})
	if m.skin != "hp" || !same(m.styles.Text.GetForeground(), lipgloss.Color(ink.Text.Dark)) {
		t.Fatalf("font hp: skin %q, text %v", m.skin, m.styles.Text.GetForeground())
	}
	if !m.styles.Faint.GetItalic() {
		t.Fatal("hp faint notes should be italic")
	}

	write("mode", "light")
	m = send(m, themeTickMsg{})
	if m.dark || !same(m.styles.Text.GetForeground(), lipgloss.Color(ink.Text.Light)) {
		t.Fatal("mode light under hp: want the light inks")
	}

	write("mode", "dark")
	write("font", "modern")
	m = send(m, themeTickMsg{})
	if m.skin != "" || !m.dark || !same(m.styles.Text.GetForeground(), own) || m.styles.Faint.GetItalic() {
		t.Fatal("font modern: want the app's own look back")
	}
}
