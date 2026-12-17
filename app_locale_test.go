package main

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"

	"github.com/k-azv/kurobako/internal/platform"
)

type fakeLocaleBackend struct {
	languages       []string
	systemEffective string
	chosen          string
	effective       string
	calls           []string
	setTags         []string
	panicOnSet      bool
}

func (f *fakeLocaleBackend) Languages() []string {
	f.calls = append(f.calls, "Languages")
	return f.languages
}

func (f *fakeLocaleBackend) ChosenLocale() string {
	f.calls = append(f.calls, "ChosenLocale")
	return f.chosen
}

func (f *fakeLocaleBackend) Locale() string {
	f.calls = append(f.calls, "Locale")
	return f.effective
}

func (f *fakeLocaleBackend) SetLocale(tag string) {
	f.calls = append(f.calls, "SetLocale:"+tag)
	if f.panicOnSet {
		panic("SetLocale must not be called for unsupported tags")
	}
	f.setTags = append(f.setTags, tag)
	f.chosen = tag
	if tag == "" {
		f.effective = f.systemEffective
		if f.effective == "" {
			f.effective = "en"
		}
		return
	}
	f.effective = tag
}

func TestGetLocaleSettingsReportsChosenEffectiveAndAutonyms(t *testing.T) {
	t.Parallel()

	backend := &fakeLocaleBackend{
		languages:       []string{"en", "zh-Hans", "zh-Hant", "ja", "qaa"},
		systemEffective: "en",
		chosen:          "",
		effective:       "en",
	}
	settings, err := newAppAPI(backend).GetLocaleSettings(context.Background())
	if err != nil {
		t.Fatalf("GetLocaleSettings: %v", err)
	}
	wantOptions := []LocaleOption{
		{Tag: "en", Autonym: "English"},
		{Tag: "zh-Hans", Autonym: "简体中文"},
		{Tag: "zh-Hant", Autonym: "繁體中文"},
		{Tag: "ja", Autonym: "日本語"},
		{Tag: "qaa", Autonym: "qaa"},
	}
	if settings.ChosenLocale != "" || settings.EffectiveLocale != "en" {
		t.Fatalf("settings locale = (%q, %q), want (\"\", \"en\")", settings.ChosenLocale, settings.EffectiveLocale)
	}
	if !slices.Equal(settings.SupportedLocales, wantOptions) {
		t.Fatalf("supported locales = %+v, want %+v", settings.SupportedLocales, wantOptions)
	}

	backend.chosen = "zh-Hans"
	backend.effective = "zh-Hans"
	settings, err = newAppAPI(backend).GetLocaleSettings(context.Background())
	if err != nil {
		t.Fatalf("GetLocaleSettings explicit: %v", err)
	}
	if settings.ChosenLocale != "zh-Hans" || settings.EffectiveLocale != "zh-Hans" {
		t.Fatalf("explicit locale = (%q, %q), want (\"zh-Hans\", \"zh-Hans\")", settings.ChosenLocale, settings.EffectiveLocale)
	}
}

func TestSetLocaleAllowsSystemAndSupportedTags(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		name          string
		tag           string
		wantChosen    string
		wantEffective string
	}{
		{name: "follow system", tag: "", wantChosen: "", wantEffective: "en"},
		{name: "en", tag: "en", wantChosen: "en", wantEffective: "en"},
		{name: "zh-Hans", tag: "zh-Hans", wantChosen: "zh-Hans", wantEffective: "zh-Hans"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			backend := &fakeLocaleBackend{
				languages:       []string{"en", "zh-Hans"},
				systemEffective: "en",
				chosen:          "zh-Hans",
				effective:       "zh-Hans",
			}
			settings, err := newAppAPI(backend).SetLocale(context.Background(), tc.tag)
			if err != nil {
				t.Fatalf("SetLocale(%q): %v", tc.tag, err)
			}
			if settings.ChosenLocale != tc.wantChosen || settings.EffectiveLocale != tc.wantEffective {
				t.Fatalf("settings = (%q, %q), want (%q, %q)", settings.ChosenLocale, settings.EffectiveLocale, tc.wantChosen, tc.wantEffective)
			}
			if !slices.Equal(backend.setTags, []string{tc.tag}) {
				t.Fatalf("backend SetLocale calls = %q, want [%q]", backend.setTags, tc.tag)
			}
			setIndex := slices.Index(backend.calls, "SetLocale:"+tc.tag)
			chosenIndex := slices.Index(backend.calls, "ChosenLocale")
			localeIndex := slices.Index(backend.calls, "Locale")
			if setIndex < 0 || chosenIndex < setIndex || localeIndex < chosenIndex {
				t.Fatalf("backend call order = %q, want SetLocale -> ChosenLocale -> Locale", backend.calls)
			}
		})
	}
}

func TestSetLocaleRejectsUnsupportedTagsWithoutCallingBackend(t *testing.T) {
	t.Parallel()

	for _, tag := range []string{"fr", "zh-CN", "en-XA", " ", "not a tag", "EN", "en-US"} {
		t.Run(tag, func(t *testing.T) {
			t.Parallel()
			backend := &fakeLocaleBackend{
				languages:  []string{"en", "zh-Hans"},
				chosen:     "zh-Hans",
				effective:  "zh-Hans",
				panicOnSet: true,
			}
			_, err := newAppAPI(backend).SetLocale(context.Background(), tag)
			if err == nil {
				t.Fatalf("SetLocale(%q) succeeded, want unsupported locale error", tag)
			}
			var appErr *platform.AppError
			if !errors.As(err, &appErr) {
				t.Fatalf("SetLocale(%q) error = %T, want *platform.AppError", tag, err)
			}
			if appErr.Code != CodeLocaleUnsupported || appErr.Params["tag"] != tag {
				t.Fatalf("AppError = %+v, want code %q tag %q", appErr, CodeLocaleUnsupported, tag)
			}
			const prefix = "kurobako_err:"
			if !strings.HasPrefix(err.Error(), prefix) {
				t.Fatalf("encoded error = %q, want prefix %q", err.Error(), prefix)
			}
			var payload struct {
				Code   string            `json:"code"`
				Params map[string]string `json:"params"`
			}
			if decodeErr := json.Unmarshal([]byte(strings.TrimPrefix(err.Error(), prefix)), &payload); decodeErr != nil {
				t.Fatalf("decode encoded error: %v", decodeErr)
			}
			if payload.Code != CodeLocaleUnsupported || payload.Params["tag"] != tag {
				t.Fatalf("encoded payload = %+v, want code %q tag %q", payload, CodeLocaleUnsupported, tag)
			}
			if len(backend.setTags) != 0 {
				t.Fatalf("backend SetLocale called with %q for rejected tag %q", backend.setTags, tag)
			}
			if !slices.Equal(backend.calls, []string{"Languages"}) {
				t.Fatalf("backend calls = %q, want only Languages validation", backend.calls)
			}
		})
	}
}

// serial: 修改 MyGo.App 进程级全局菜单状态，不与并行测试共用
func TestRefreshLocaleMenusWithoutTrayDoesNotPanic(t *testing.T) {
	a := &desktop{}
	a.refreshLocaleMenus()
}
