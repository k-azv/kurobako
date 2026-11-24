package generation

import "fmt"

// RegisterMiniMaxMediaDrivers 注册 MiniMax 官方媒体预设模型的执行驱动
func RegisterMiniMaxMediaDrivers(service *Service) error {
	if service == nil {
		return fmt.Errorf("generation: service is required")
	}
	drivers := miniMaxMediaDriverRegistrations()
	if err := validateMiniMaxMediaDriverRegistrations(drivers); err != nil {
		return err
	}
	for _, entry := range drivers {
		if err := service.RegisterMediaDriver(PresetMiniMax, entry.modelID, entry.driver); err != nil {
			return err
		}
	}
	return nil
}

type mediaDriverRegistration struct {
	modelID string
	driver  Driver
}

func miniMaxMediaDriverRegistrations() []mediaDriverRegistration {
	return []mediaDriverRegistration{
		{"image-01", miniMaxV1ImageDriver{}},
		{"image-01-live", miniMaxV1ImageDriver{}},
		{"MiniMax-H3-Image", miniMaxH3ImageDriver{}},
		{"speech-2.8-turbo", miniMaxTTSDriver{}},
		{"speech-2.8-hd", miniMaxTTSDriver{}},
		{"speech-2.6-turbo", miniMaxTTSDriver{}},
		{"speech-2.6-hd", miniMaxTTSDriver{}},
		{"speech-02-turbo", miniMaxTTSDriver{}},
		{"speech-02-hd", miniMaxTTSDriver{}},
		{"music-3.0", miniMaxMusicDriver{}},
		{"music-2.6", miniMaxMusicDriver{}},
		{"music-2.5", miniMaxMusicDriver{}},
		{"music-2.0", miniMaxMusicDriver{}},
		{"MiniMax-Hailuo-02", miniMaxV1VideoDriver{}},
		{"MiniMax-Hailuo-2.3", miniMaxV1VideoDriver{}},
		{"MiniMax-Hailuo-2.3-Fast", miniMaxV1VideoDriver{}},
		{"MiniMax-H3", miniMaxH3VideoDriver{}},
		{"MiniMax-H3-Max", miniMaxH3VideoDriver{}},
		{"MiniMax-H3-Lite", miniMaxH3VideoDriver{}},
		{"MiniMax-H3-Highspeed", miniMaxH3VideoDriver{}},
	}
}

func validateMiniMaxMediaDriverRegistrations(drivers []mediaDriverRegistration) error {
	want := MiniMaxMediaModelIDs()
	registered := make(map[string]struct{}, len(drivers))
	for _, entry := range drivers {
		if _, exists := registered[entry.modelID]; exists {
			return fmt.Errorf("generation: duplicate MiniMax media driver %q", entry.modelID)
		}
		registered[entry.modelID] = struct{}{}
	}
	wantSet := make(map[string]struct{}, len(want))
	for _, modelID := range want {
		wantSet[modelID] = struct{}{}
	}
	missing := []string{}
	for _, modelID := range want {
		if _, exists := registered[modelID]; !exists {
			missing = append(missing, modelID)
		}
	}
	extra := []string{}
	for _, entry := range drivers {
		if _, exists := wantSet[entry.modelID]; !exists {
			extra = append(extra, entry.modelID)
		}
	}
	if len(drivers) != len(want) || len(missing) != 0 || len(extra) != 0 {
		return fmt.Errorf(
			"generation: MiniMax media driver manifest mismatch: %d drivers for %d preset models (missing=%v extra=%v)",
			len(drivers), len(want), missing, extra,
		)
	}
	return nil
}
