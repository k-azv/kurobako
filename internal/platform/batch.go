package platform

import "strings"

// IDBatchSize bounds the number of IDs passed to one SQLite IN query.
const IDBatchSize = 256

// EachIDBatch visits IDs in order, preserving their sequence within each
// bounded batch.
func EachIDBatch(ids []string, visit func([]string) error) error {
	for start := 0; start < len(ids); start += IDBatchSize {
		end := min(start+IDBatchSize, len(ids))
		if err := visit(ids[start:end]); err != nil {
			return err
		}
	}
	return nil
}

// SQLPlaceholders returns a comma-separated positional placeholder list.
func SQLPlaceholders(count int) string {
	if count <= 0 {
		return ""
	}
	return strings.TrimSuffix(strings.Repeat("?,", count), ",")
}
