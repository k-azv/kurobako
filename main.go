package main

import (
	"context"
	_ "embed"
	"os"
	"path/filepath"

	"github.com/egoist/mygo"
	_ "github.com/egoist/mygo/plugins/automation"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/generation/llm"
	"github.com/k-azv/kurobako/internal/generation/provider/minimax"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/undo"
	_ "github.com/k-azv/kurobako/locales"
	"github.com/rs/zerolog/log"
)

//go:embed resources/icon.png
var appIcon []byte

func main() {
	if os.Getenv("KUROBAKO_LOOPBACK_ONLY") == "1" {
		platform.InstallLoopbackGuard()
	}
	if err := platform.ConfigureFileDialogs(); err != nil {
		log.Fatal().Err(err).Msg("configure file dialogs")
	}
	platform.ConfigureWebKitGPU()
	mygo.App.SetName("Kurobako")
	mygo.App.SetVersion("0.1.0")

	if os.Getenv("MYGO_GENERATE") != "" {
		bindServices(&node.Service{}, generation.New(nil, nil, ""), &asset.Service{}, &desktopFiles{}, &project.Service{}, &library.Service{}, &undo.Service{}, nil)
		if err := mygo.App.Run(); err != nil {
			log.Fatal().Err(err).Msg("run app")
		}
		return
	}

	dataDir, err := mygo.App.Path(mygo.PathUserData)
	if err != nil {
		log.Fatal().Err(err).Msg("resolve user data directory")
	}
	app := &desktop{}
	singleInstance, acquired, err := platform.AcquireSingleInstance(dataDir, app.activate)
	if err != nil {
		log.Fatal().Err(err).Msg("acquire single instance")
	}
	if !acquired {
		return
	}
	app.singleInstance = singleInstance
	dbPath := filepath.Join(dataDir, "kurobako.db")
	if err := platform.RebuildDatabaseOnSchemaMismatch(context.Background(), dbPath, appMigrations()); err != nil {
		_ = singleInstance.Close()
		log.Fatal().Err(err).Msg("rebuild database on schema mismatch")
	}
	var modelsDev *llm.ModelsDevCatalog
	serviceOptions := appServiceOptions{
		DataDir:        dataDir,
		DBPath:         dbPath,
		OpenConfigPath: mygo.Shell.OpenPath,
		RegisterRegistry: func(reg *generation.Registry) error {
			var err error
			modelsDev, err = llm.Register(reg, llm.Options{DataDir: dataDir})
			if err != nil {
				return err
			}
			return minimax.Register(reg, minimax.Options{DataDir: dataDir})
		},
	}
	services, err := assembleAppServices(context.Background(), serviceOptions)
	if err != nil {
		_ = singleInstance.Close()
		log.Fatal().Err(err).Msg("assemble app services")
	}
	if modelsDev != nil {
		modelsDev.SetOnRefreshed(func() {
			if err := services.catalog.SyncTextModelBaselines(); err != nil {
				log.Warn().Err(err).Msg("sync text model baselines")
			}
		})
		modelsDev.RefreshAsync(context.Background())
	}
	app.configure(services)

	if err := mygo.App.Run(); err != nil {
		_ = app.shutdown(context.Background())
		log.Fatal().Err(err).Msg("run app")
	}
}
