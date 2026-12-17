package node

import (
	"math"
	"slices"
	"strconv"
	"strings"

	"github.com/k-azv/kurobako/internal/generation"
)

func autoSnapParamsForMode(
	caps generation.Capabilities,
	mode generation.ModeSpec,
	params map[string]string,
	changedKeys map[string]bool,
	modeChanged bool,
) map[string]string {
	next := cloneStringMap(params)
	for _, parameter := range caps.Parameters {
		override, hasOverride := mode.ParamOverrides[parameter.Key]
		if hasOverride && override.Hidden {
			delete(next, parameter.Key)
			continue
		}
		if hasOverride && override.Locked {
			if override.Default != "" {
				next[parameter.Key] = override.Default
			} else {
				delete(next, parameter.Key)
			}
			continue
		}
		if !modeChanged {
			continue
		}
		current := strings.TrimSpace(next[parameter.Key])
		if current == "" {
			continue
		}
		options := paramBaseOptions(parameter, mode)
		valid := slices.ContainsFunc(options, func(option generation.ParamOption) bool {
			return option.Value == current
		})
		if !valid && parameter.Kind == generation.ParamKindToggle && (current == "true" || current == "false") {
			valid = true
		}
		if !valid && parameter.AllowCustomValue {
			valid = true
		}
		if valid {
			continue
		}
		defaultValue := paramDefaultValue(parameter, mode)
		if defaultValue != "" {
			next[parameter.Key] = defaultValue
		} else {
			delete(next, parameter.Key)
		}
	}

	snappedKeys := map[string]bool{}
	maxRounds := len(caps.Constraints) + 1
	if maxRounds < 1 {
		maxRounds = 1
	}
	for round := 0; round < maxRounds; round++ {
		changed := false
		for _, parameter := range caps.Parameters {
			key := parameter.Key
			override, hasOverride := mode.ParamOverrides[key]
			if hasOverride && (override.Hidden || override.Locked) {
				continue
			}
			matched := make([]generation.ParamConstraint, 0, len(caps.Constraints))
			for _, constraint := range caps.Constraints {
				if constraint.TargetParam != key {
					continue
				}
				if len(constraint.ModeIDs) > 0 && !slices.Contains(constraint.ModeIDs, mode.ID) {
					continue
				}
				if constraint.Severity == "warning" || constraint.Disabled || len(constraint.AllowedValues) == 0 {
					continue
				}
				whenValue := generation.EffectiveSchemaParamValue(caps, mode, next, constraint.WhenParam)
				if !slices.Contains(constraint.WhenValues, whenValue) {
					continue
				}
				matched = append(matched, constraint)
			}
			if len(matched) == 0 {
				continue
			}
			triggered := modeChanged
			if !triggered {
				for _, constraint := range matched {
					if changedKeys[constraint.WhenParam] || snappedKeys[constraint.WhenParam] {
						triggered = true
						break
					}
				}
			}
			if !triggered || changedKeys[key] {
				continue
			}
			baseOptions := paramBaseOptions(parameter, mode)
			allowed := make([]string, 0, len(matched[0].AllowedValues))
			seen := map[string]bool{}
			for _, candidate := range matched[0].AllowedValues {
				if seen[candidate] {
					continue
				}
				if !slices.ContainsFunc(baseOptions, func(option generation.ParamOption) bool {
					return option.Value == candidate
				}) {
					continue
				}
				compatible := true
				for _, constraint := range matched[1:] {
					if !slices.Contains(constraint.AllowedValues, candidate) {
						compatible = false
						break
					}
				}
				if !compatible {
					continue
				}
				seen[candidate] = true
				allowed = append(allowed, candidate)
			}
			if len(allowed) == 0 {
				continue
			}
			currentEffective := generation.EffectiveSchemaParamValue(caps, mode, next, key)
			if slices.Contains(allowed, currentEffective) {
				continue
			}
			next[key] = chooseSnappedValue(currentEffective, allowed, paramDefaultValue(parameter, mode))
			snappedKeys[key] = true
			changed = true
		}
		if !changed {
			break
		}
	}
	return next
}

func paramBaseOptions(parameter generation.ParamSpec, mode generation.ModeSpec) []generation.ParamOption {
	if override, ok := mode.ParamOverrides[parameter.Key]; ok && len(override.Options) > 0 {
		return override.Options
	}
	return parameter.Options
}

func paramDefaultValue(parameter generation.ParamSpec, mode generation.ModeSpec) string {
	if override, ok := mode.ParamOverrides[parameter.Key]; ok && override.Default != "" {
		return override.Default
	}
	return parameter.Default
}

func chooseSnappedValue(current string, allowed []string, defaultValue string) string {
	currentNumber, currentErr := strconv.ParseFloat(strings.TrimSpace(current), 64)
	if currentErr == nil {
		numbers := make([]float64, len(allowed))
		numeric := true
		for index, value := range allowed {
			parsed, err := strconv.ParseFloat(strings.TrimSpace(value), 64)
			if err != nil {
				numeric = false
				break
			}
			numbers[index] = parsed
		}
		if numeric {
			defaultNumber, defaultErr := strconv.ParseFloat(strings.TrimSpace(defaultValue), 64)
			bestIndex := 0
			bestDistance := math.Abs(numbers[0] - currentNumber)
			for index := 1; index < len(numbers); index++ {
				distance := math.Abs(numbers[index] - currentNumber)
				if distance < bestDistance-1e-9 {
					bestDistance = distance
					bestIndex = index
					continue
				}
				if math.Abs(distance-bestDistance) <= 1e-9 && defaultErr == nil {
					if math.Abs(numbers[index]-defaultNumber) < math.Abs(numbers[bestIndex]-defaultNumber)-1e-9 {
						bestIndex = index
					}
				}
			}
			return allowed[bestIndex]
		}
	}
	if slices.Contains(allowed, defaultValue) {
		return defaultValue
	}
	return allowed[0]
}
