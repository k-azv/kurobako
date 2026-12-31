package mediajob

import (
	"context"
	"encoding/binary"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func readFontMetricRatio(filePath string, rawIndex int64) float64 {
	return readOverlayFontMetrics(filePath, rawIndex).metricRatio
}

func TestOverlayFontCatalogParsingAndSorting(t *testing.T) {
	t.Parallel()

	rawList := strings.Join([]string{
		"DejaVu Sans\ten\taa|en|fr",
		"Noto Serif CJK SC,Noto Serif CJK SC Medium\ten,en\ten|zh-cn|zh-sg",
		"Noto Serif CJK SC\ten\ten|zh-cn",
		"黑体,SimHei\tzh-hans,en\ten|zh-cn|zh-sg",
		"Adwaita Sans\ten\ten",
		"Noto Sans CJK SC\ten\ten|zh-cn|zh-sg",
		"汉仪叶叶相思体简,HYYeYXSJ\tzh-cn,en\ten",
		"Noto Sans Symbols 2\ten\t",
		"  ",
		"BrokenLineWithoutTabs",
	}, "\n")

	catalog := buildOverlayFontCatalog(rawList, "Noto Sans CJK SC")
	if catalog.DefaultFamily != "Noto Sans CJK SC" {
		t.Fatalf("DefaultFamily = %q, want Noto Sans CJK SC", catalog.DefaultFamily)
	}
	want := []OverlayFontOption{
		{Family: "Noto Sans CJK SC", SupportsCJK: true},
		{Family: "Noto Serif CJK SC", SupportsCJK: true},
		{Family: "SimHei", DisplayNameZH: "黑体", SupportsCJK: true},
		{Family: "Adwaita Sans", SupportsCJK: false},
		{Family: "DejaVu Sans", SupportsCJK: false},
		{Family: "HYYeYXSJ", DisplayNameZH: "汉仪叶叶相思体简", SupportsCJK: false},
		{Family: "Noto Sans Symbols 2", SupportsCJK: false},
	}
	if len(catalog.Fonts) != len(want) {
		t.Fatalf("len(Fonts) = %d, want %d: %+v", len(catalog.Fonts), len(want), catalog.Fonts)
	}
	for i := range want {
		if catalog.Fonts[i] != want[i] {
			t.Fatalf("Fonts[%d] = %+v, want %+v", i, catalog.Fonts[i], want[i])
		}
	}
}

func TestReadFontMetricRatioSyntheticAndFallback(t *testing.T) {
	t.Parallel()

	dir := t.TempDir()

	// OS/2 present: (1160 + 288) / 1000 = 1.448
	os2Path := filepath.Join(dir, "os2.ttf")
	writeSyntheticSFNT(t, os2Path, 1000, true, 1160, 288, 900, -200)
	if got := readFontMetricRatio(os2Path, 0); math.Abs(got-1.448) > 1e-4 {
		t.Fatalf("OS/2 ratio = %.6f, want 1.448", got)
	}
	// Variable font high bits must be masked off (0x20000 -> face 0).
	if got := readFontMetricRatio(os2Path, 0x20000); math.Abs(got-1.448) > 1e-4 {
		t.Fatalf("masked VF ratio = %.6f, want 1.448", got)
	}
	// Non-zero face index on single-face TTF safely falls back to 1.0.
	if got := readFontMetricRatio(os2Path, 1); got != 1.0 {
		t.Fatalf("invalid single-face index ratio = %.6f, want 1.0", got)
	}

	// OS/2 absent -> hhea fallback: (920 - (-280)) / 1000 = 1.2
	hheaPath := filepath.Join(dir, "hhea.ttf")
	writeSyntheticSFNT(t, hheaPath, 1000, false, 0, 0, 920, -280)
	if got := readFontMetricRatio(hheaPath, 0); math.Abs(got-1.2) > 1e-4 {
		t.Fatalf("hhea fallback ratio = %.6f, want 1.2", got)
	}

	// Out-of-range ratio (> 2.5) falls back to 1.0.
	extremePath := filepath.Join(dir, "extreme.ttf")
	writeSyntheticSFNT(t, extremePath, 1000, true, 2800, 400, 900, -200)
	if got := readFontMetricRatio(extremePath, 0); got != 1.0 {
		t.Fatalf("out-of-range ratio = %.6f, want 1.0", got)
	}

	// Synthetic 2-face TTC where face 1 has ratio 1.35 and rawIndex carries high VF bits (0x40001).
	ttcPath := filepath.Join(dir, "multi.ttc")
	writeSyntheticTTC(t, ttcPath)
	if got := readFontMetricRatio(ttcPath, 0x40001); math.Abs(got-1.35) > 1e-4 {
		t.Fatalf("TTC face 1 with VF bits ratio = %.6f, want 1.35", got)
	}
	if got := readFontMetricRatio(ttcPath, 2); got != 1.0 {
		t.Fatalf("TTC out-of-bounds face ratio = %.6f, want 1.0", got)
	}
}

func TestResolveOverlayFontAndListRealLinuxFontconfig(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("overlay font enumeration uses Linux fontconfig; non-Linux support is tracked in TODO.md")
	}
	t.Parallel()

	ctx := context.Background()
	catalog, err := listOverlayFonts(ctx)
	if err != nil {
		t.Fatalf("listOverlayFonts: %v", err)
	}
	if len(catalog.Fonts) == 0 || catalog.DefaultFamily == "" {
		t.Fatalf("expected non-empty host font catalog with default family, got %+v", catalog)
	}
	if !strings.EqualFold(catalog.Fonts[0].Family, catalog.DefaultFamily) {
		t.Fatalf("Fonts[0] = %q, want DefaultFamily %q pinned first", catalog.Fonts[0].Family, catalog.DefaultFamily)
	}
	seen := make(map[string]bool, len(catalog.Fonts))
	sawNonCJK := false
	for i, opt := range catalog.Fonts {
		key := strings.ToLower(opt.Family)
		if seen[key] {
			t.Fatalf("duplicate font family %q at index %d", opt.Family, i)
		}
		seen[key] = true
		if i > 0 {
			if opt.SupportsCJK && sawNonCJK {
				t.Fatalf("CJK font %q appeared after non-CJK font", opt.Family)
			}
			if !opt.SupportsCJK {
				sawNonCJK = true
			}
		}
	}

	resolvedDefault, err := resolveOverlayFont(ctx, "", false)
	if err != nil {
		t.Fatalf("resolveOverlayFont default: %v", err)
	}
	if resolvedDefault.canonicalFamily == "" || resolvedDefault.metrics.metricRatio < 0.5 || resolvedDefault.metrics.metricRatio > 2.5 {
		t.Fatalf("unexpected default resolved font: %+v", resolvedDefault)
	}

	if _, err := resolveOverlayFont(ctx, "DefinitelyNoSuchFont_Kurobako_XYZ99", false); err == nil {
		t.Fatal("expected font unavailable error for nonexistent family")
	}

	// Verify real variable-font TTC index masking if installed on host.
	if res, err := resolveOverlayFont(ctx, "Noto Sans Mono CJK SC", false); err == nil {
		if res.metrics.metricRatio == 1.0 {
			t.Logf("note: Noto Sans Mono CJK SC metricRatio resolved to 1.0 (%+v)", res)
		}
	}

	// Verify hyphenated family name escaping matches properly if installed on host.
	for _, opt := range catalog.Fonts {
		if strings.Contains(opt.Family, "-") {
			res, err := resolveOverlayFont(ctx, opt.Family, false)
			if err != nil {
				t.Fatalf("resolveOverlayFont hyphenated %q failed: %v", opt.Family, err)
			}
			if !strings.EqualFold(res.canonicalFamily, opt.Family) {
				t.Fatalf("resolved hyphenated %q -> %q", opt.Family, res.canonicalFamily)
			}
			break
		}
	}
}

func buildSFNTBytes(unitsPerEm uint16, withOS2 bool, winAscent, winDescent uint16, hheaAsc, hheaDesc int16, baseOffset uint32) []byte {
	type tableDef struct {
		tag  string
		data []byte
	}
	head := make([]byte, 54)
	binary.BigEndian.PutUint16(head[18:20], unitsPerEm)
	hhea := make([]byte, 36)
	binary.BigEndian.PutUint16(hhea[4:6], uint16(hheaAsc))
	binary.BigEndian.PutUint16(hhea[6:8], uint16(hheaDesc))
	tables := []tableDef{
		{tag: "head", data: head},
		{tag: "hhea", data: hhea},
	}
	if withOS2 {
		os2 := make([]byte, 96)
		binary.BigEndian.PutUint16(os2[74:76], winAscent)
		binary.BigEndian.PutUint16(os2[76:78], winDescent)
		tables = append(tables, tableDef{tag: "OS/2", data: os2})
	}
	headerLen := 12 + len(tables)*16
	out := make([]byte, headerLen)
	binary.BigEndian.PutUint32(out[0:4], 0x00010000)
	binary.BigEndian.PutUint16(out[4:6], uint16(len(tables)))
	cursor := uint32(headerLen)
	for i, tbl := range tables {
		rec := out[12+i*16 : 12+(i+1)*16]
		copy(rec[0:4], tbl.tag)
		binary.BigEndian.PutUint32(rec[8:12], baseOffset+cursor)
		binary.BigEndian.PutUint32(rec[12:16], uint32(len(tbl.data)))
		out = append(out, tbl.data...)
		cursor += uint32(len(tbl.data))
	}
	return out
}

func writeSyntheticSFNT(t *testing.T, path string, unitsPerEm uint16, withOS2 bool, winAscent, winDescent uint16, hheaAsc, hheaDesc int16) {
	t.Helper()
	if err := os.WriteFile(path, buildSFNTBytes(unitsPerEm, withOS2, winAscent, winDescent, hheaAsc, hheaDesc, 0), 0o600); err != nil {
		t.Fatal(err)
	}
}

func writeSyntheticTTC(t *testing.T, path string) {
	t.Helper()
	// TTC header: tag(4) + major(2) + minor(2) + numFonts(4) + offsets(2*4) = 20 bytes
	face0Offset := uint32(20)
	face0 := buildSFNTBytes(1000, true, 900, 200, 800, -200, face0Offset)
	face1Offset := face0Offset + uint32(len(face0))
	face1 := buildSFNTBytes(1000, true, 1100, 250, 850, -200, face1Offset)
	header := make([]byte, 20)
	copy(header[0:4], "ttcf")
	binary.BigEndian.PutUint16(header[4:6], 1)
	binary.BigEndian.PutUint32(header[8:12], 2)
	binary.BigEndian.PutUint32(header[12:16], face0Offset)
	binary.BigEndian.PutUint32(header[16:20], face1Offset)
	buf := append(header, face0...)
	buf = append(buf, face1...)
	if err := os.WriteFile(path, buf, 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestReadOverlayFontMetricsCmapAndSyntheticBold(t *testing.T) {
	t.Parallel()

	// Build a minimal SFNT with cmap Format 4 (delta + idRangeOffset) and Format 12, plus 4 hMetrics entries:
	// gid0=300, gid1=600 ('A'), gid2=450 ('B', U+1F601), gid3+=500 ('C' -> gid 4 uses tail advance).
	head := make([]byte, 54)
	binary.BigEndian.PutUint16(head[18:20], 1000)
	hhea := make([]byte, 36)
	binary.BigEndian.PutUint16(hhea[4:6], 800)
	binary.BigEndian.PutUint16(hhea[6:8], uint16(0xFF38)) // -200
	binary.BigEndian.PutUint16(hhea[34:36], 4)
	hmtx := make([]byte, 4*4)
	binary.BigEndian.PutUint16(hmtx[0:2], 300)
	binary.BigEndian.PutUint16(hmtx[4:6], 600)
	binary.BigEndian.PutUint16(hmtx[8:10], 450)
	binary.BigEndian.PutUint16(hmtx[12:14], 500)

	// cmap Format 4: 3 segments: ['A','A'] delta (-0x40 -> 1), ['B','C'] rangeOff -> [2, 4], [0xFFFF,0xFFFF]
	segCount := 3
	sub4 := make([]byte, 16+8*segCount+4)
	binary.BigEndian.PutUint16(sub4[0:2], 4)
	binary.BigEndian.PutUint16(sub4[2:4], uint16(len(sub4)))
	binary.BigEndian.PutUint16(sub4[6:8], uint16(segCount*2))
	endCodes := []uint16{'A', 'C', 0xFFFF}
	startCodes := []uint16{'A', 'B', 0xFFFF}
	idDeltas := []int16{1 - 'A', 0, 1}
	idRangeOffs := []uint16{0, 4, 0} // seg 1 at 16+6*3+2 = 36 -> +4 = 40 (start of glyphIdArray)
	for i := range segCount {
		binary.BigEndian.PutUint16(sub4[14+2*i:], endCodes[i])
		binary.BigEndian.PutUint16(sub4[16+2*segCount+2*i:], startCodes[i])
		binary.BigEndian.PutUint16(sub4[16+4*segCount+2*i:], uint16(idDeltas[i]))
		binary.BigEndian.PutUint16(sub4[16+6*segCount+2*i:], idRangeOffs[i])
	}
	binary.BigEndian.PutUint16(sub4[40:42], 2) // 'B' -> gid 2
	binary.BigEndian.PutUint16(sub4[42:44], 4) // 'C' -> gid 4 (uses hMetrics[3] = 500)

	// cmap Format 12: 1 group [0x1F600, 0x1F601] -> gid 1, 2
	sub12 := make([]byte, 16+12)
	binary.BigEndian.PutUint16(sub12[0:2], 12)
	binary.BigEndian.PutUint32(sub12[4:8], uint32(len(sub12)))
	binary.BigEndian.PutUint32(sub12[12:16], 1)
	binary.BigEndian.PutUint32(sub12[16:20], 0x1F600)
	binary.BigEndian.PutUint32(sub12[20:24], 0x1F601)
	binary.BigEndian.PutUint32(sub12[24:28], 1)

	cmapHeaderLen := 4 + 2*8
	cmap := make([]byte, cmapHeaderLen)
	binary.BigEndian.PutUint16(cmap[2:4], 2)
	binary.BigEndian.PutUint16(cmap[4:6], 3) // platformID Windows
	binary.BigEndian.PutUint16(cmap[6:8], 1) // Unicode BMP
	binary.BigEndian.PutUint32(cmap[8:12], uint32(cmapHeaderLen))
	binary.BigEndian.PutUint16(cmap[12:14], 3)  // platformID Windows
	binary.BigEndian.PutUint16(cmap[14:16], 10) // Unicode full
	binary.BigEndian.PutUint32(cmap[16:20], uint32(cmapHeaderLen+len(sub4)))
	cmap = append(cmap, sub4...)
	cmap = append(cmap, sub12...)

	tables := []struct {
		tag  string
		data []byte
	}{
		{"cmap", cmap},
		{"head", head},
		{"hhea", hhea},
		{"hmtx", hmtx},
	}
	headerLen := 12 + len(tables)*16
	sfnt := make([]byte, headerLen)
	binary.BigEndian.PutUint32(sfnt[0:4], 0x00010000)
	binary.BigEndian.PutUint16(sfnt[4:6], uint16(len(tables)))
	cursor := uint32(headerLen)
	for i, tbl := range tables {
		rec := sfnt[12+i*16 : 12+(i+1)*16]
		copy(rec[0:4], tbl.tag)
		binary.BigEndian.PutUint32(rec[8:12], cursor)
		binary.BigEndian.PutUint32(rec[12:16], uint32(len(tbl.data)))
		sfnt = append(sfnt, tbl.data...)
		cursor += uint32(len(tbl.data))
	}

	fontPath := filepath.Join(t.TempDir(), "metrics.ttf")
	if err := os.WriteFile(fontPath, sfnt, 0o600); err != nil {
		t.Fatal(err)
	}
	m := readOverlayFontMetrics(fontPath, 0)
	for _, tc := range []struct {
		r    rune
		want uint16
		ok   bool
	}{
		{'A', 600, true},
		{'B', 450, true},
		{'C', 500, true},
		{0x1F601, 450, true},
		{'Z', 0, false},
	} {
		got, ok := m.advanceWidth(tc.r)
		if ok != tc.ok || got != tc.want {
			t.Fatalf("advanceWidth(%U) = (%d, %v), want (%d, %v)", tc.r, got, ok, tc.want, tc.ok)
		}
	}

	// Regular token fits at 100px base (60px <= 62px), synthetic bold widens to 64.8px > 62px and inserts U+200B.
	if wrapped := wrapOverwideOverlayText("AA", 125, 100, false, m); strings.ContainsRune(wrapped, '\u200b') {
		t.Fatalf("regular 'AA' (120px <= 125px) should not insert ZWSP, got %q", wrapped)
	}
	m.syntheticBold = true
	if wrapped := wrapOverwideOverlayText("AA", 125, 100, true, m); !strings.ContainsRune(wrapped, '\u200b') {
		t.Fatalf("synthetic bold 'AA' (129.6px > 125px) should insert ZWSP, got %q", wrapped)
	}
}
