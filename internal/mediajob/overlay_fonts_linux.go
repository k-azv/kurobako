//go:build linux

package mediajob

import (
	"context"
	"encoding/binary"
	"io"
	"math"
	"os"
	"os/exec"
	"sort"
	"strconv"
	"strings"

	"github.com/k-azv/kurobako/internal/platform"
)

const maxOverlayCmapTableBytes = 16 * 1024 * 1024

type fcMatchResult struct {
	canonicalFamily string
	aliases         []string
	filePath        string
	rawIndex        int64
}

func (match fcMatchResult) hasAlias(target string) bool {
	target = strings.TrimSpace(target)
	if target == "" {
		return false
	}
	for _, alias := range match.aliases {
		if strings.EqualFold(alias, target) {
			return true
		}
	}
	return false
}

var defaultOverlayFontPatterns = []string{
	"sans-serif:lang=zh-cn",
	"sans-serif:lang=zh",
	"sans-serif",
}

func listOverlayFonts(ctx context.Context) (OverlayFontCatalog, error) {
	listOut, err := exec.CommandContext(ctx, "fc-list", "--format=%{family}\t%{familylang}\t%{lang}\n").Output()
	if err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return OverlayFontCatalog{}, ctxErr
		}
		if isExecutableMissing(err) {
			return OverlayFontCatalog{}, nil
		}
		return OverlayFontCatalog{}, platform.WrapAppError(CodeLocalTranscodeFailed, nil, err)
	}

	defaultFamily := ""
	for _, pattern := range defaultOverlayFontPatterns {
		match, found, missing, matchErr := runFCMatch(ctx, pattern)
		if matchErr != nil {
			return OverlayFontCatalog{}, matchErr
		}
		if missing {
			return OverlayFontCatalog{}, nil
		}
		if found {
			defaultFamily = match.canonicalFamily
			break
		}
	}
	return buildOverlayFontCatalog(string(listOut), defaultFamily), nil
}

func resolveOverlayFont(ctx context.Context, requestedFamily string, isBold bool) (resolvedOverlayFont, error) {
	requested := strings.TrimSpace(requestedFamily)
	var baseMatch fcMatchResult
	if requested == "" {
		found := false
		for _, pattern := range defaultOverlayFontPatterns {
			match, ok, missing, err := runFCMatch(ctx, pattern)
			if err != nil {
				return resolvedOverlayFont{}, err
			}
			if missing {
				return resolvedOverlayFont{}, platform.NewAppError(CodeVideoOverlayTextFontUnavailable, nil)
			}
			if ok {
				baseMatch = match
				found = true
				break
			}
		}
		if !found {
			return resolvedOverlayFont{}, platform.NewAppError(CodeVideoOverlayTextFontUnavailable, nil)
		}
	} else {
		match, ok, missing, err := runFCMatch(ctx, escapeFontconfigFamily(requested))
		if err != nil {
			return resolvedOverlayFont{}, err
		}
		if missing || !ok || !match.hasAlias(requested) {
			return resolvedOverlayFont{}, platform.NewAppError(CodeVideoOverlayTextFontUnavailable, nil)
		}
		baseMatch = match
	}

	metricMatch := baseMatch
	syntheticBold := false
	if isBold {
		if boldMatch, ok, _, err := runFCMatch(ctx, escapeFontconfigFamily(baseMatch.canonicalFamily)+":weight=bold"); err == nil && ok && boldMatch.hasAlias(baseMatch.canonicalFamily) {
			metricMatch = boldMatch
			syntheticBold = boldMatch.filePath == baseMatch.filePath && boldMatch.rawIndex == baseMatch.rawIndex
		} else if err != nil {
			return resolvedOverlayFont{}, err
		} else {
			syntheticBold = true
		}
	}

	metrics := readOverlayFontMetrics(metricMatch.filePath, metricMatch.rawIndex)
	metrics.syntheticBold = syntheticBold
	return resolvedOverlayFont{
		canonicalFamily: baseMatch.canonicalFamily,
		filePath:        metricMatch.filePath,
		rawIndex:        metricMatch.rawIndex,
		metrics:         metrics,
	}, nil
}

func runFCMatch(ctx context.Context, pattern string) (match fcMatchResult, found bool, missing bool, err error) {
	out, cmdErr := exec.CommandContext(ctx, "fc-match", "--format=%{family}\t%{familylang}\t%{file}\t%{index}\n", pattern).Output()
	if cmdErr != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return fcMatchResult{}, false, false, ctxErr
		}
		if isExecutableMissing(cmdErr) {
			return fcMatchResult{}, false, true, nil
		}
		return fcMatchResult{}, false, false, nil
	}
	parsed, ok := parseFCMatchLine(string(out))
	return parsed, ok, false, nil
}

func buildOverlayFontCatalog(rawFCList string, defaultFamily string) OverlayFontCatalog {
	byKey := make(map[string]OverlayFontOption)
	for _, line := range strings.Split(rawFCList, "\n") {
		line = strings.TrimRight(line, "\r\n")
		if strings.TrimSpace(line) == "" {
			continue
		}
		parts := strings.Split(line, "\t")
		if len(parts) < 3 {
			continue
		}
		canonical, displayZH, _ := parseFamilyAliases(parts[0], parts[1])
		if canonical == "" {
			continue
		}
		cjk := supportsCJKLangs(parts[2])
		key := strings.ToLower(canonical)
		if existing, exists := byKey[key]; exists {
			existing.SupportsCJK = existing.SupportsCJK || cjk
			if existing.DisplayNameZH == "" && displayZH != "" {
				existing.DisplayNameZH = displayZH
			}
			byKey[key] = existing
			continue
		}
		byKey[key] = OverlayFontOption{
			Family:        canonical,
			DisplayNameZH: displayZH,
			SupportsCJK:   cjk,
		}
	}

	fonts := make([]OverlayFontOption, 0, len(byKey))
	defaultKey := strings.ToLower(strings.TrimSpace(defaultFamily))
	resolvedDefault := strings.TrimSpace(defaultFamily)
	for key, opt := range byKey {
		if defaultKey != "" && key == defaultKey {
			resolvedDefault = opt.Family
		}
		fonts = append(fonts, opt)
	}

	sort.Slice(fonts, func(i, j int) bool {
		a, b := fonts[i], fonts[j]
		aDef := defaultKey != "" && strings.ToLower(a.Family) == defaultKey
		bDef := defaultKey != "" && strings.ToLower(b.Family) == defaultKey
		if aDef != bDef {
			return aDef
		}
		if a.SupportsCJK != b.SupportsCJK {
			return a.SupportsCJK
		}
		al, bl := strings.ToLower(a.Family), strings.ToLower(b.Family)
		if al != bl {
			return al < bl
		}
		return a.Family < b.Family
	})

	return OverlayFontCatalog{
		DefaultFamily: resolvedDefault,
		Fonts:         fonts,
	}
}

func parseFamilyAliases(rawFamilies, rawLangs string) (canonical, displayZH string, aliases []string) {
	names := strings.Split(rawFamilies, ",")
	langs := strings.Split(rawLangs, ",")
	firstNonEmpty := ""
	for i, name := range names {
		trimmed := strings.TrimSpace(name)
		if trimmed == "" {
			continue
		}
		aliases = append(aliases, trimmed)
		if firstNonEmpty == "" {
			firstNonEmpty = trimmed
		}
		lang := ""
		if i < len(langs) {
			lang = strings.ToLower(strings.TrimSpace(langs[i]))
		}
		if canonical == "" && (lang == "en" || strings.HasPrefix(lang, "en-")) {
			canonical = trimmed
		}
		if displayZH == "" && strings.HasPrefix(lang, "zh") {
			displayZH = trimmed
		}
	}
	if canonical == "" {
		canonical = firstNonEmpty
	}
	return canonical, displayZH, aliases
}

func supportsCJKLangs(rawLangs string) bool {
	for _, token := range strings.Split(rawLangs, "|") {
		switch strings.ToLower(strings.TrimSpace(token)) {
		case "zh", "zh-cn", "zh-sg", "zh-tw", "zh-hk":
			return true
		}
	}
	return false
}

func parseFCMatchLine(raw string) (fcMatchResult, bool) {
	for _, line := range strings.Split(raw, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		parts := strings.Split(line, "\t")
		if len(parts) < 4 {
			return fcMatchResult{}, false
		}
		canonical, _, aliases := parseFamilyAliases(parts[0], parts[1])
		filePath := strings.TrimSpace(parts[2])
		rawIndex, err := strconv.ParseInt(strings.TrimSpace(parts[3]), 10, 64)
		if err != nil || canonical == "" || filePath == "" {
			return fcMatchResult{}, false
		}
		return fcMatchResult{
			canonicalFamily: canonical,
			aliases:         aliases,
			filePath:        filePath,
			rawIndex:        rawIndex,
		}, true
	}
	return fcMatchResult{}, false
}

// fontconfig FcNameParse 把 '-'、':'、','、'=' 与 '\' 当作模式语法分隔符，不转义会让含连字符的真实字体（如 GWZT-EN）回退到默认字体
func escapeFontconfigFamily(family string) string {
	var b strings.Builder
	b.Grow(len(family) + 4)
	for _, r := range family {
		switch r {
		case '\\', '-', ':', ',', '=':
			b.WriteByte('\\')
		}
		b.WriteRune(r)
	}
	return b.String()
}

func readOverlayFontMetrics(filePath string, rawIndex int64) overlayFontMetrics {
	fallback := overlayFontMetrics{metricRatio: 1.0}
	if rawIndex < 0 {
		return fallback
	}
	file, err := os.Open(filePath)
	if err != nil {
		return fallback
	}
	defer file.Close()
	return readOverlayFontMetricsFromReader(file, int(rawIndex&0xFFFF))
}

func readOverlayFontMetricsFromReader(r io.ReaderAt, faceIndex int) overlayFontMetrics {
	metrics := overlayFontMetrics{metricRatio: 1.0}
	var probe [12]byte
	if _, err := r.ReadAt(probe[:], 0); err != nil {
		return metrics
	}
	var sfntOffset int64
	if string(probe[0:4]) == "ttcf" {
		numFonts := binary.BigEndian.Uint32(probe[8:12])
		if faceIndex < 0 || numFonts == 0 || numFonts > 4096 || uint32(faceIndex) >= numFonts {
			return metrics
		}
		var offBuf [4]byte
		if _, err := r.ReadAt(offBuf[:], int64(12+faceIndex*4)); err != nil {
			return metrics
		}
		sfntOffset = int64(binary.BigEndian.Uint32(offBuf[:]))
	} else if faceIndex != 0 {
		return metrics
	}

	var sfntHeader [12]byte
	if _, err := r.ReadAt(sfntHeader[:], sfntOffset); err != nil {
		return metrics
	}
	ver := binary.BigEndian.Uint32(sfntHeader[0:4])
	verTag := string(sfntHeader[0:4])
	if ver != 0x00010000 && verTag != "OTTO" && verTag != "true" && verTag != "typ1" {
		return metrics
	}
	numTables := int(binary.BigEndian.Uint16(sfntHeader[4:6]))
	if numTables <= 0 || numTables > 512 {
		return metrics
	}

	records := make([]byte, numTables*16)
	if _, err := r.ReadAt(records, sfntOffset+12); err != nil {
		return metrics
	}
	type tableSpan struct {
		offset int64
		length uint32
	}
	var headSpan, os2Span, hheaSpan, cmapSpan, hmtxSpan tableSpan
	for i := range numTables {
		rec := records[i*16 : (i+1)*16]
		tag := string(rec[0:4])
		span := tableSpan{
			offset: int64(binary.BigEndian.Uint32(rec[8:12])),
			length: binary.BigEndian.Uint32(rec[12:16]),
		}
		switch tag {
		case "head":
			headSpan = span
		case "OS/2":
			os2Span = span
		case "hhea":
			hheaSpan = span
		case "cmap":
			cmapSpan = span
		case "hmtx":
			hmtxSpan = span
		}
	}
	if headSpan.length < 20 {
		return metrics
	}
	var upemBuf [2]byte
	if _, err := r.ReadAt(upemBuf[:], headSpan.offset+18); err != nil {
		return metrics
	}
	unitsPerEm := int(binary.BigEndian.Uint16(upemBuf[:]))
	if unitsPerEm <= 0 {
		return metrics
	}
	metrics.unitsPerEm = unitsPerEm

	metricHeight := 0
	if os2Span.length >= 78 {
		var winBuf [4]byte
		if _, err := r.ReadAt(winBuf[:], os2Span.offset+74); err == nil {
			winAscent := int(binary.BigEndian.Uint16(winBuf[0:2]))
			winDescent := int(binary.BigEndian.Uint16(winBuf[2:4]))
			if sum := winAscent + winDescent; sum > 0 {
				metricHeight = sum
			}
		}
	}
	if metricHeight == 0 && hheaSpan.length >= 8 {
		var hheaBuf [4]byte
		if _, err := r.ReadAt(hheaBuf[:], hheaSpan.offset+4); err == nil {
			ascender := int(int16(binary.BigEndian.Uint16(hheaBuf[0:2])))
			descender := int(int16(binary.BigEndian.Uint16(hheaBuf[2:4])))
			if diff := ascender - descender; diff > 0 {
				metricHeight = diff
			}
		}
	}
	if metricHeight > 0 {
		ratio := float64(metricHeight) / float64(unitsPerEm)
		if !math.IsNaN(ratio) && !math.IsInf(ratio, 0) && ratio >= 0.5 && ratio <= 2.5 {
			metrics.metricRatio = ratio
		}
	}

	if hheaSpan.length >= 36 && hmtxSpan.length >= 4 && cmapSpan.length >= 4 && cmapSpan.length <= maxOverlayCmapTableBytes {
		var numHMBuf [2]byte
		if _, err := r.ReadAt(numHMBuf[:], hheaSpan.offset+34); err == nil {
			numHMetrics := int(binary.BigEndian.Uint16(numHMBuf[:]))
			if numHMetrics > 0 && uint64(numHMetrics)*4 <= uint64(hmtxSpan.length) {
				hmtxBuf := make([]byte, numHMetrics*4)
				cmapBuf := make([]byte, cmapSpan.length)
				if _, err := r.ReadAt(hmtxBuf, hmtxSpan.offset); err == nil {
					if _, err := r.ReadAt(cmapBuf, cmapSpan.offset); err == nil {
						cmap12, cmap4 := selectOverlayCmapSubtables(cmapBuf)
						if len(cmap12) > 0 || len(cmap4) > 0 {
							hMetrics := make([]uint16, numHMetrics)
							for i := range numHMetrics {
								hMetrics[i] = binary.BigEndian.Uint16(hmtxBuf[i*4 : i*4+2])
							}
							metrics.hMetrics = hMetrics
							metrics.cmap12 = cmap12
							metrics.cmap4 = cmap4
						}
					}
				}
			}
		}
	}

	return metrics
}

func selectOverlayCmapSubtables(cmap []byte) (cmap12, cmap4 []byte) {
	if len(cmap) < 4 {
		return nil, nil
	}
	numTables := int(binary.BigEndian.Uint16(cmap[2:4]))
	if 4+numTables*8 > len(cmap) {
		return nil, nil
	}
	best12, best4 := 0, 0
	for i := range numTables {
		rec := cmap[4+i*8 : 12+i*8]
		pid := binary.BigEndian.Uint16(rec[0:2])
		eid := binary.BigEndian.Uint16(rec[2:4])
		subOff := int64(binary.BigEndian.Uint32(rec[4:8]))
		if subOff < 0 || subOff+2 > int64(len(cmap)) {
			continue
		}
		format := binary.BigEndian.Uint16(cmap[subOff : subOff+2])
		switch format {
		case 12:
			prio := 0
			if (pid == 0 && eid == 4) || (pid == 3 && eid == 10) {
				prio = 2
			} else if pid == 0 || pid == 3 {
				prio = 1
			}
			if prio <= best12 || subOff+16 > int64(len(cmap)) {
				continue
			}
			length := uint64(binary.BigEndian.Uint32(cmap[subOff+4 : subOff+8]))
			numGroups := uint64(binary.BigEndian.Uint32(cmap[subOff+12 : subOff+16]))
			if length < 16 || uint64(subOff)+length > uint64(len(cmap)) || 16+numGroups*12 > length {
				continue
			}
			cmap12 = cmap[subOff : subOff+int64(length)]
			best12 = prio
		case 4:
			prio := 0
			if (pid == 3 && eid == 1) || (pid == 0 && (eid == 3 || eid == 4)) {
				prio = 2
			} else if pid == 0 || pid == 3 {
				prio = 1
			}
			if prio <= best4 || subOff+16 > int64(len(cmap)) {
				continue
			}
			length := int64(binary.BigEndian.Uint16(cmap[subOff+2 : subOff+4]))
			segCountX2 := int(binary.BigEndian.Uint16(cmap[subOff+6 : subOff+8]))
			if length < 16 || subOff+length > int64(len(cmap)) || segCountX2 < 2 || segCountX2%2 != 0 {
				continue
			}
			segCount := segCountX2 / 2
			if int64(16+8*segCount) > length {
				continue
			}
			cmap4 = cmap[subOff : subOff+length]
			best4 = prio
		}
	}
	return cmap12, cmap4
}
