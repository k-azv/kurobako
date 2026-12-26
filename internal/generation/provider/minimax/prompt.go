package minimax

import (
	"fmt"

	"github.com/k-azv/kurobako/internal/generation"
)

func referenceLabel(input generation.MediaInput, number int) string {
	switch input.Kind {
	case generation.NodeKindImage:
		switch input.Role {
		case "first_frame":
			return "首帧"
		case "last_frame":
			return "尾帧"
		}
		return fmt.Sprintf("<Picture %d>", number)
	case generation.NodeKindVideo:
		return fmt.Sprintf("<Video %d>", number)
	case generation.NodeKindAudio:
		return fmt.Sprintf("<Audio %d>", number)
	default:
		return fmt.Sprintf("<Text %d>", number)
	}
}
