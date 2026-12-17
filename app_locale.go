package main

import (
	"context"
	"slices"
	"sync"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/i18n"
	"github.com/k-azv/kurobako/internal/platform"
)

const CodeLocaleUnsupported = "locale_unsupported"

type LocaleOption struct {
	Tag     string `json:"tag"`
	Autonym string `json:"autonym"`
}

type LocaleSettings struct {
	ChosenLocale     string         `json:"chosen_locale"`
	EffectiveLocale  string         `json:"effective_locale"`
	SupportedLocales []LocaleOption `json:"supported_locales"`
}

type localeBackend interface {
	Languages() []string
	ChosenLocale() string
	Locale() string
	SetLocale(tag string)
}

type mygoLocaleBackend struct{}

func (mygoLocaleBackend) Languages() []string  { return mygo.App.Languages() }
func (mygoLocaleBackend) ChosenLocale() string { return mygo.App.ChosenLocale() }
func (mygoLocaleBackend) Locale() string       { return mygo.App.Locale() }
func (mygoLocaleBackend) SetLocale(tag string) { mygo.App.SetLocale(tag) }

type appAPI struct {
	mu      sync.Mutex
	locales localeBackend
}

func newAppAPI(locales localeBackend) *appAPI {
	if locales == nil {
		locales = mygoLocaleBackend{}
	}
	return &appAPI{locales: locales}
}

func (api *appAPI) GetLocaleSettings(ctx context.Context) (LocaleSettings, error) {
	if err := ctx.Err(); err != nil {
		return LocaleSettings{}, wireError(err)
	}
	api.mu.Lock()
	defer api.mu.Unlock()
	return api.snapshot(), nil
}

func (api *appAPI) SetLocale(ctx context.Context, tag string) (LocaleSettings, error) {
	if err := ctx.Err(); err != nil {
		return LocaleSettings{}, wireError(err)
	}
	api.mu.Lock()
	defer api.mu.Unlock()
	supported := api.locales.Languages()
	if tag != "" && !slices.Contains(supported, tag) {
		return LocaleSettings{}, wireError(
			platform.NewAppError(CodeLocaleUnsupported, map[string]string{"tag": tag}),
		)
	}
	api.locales.SetLocale(tag)
	return api.snapshot(), nil
}

func (api *appAPI) snapshot() LocaleSettings {
	// ChosenLocale 经主线程 FIFO 屏障，确保前置 SetLocale 的写盘、菜单重建与事件入队完成后再读 Locale
	chosen := api.locales.ChosenLocale()
	effective := api.locales.Locale()
	langs := api.locales.Languages()
	options := make([]LocaleOption, 0, len(langs))
	for _, tag := range langs {
		autonym := i18n.Autonym(tag)
		if autonym == "" {
			autonym = tag
		}
		options = append(options, LocaleOption{Tag: tag, Autonym: autonym})
	}
	return LocaleSettings{
		ChosenLocale:     chosen,
		EffectiveLocale:  effective,
		SupportedLocales: options,
	}
}
