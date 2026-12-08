package platform

import "strings"

const IDBatchSize = 256

func EachIDBatch(ids []string, visit func([]string) error) error {
	for start := 0; start < len(ids); start += IDBatchSize {
		end := min(start+IDBatchSize, len(ids))
		if err := visit(ids[start:end]); err != nil {
			return err
		}
	}
	return nil
}

func SQLPlaceholders(count int) string {
	if count <= 0 {
		return ""
	}
	return strings.TrimSuffix(strings.Repeat("?,", count), ",")
}
