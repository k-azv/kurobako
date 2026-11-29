package main

import (
	"context"
	_ "embed"
	"log"
	"os"
	"path/filepath"

	"github.com/egoist/mygo"
	_ "github.com/egoist/mygo/plugins/automation"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
)

//go:embed resources/icon.png
var appIcon []byte

func main() {
	if os.Getenv("KUROBAKO_LOOPBACK_ONLY") == "1" {
		platform.InstallLoopbackGuard()
	}
	if err := platform.ConfigureFileDialogs(); err != nil {
		log.Fatal(err)
	}
	platform.ConfigureWebKitGPU()
	mygo.App.SetName("Kurobako")
	mygo.App.SetVersion("0.1.0")

	if os.Getenv("MYGO_GENERATE") != "" {
		bindServices(&node.Service{}, generation.New(nil, nil, ""), &asset.Service{}, &desktopFiles{}, &project.Service{}, &library.Service{})
		if err := mygo.App.Run(); err != nil {
			log.Fatal(err)
		}
		return
	}

	dataDir, err := mygo.App.Path(mygo.PathUserData)
	if err != nil {
		log.Fatal(err)
	}
	app := &desktop{}
	singleInstance, acquired, err := platform.AcquireSingleInstance(dataDir, app.activate)
	if err != nil {
		log.Fatal(err)
	}
	if !acquired {
		return
	}
	app.singleInstance = singleInstance
	dbPath := filepath.Join(dataDir, "kurobako.db")
	if err := platform.RebuildDatabaseOnSchemaMismatch(context.Background(), dbPath, appMigrations()); err != nil {
		_ = singleInstance.Close()
		log.Fatal(err)
	}
	serviceOptions := appServiceOptions{
		DataDir: dataDir,
		DBPath:  dbPath,
		RegisterDrivers: func(catalog *generation.Service) error {
			if err := generation.RegisterTextDrivers(catalog); err != nil {
				return err
			}
			return generation.RegisterMiniMaxMediaDrivers(catalog)
		},
	}
	if os.Getenv(e2eDriverEnv) == "loopback" {
		serviceOptions.RegisterDrivers = registerE2ELoopbackDrivers
	}
	services, err := assembleAppServices(context.Background(), serviceOptions)
	if err != nil {
		_ = singleInstance.Close()
		log.Fatal(err)
	}
	app.configure(services)

	if err := mygo.App.Run(); err != nil {
		_ = app.shutdown(context.Background())
		log.Fatal(err)
	}
}
