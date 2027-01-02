package main

import (
	"context"
	"os"

	"github.com/k-azv/kurobako/internal/cli"
)

const appName = "Kurobako"

var version = "dev"

func main() {
	args := os.Args[1:]
	if handled, code := handlePlatformArgs(args); handled {
		os.Exit(code)
	}
	os.Exit(cli.Run(context.Background(), args, cli.Options{
		AppName: appName,
		Version: version,
	}))
}
