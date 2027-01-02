package resources

import _ "embed"

// AppIcon embeds the application icon for packages outside the repository root.
//
//go:embed icon.png
var AppIcon []byte
