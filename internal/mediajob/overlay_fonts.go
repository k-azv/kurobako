package mediajob

import (
	"context"
	"encoding/binary"
	"sort"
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

const syntheticBoldWidthScale = 1.08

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

// ListOverlayFonts enumerates available system fonts and resolves the default
// recommended Simplified Chinese family without requiring queue state.
func ListOverlayFonts(ctx context.Context) (OverlayFontCatalog, error) {
	return listOverlayFonts(ctx)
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
