package generation

import "fmt"

// RegisterMiniMaxMediaDrivers 注册 MiniMax 官方媒体预设模型的执行驱动
func RegisterMiniMaxMediaDrivers(service *Service) error {
	if service == nil {
		return fmt.Errorf("generation: service is required")
	}
	drivers := []struct {
		modelID string
		driver  Driver
	}{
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
	for _, entry := range drivers {
		if err := service.RegisterMediaDriver(presetMiniMax, entry.modelID, entry.driver); err != nil {
			return err
		}
	}
	return nil
}
