package tui

import (
	"image/color"

	"charm.land/bubbles/v2/help"
	"charm.land/lipgloss/v2"
	"keykit/ink"
)

// Styles are the board's colors, taken from the app's own stylesheet
// (public/styles.css) in its light and dark forms.
type Styles struct {
	Text, Muted, Faint          lipgloss.Style
	Title, TitleDone            lipgloss.Style
	Accent, Danger, Warn, OK    lipgloss.Style
	Info, Claude                lipgloss.Style
	Tile, TileActive, TileAlert lipgloss.Style
	Column, ColumnFocused       lipgloss.Style
	Card, CardSelected          lipgloss.Style
	Pane                        lipgloss.Style
	StatusBar, Error, Banner    lipgloss.Style
	border, accent              color.Color
}

// palette is the board's colors by role.
type palette struct {
	text, muted, faint, border, surface, accent, accentText color.Color
	claude, danger, warn, ok, info                          color.Color
}

// ownColors is the app's own palette, from public/styles.css.
func ownColors(dark bool) palette {
	ld := lipgloss.LightDark(dark)
	c := func(light, darkHex string) color.Color { return ld(lipgloss.Color(light), lipgloss.Color(darkHex)) }
	return palette{
		text:       c("#1c1c1a", "#ecebe6"),
		muted:      c("#6a6a64", "#a3a29b"),
		faint:      c("#9a9a93", "#75746e"),
		border:     c("#c9c9c2", "#42423d"),
		surface:    c("#e2e2dd", "#2a2a27"),
		accent:     c("#5b5bd6", "#8b8bf0"),
		accentText: c("#ffffff", "#141414"),
		claude:     c("#c96442", "#e08a68"),
		danger:     c("#c9372c", "#f0776c"),
		warn:       c("#a96500", "#e2a64a"),
		ok:         c("#2b8a57", "#5cc28a"),
		info:       c("#2f6fd6", "#79a6f2"),
	}
}

// marauder is the owner's `theme hp` skin, in the shared hp inks
// (keykit/ink): iron-gall ink on parchment (light) or parchment ink on night
// (dark). What sits on the accent (the active tile, the banner) is drawn in
// the page's own ink.
func marauder(dark bool) palette {
	c := func(i ink.Ink) color.Color {
		if dark {
			return lipgloss.Color(i.Dark)
		}
		return lipgloss.Color(i.Light)
	}
	return palette{
		text: c(ink.Text), muted: c(ink.Subtle), faint: c(ink.Faint), border: c(ink.Line),
		surface: c(ink.Sel), accent: c(ink.Gold), accentText: c(ink.Page),
		claude: c(ink.Plum), danger: c(ink.Crimson), warn: c(ink.Amber), ok: c(ink.Emerald), info: c(ink.Sapphire),
	}
}

// newStyles builds the board's styles for the background and the skin
// ("hp" for the Harry Potter theme, "" for the app's own look).
func newStyles(dark bool, skin string) Styles {
	p := ownColors(dark)
	if skin == "hp" {
		p = marauder(dark)
	}
	var (
		text, muted, faint, border, surface = p.text, p.muted, p.faint, p.border, p.surface
		accent, accentText, claude          = p.accent, p.accentText, p.claude
		danger, warn, ok, info              = p.danger, p.warn, p.ok, p.info
	)
	fg := func(col color.Color) lipgloss.Style { return lipgloss.NewStyle().Foreground(col) }
	box := lipgloss.NewStyle().Border(lipgloss.RoundedBorder()).Padding(0, 1)
	st := Styles{
		Text: fg(text), Muted: fg(muted), Faint: fg(faint),
		Title: fg(text).Bold(true), TitleDone: fg(faint),
		Accent: fg(accent), Danger: fg(danger), Warn: fg(warn), OK: fg(ok), Info: fg(info), Claude: fg(claude),
		Tile:          fg(muted).Padding(0, 1),
		TileActive:    lipgloss.NewStyle().Foreground(accentText).Background(accent).Bold(true).Padding(0, 1),
		TileAlert:     fg(danger).Padding(0, 1),
		Column:        box.BorderForeground(border),
		ColumnFocused: box.BorderForeground(accent),
		Card:          lipgloss.NewStyle(),
		CardSelected:  lipgloss.NewStyle().Background(surface),
		Pane:          box.BorderForeground(accent),
		StatusBar:     fg(muted),
		Error:         fg(danger),
		Banner:        lipgloss.NewStyle().Foreground(accentText).Background(warn).Padding(0, 1),
		border:        border, accent: accent,
	}
	if skin == "hp" {
		// faint notes in the terminal's cursive italic: the margin notes
		st.Faint = st.Faint.Italic(true)
	}
	return st
}

// helpStyles are the key help's colors: bubbles' own, or under hp the keys in
// gold and their descriptions in the faint ink.
func helpStyles(dark bool, skin string) help.Styles {
	h := help.DefaultStyles(dark)
	if skin != "hp" {
		return h
	}
	p := marauder(dark)
	key := lipgloss.NewStyle().Foreground(p.accent)
	desc := lipgloss.NewStyle().Foreground(p.faint).Italic(true)
	sep := lipgloss.NewStyle().Foreground(p.faint)
	h.ShortKey, h.FullKey = key, key
	h.ShortDesc, h.FullDesc = desc, desc
	h.ShortSeparator, h.FullSeparator, h.Ellipsis = sep, sep, sep
	return h
}
