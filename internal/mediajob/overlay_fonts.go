package mediajob

import (
	"context"
	"encoding/binary"
	"io"
	"math"
	"os"
	"sort"
	"strconv"
	"strings"
)

type OverlayFontOption struct {
	Family        string `json:"family"`
	DisplayNameZH string `json:"display_name_zh,omitempty"`
	SupportsCJK   bool   `json:"supports_cjk"`
}

type OverlayFontCatalog struct {
	DefaultFamily string              `json:"default_family"`
	Fonts         []OverlayFontOption `json:"fonts"`
}

const (
	maxOverlayCmapTableBytes = 16 * 1024 * 1024
	syntheticBoldWidthScale  = 1.08
)

type overlayFontMetrics struct {
	metricRatio   float64
	unitsPerEm    int
	hMetrics      []uint16
	cmap4         []byte
	cmap12        []byte
	syntheticBold bool
}

func (m overlayFontMetrics) advanceWidth(r rune) (uint16, bool) {
	if m.unitsPerEm <= 0 || len(m.hMetrics) == 0 || r < 0 {
		return 0, false
	}
	gid := lookupOverlayGlyphID(m.cmap12, m.cmap4, uint32(r))
	if gid == 0 {
		return 0, false
	}
	idx := int(gid)
	if idx >= len(m.hMetrics) {
		idx = len(m.hMetrics) - 1
	}
	return m.hMetrics[idx], true
}

type resolvedOverlayFont struct {
	canonicalFamily string
	filePath        string
	rawIndex        int64
	metrics         overlayFontMetrics
}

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

// ListOverlayFonts enumerates available system fonts and resolves the default
// recommended Simplified Chinese family without requiring queue state.
func ListOverlayFonts(ctx context.Context) (OverlayFontCatalog, error) {
	return listOverlayFonts(ctx)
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

// readFontMetricRatio 解析单字面 .ttf/.otf 或 .ttc 指定子字面的 OpenType 度量比值 (ascent+descent)/unitsPerEm；
// 可变字体在 fontconfig FC_INDEX 高 16 位编码命名实例序号，仅低 16 位为真实 TTC face index
func readFontMetricRatio(filePath string, rawIndex int64) float64 {
	return readOverlayFontMetrics(filePath, rawIndex).metricRatio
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

func lookupOverlayGlyphID(cmap12, cmap4 []byte, cp uint32) uint32 {
	if len(cmap12) >= 16 {
		if gid := lookupCmapFormat12(cmap12, cp); gid != 0 {
			return gid
		}
	}
	if cp <= 0xFFFF && len(cmap4) >= 16 {
		return uint32(lookupCmapFormat4(cmap4, uint16(cp)))
	}
	return 0
}

func lookupCmapFormat12(sub []byte, cp uint32) uint32 {
	numGroups := int(binary.BigEndian.Uint32(sub[12:16]))
	groups := sub[16:]
	idx := sort.Search(numGroups, func(i int) bool {
		return binary.BigEndian.Uint32(groups[i*12+4:i*12+8]) >= cp
	})
	if idx >= numGroups {
		return 0
	}
	g := groups[idx*12 : (idx+1)*12]
	start := binary.BigEndian.Uint32(g[0:4])
	end := binary.BigEndian.Uint32(g[4:8])
	if cp < start || cp > end {
		return 0
	}
	return binary.BigEndian.Uint32(g[8:12]) + (cp - start)
}

func lookupCmapFormat4(sub []byte, cp uint16) uint16 {
	segCount := int(binary.BigEndian.Uint16(sub[6:8])) / 2
	endCodes := sub[14 : 14+2*segCount]
	idx := sort.Search(segCount, func(i int) bool {
		return binary.BigEndian.Uint16(endCodes[i*2:i*2+2]) >= cp
	})
	if idx >= segCount {
		return 0
	}
	startOffset := 16 + 2*segCount + 2*idx
	startCode := binary.BigEndian.Uint16(sub[startOffset : startOffset+2])
	if cp < startCode {
		return 0
	}
	idDelta := int16(binary.BigEndian.Uint16(sub[16+4*segCount+2*idx : 16+4*segCount+2*idx+2]))
	rangeOffPos := 16 + 6*segCount + 2*idx
	rangeOff := binary.BigEndian.Uint16(sub[rangeOffPos : rangeOffPos+2])
	if rangeOff == 0 {
		return uint16(int32(cp) + int32(idDelta))
	}
	glyphOff := rangeOffPos + int(rangeOff) + 2*int(cp-startCode)
	if glyphOff < 0 || glyphOff+2 > len(sub) {
		return 0
	}
	gid := binary.BigEndian.Uint16(sub[glyphOff : glyphOff+2])
	if gid == 0 {
		return 0
	}
	return uint16(int32(gid) + int32(idDelta))
}
