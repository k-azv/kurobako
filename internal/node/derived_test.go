package node_test

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"image"
	"image/gif"
	"image/jpeg"
	"strings"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

func encodeJPEGBytes(t *testing.T, w, h int) []byte {
	t.Helper()
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, image.NewRGBA(image.Rect(0, 0, w, h)), &jpeg.Options{Quality: 90}); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func encodeGIFBytes(t *testing.T, w, h int) []byte {
	t.Helper()
	var buf bytes.Buffer
	if err := gif.Encode(&buf, image.NewRGBA(image.Rect(0, 0, w, h)), nil); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func createNodeTestProject(t *testing.T, store *platform.Store, id string) {
	t.Helper()
	if _, err := store.Transaction(t.Context(), []sqlite.Statement{{
		SQL:  "INSERT INTO projects(id,name,viewport_x,viewport_y,viewport_zoom,created_at,updated_at) VALUES(?,?,0,0,1,1,1)",
		Args: []any{id, id},
	}}); err != nil {
		t.Fatal(err)
	}
}

func importNodeTestImage(t *testing.T, f *configPlanFixture, projectID, name, mime string, data []byte) asset.Asset {
	t.Helper()
	prepared, err := f.assets.PrepareMedia(f.ctx, projectID, name, mime, bytes.NewReader(data), "image")
	if err != nil {
		t.Fatal(err)
	}
	defer prepared.Release()
	if _, err := f.store.Transaction(f.ctx, prepared.Statements); err != nil {
		t.Fatal(err)
	}
	prepared.Commit()
	return prepared.Asset
}

func TestValidateDerivedImageOperationAndParams(t *testing.T) {
	t.Parallel()
	valid := `{"x":1,"y":2,"width":4,"height":3,"source_width":10,"source_height":8,"aspect_ratio":"4:3"}`
	if err := node.ValidateDerivedImageOperation(node.DerivationOpImageCrop, valid); err != nil {
		t.Fatalf("valid crop params rejected: %v", err)
	}

	for _, tc := range []struct {
		name, op, params, wantCode string
	}{
		{"empty op", "", valid, "unsupported_derivation_operation"},
		{"unknown op", "video_trim", valid, "unsupported_derivation_operation"},
		{"invalid json", node.DerivationOpImageCrop, "{", "invalid_params_json"},
		{"array json", node.DerivationOpImageCrop, "[]", "invalid_params_json"},
		{"null json", node.DerivationOpImageCrop, "null", "invalid_params_json"},
		{"trailing garbage", node.DerivationOpImageCrop, valid + "{}", "invalid_params_json"},
		{"unknown field", node.DerivationOpImageCrop, `{"x":0,"y":0,"width":4,"height":4,"source_width":4,"source_height":4,"aspect_ratio":"1:1","extra":1}`, "invalid_derivation_params"},
		{"missing field", node.DerivationOpImageCrop, `{"x":0,"y":0,"width":4,"height":4,"source_width":4,"source_height":4}`, "invalid_derivation_params"},
		{"float x", node.DerivationOpImageCrop, `{"x":0.5,"y":0,"width":4,"height":4,"source_width":4,"source_height":4,"aspect_ratio":"1:1"}`, "invalid_derivation_params"},
		{"decimal integer syntax", node.DerivationOpImageCrop, `{"x":0.0,"y":0,"width":4,"height":4,"source_width":4,"source_height":4,"aspect_ratio":"1:1"}`, "invalid_derivation_params"},
		{"negative x", node.DerivationOpImageCrop, `{"x":-1,"y":0,"width":4,"height":4,"source_width":4,"source_height":4,"aspect_ratio":"free"}`, "invalid_derivation_params"},
		{"zero width", node.DerivationOpImageCrop, `{"x":0,"y":0,"width":0,"height":4,"source_width":4,"source_height":4,"aspect_ratio":"free"}`, "invalid_derivation_params"},
		{"overflow x+width", node.DerivationOpImageCrop, `{"x":2,"y":0,"width":4,"height":4,"source_width":5,"source_height":5,"aspect_ratio":"free"}`, "invalid_derivation_params"},
		{"overflow y+height", node.DerivationOpImageCrop, `{"x":0,"y":3,"width":4,"height":3,"source_width":5,"source_height":5,"aspect_ratio":"free"}`, "invalid_derivation_params"},
		{"bad aspect ratio", node.DerivationOpImageCrop, `{"x":0,"y":0,"width":4,"height":4,"source_width":4,"source_height":4,"aspect_ratio":"5:4"}`, "invalid_derivation_params"},
	} {
		err := node.ValidateDerivedImageOperation(tc.op, tc.params)
		if got := appErrorCode(t, err).Code; got != tc.wantCode {
			t.Fatalf("%s: code = %q, want %q (err=%v)", tc.name, got, tc.wantCode, err)
		}
	}
}

func TestValidateImageAnnotateOperationAndParams(t *testing.T) {
	t.Parallel()
	valid := `{"source_width":1024,"source_height":768,"annotation_count":3,"tools_used":["text","arrow","brush"]}`
	if err := node.ValidateDerivedImageOperation(node.DerivationOpImageAnnotate, valid); err != nil {
		t.Fatalf("valid annotate params rejected: %v", err)
	}
	allTools := `{"source_width":1,"source_height":1,"annotation_count":5,"tools_used":["text","ellipse","rect","arrow","brush"]}`
	if err := node.ValidateDerivedImageOperation(node.DerivationOpImageAnnotate, allTools); err != nil {
		t.Fatalf("all unique tools annotate params rejected: %v", err)
	}

	for _, tc := range []struct {
		name, params, wantCode string
	}{
		{"invalid json", "{", "invalid_params_json"},
		{"array json", "[]", "invalid_params_json"},
		{"null json", "null", "invalid_params_json"},
		{"trailing garbage", valid + "{}", "invalid_params_json"},
		{"unknown field", `{"source_width":10,"source_height":8,"annotation_count":1,"tools_used":["brush"],"extra":true}`, "invalid_derivation_params"},
		{"missing source_width", `{"source_height":8,"annotation_count":1,"tools_used":["brush"]}`, "invalid_derivation_params"},
		{"missing source_height", `{"source_width":10,"annotation_count":1,"tools_used":["brush"]}`, "invalid_derivation_params"},
		{"missing annotation_count", `{"source_width":10,"source_height":8,"tools_used":["brush"]}`, "invalid_derivation_params"},
		{"missing tools_used", `{"source_width":10,"source_height":8,"annotation_count":1}`, "invalid_derivation_params"},
		{"null tools_used", `{"source_width":10,"source_height":8,"annotation_count":1,"tools_used":null}`, "invalid_derivation_params"},
		{"non-array tools_used", `{"source_width":10,"source_height":8,"annotation_count":1,"tools_used":"brush"}`, "invalid_derivation_params"},
		{"float source_width", `{"source_width":10.5,"source_height":8,"annotation_count":1,"tools_used":["brush"]}`, "invalid_derivation_params"},
		{"decimal integer syntax", `{"source_width":10.0,"source_height":8,"annotation_count":1,"tools_used":["brush"]}`, "invalid_derivation_params"},
		{"zero source_width", `{"source_width":0,"source_height":8,"annotation_count":1,"tools_used":["brush"]}`, "invalid_derivation_params"},
		{"negative source_height", `{"source_width":10,"source_height":-1,"annotation_count":1,"tools_used":["brush"]}`, "invalid_derivation_params"},
		{"zero annotation_count", `{"source_width":10,"source_height":8,"annotation_count":0,"tools_used":["brush"]}`, "invalid_derivation_params"},
		{"negative annotation_count", `{"source_width":10,"source_height":8,"annotation_count":-2,"tools_used":["brush"]}`, "invalid_derivation_params"},
		{"empty tools_used", `{"source_width":10,"source_height":8,"annotation_count":1,"tools_used":[]}`, "invalid_derivation_params"},
		{"null element in tools_used", `{"source_width":10,"source_height":8,"annotation_count":2,"tools_used":["brush",null]}`, "invalid_derivation_params"},
		{"unknown tool", `{"source_width":10,"source_height":8,"annotation_count":1,"tools_used":["mosaic"]}`, "invalid_derivation_params"},
		{"duplicate tool", `{"source_width":10,"source_height":8,"annotation_count":3,"tools_used":["brush","arrow","brush"]}`, "invalid_derivation_params"},
		{"more tools than annotations", `{"source_width":10,"source_height":8,"annotation_count":1,"tools_used":["brush","arrow"]}`, "invalid_derivation_params"},
	} {
		err := node.ValidateDerivedImageOperation(node.DerivationOpImageAnnotate, tc.params)
		if got := appErrorCode(t, err).Code; got != tc.wantCode {
			t.Fatalf("%s: code = %q, want %q (err=%v)", tc.name, got, tc.wantCode, err)
		}
	}
}

// serial: 修改全局界面语言存储，禁止并行执行
func TestPrepareDerivedImageNodeNamingSanitizationAndDefaults(t *testing.T) {
	previousLocale := testLocale.Load()
	testLocale.Store("zh-Hans")
	t.Cleanup(func() { testLocale.Store(previousLocale) })

	f := newConfigPlanFixture(t)
	createNodeTestProject(t, f.store, "proj-a")
	srcAsset := importNodeTestImage(t, f, "proj-a", "orig.png", "image/png", testkit.PNG(10, 8))
	srcNode := node.NewNode("proj-a", "image")
	srcNode.Name = `镜头:01/测试`
	srcNode.CurrentAssetID = srcAsset.ID
	srcNode.TypeLocked = true
	srcStmts, err := f.nodes.CreateNodeStatements(srcNode)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.Transaction(f.ctx, srcStmts); err != nil {
		t.Fatal(err)
	}

	params := `{"x":1,"y":2,"width":4,"height":3,"source_width":10,"source_height":8,"aspect_ratio":"4:3"}`
	cropOnce := func(src node.Node) node.PreparedDerivedImageNode {
		t.Helper()
		prepared, err := f.nodes.PrepareImageMediaFromReader(f.ctx, "proj-a", "raw.png", "image/png", bytes.NewReader(testkit.PNG(4, 3)))
		if err != nil {
			t.Fatal(err)
		}
		defer prepared.Release()
		var out node.PreparedDerivedImageNode
		err = f.store.WithWrite(f.ctx, func(ctx context.Context) error {
			var prepErr error
			out, prepErr = f.nodes.PrepareDerivedImageNodeStatements(ctx, "proj-a", src.ID, srcAsset.ID, prepared, node.DerivationOpImageCrop, params)
			if prepErr != nil {
				return prepErr
			}
			_, prepErr = f.store.Transaction(ctx, out.Statements)
			if prepErr == nil {
				prepared.Commit()
			}
			return prepErr
		})
		if err != nil {
			t.Fatal(err)
		}
		return out
	}

	first := cropOnce(srcNode)
	if first.Node.Name != "镜头:01/测试 裁剪" || !first.Node.NameIsAuto ||
		!first.Node.TypeLocked || first.Node.SelectedVersionID != "" ||
		first.Node.NextVersionNumber != 1 || first.SourceNodeID != srcNode.ID {
		t.Fatalf("first derived node = %#v", first)
	}
	if first.Node.Media == nil || first.Node.Media.Name != "镜头-01-测试-crop.png" ||
		!first.Node.Media.HasDerivation || first.Node.Media.HasMetadata {
		t.Fatalf("first media = %#v", first.Node.Media)
	}
	if first.Node.Config == nil || first.Node.Config.ModelID == "" ||
		len(first.Node.Config.References) != 1 ||
		first.Node.Config.References[0].Kind != "node_reference" ||
		first.Node.Config.References[0].SourceNodeID != srcNode.ID {
		t.Fatalf("first config = %#v", first.Node.Config)
	}

	second := cropOnce(srcNode)
	if second.Node.Name != "镜头:01/测试 裁剪 2" || !second.Node.NameIsAuto {
		t.Fatalf("second derived node name = %q (auto=%v), want incremented crop name", second.Node.Name, second.Node.NameIsAuto)
	}

	// 空源节点名回退为图片类型默认前缀
	emptyNameNode := node.NewNode("proj-a", "image")
	emptyNameNode.Name = "   "
	emptyNameNode.CurrentAssetID = srcAsset.ID
	emptyNameNode.TypeLocked = true
	emptyStmts, err := f.nodes.CreateNodeStatements(emptyNameNode)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.Transaction(f.ctx, emptyStmts); err != nil {
		t.Fatal(err)
	}
	fallback := cropOnce(emptyNameNode)
	if fallback.Node.Name != "图片 裁剪" || fallback.Node.Media == nil || fallback.Node.Media.Name != "图片-crop.png" {
		t.Fatalf("empty-name derived node = %#v media=%#v", fallback.Node, fallback.Node.Media)
	}

	deriv, err := f.assets.GetAssetDerivation(f.ctx, first.Node.CurrentAssetID)
	if err != nil || deriv == nil {
		t.Fatalf("derivation = %#v, err=%v", deriv, err)
	}
	var savedParams node.ImageCropParams
	if err := json.Unmarshal([]byte(deriv.ParamsJSON), &savedParams); err != nil {
		t.Fatal(err)
	}
	if deriv.Operation != node.DerivationOpImageCrop ||
		savedParams != (node.ImageCropParams{X: 1, Y: 2, Width: 4, Height: 3, SourceWidth: 10, SourceHeight: 8, AspectRatio: "4:3"}) ||
		len(deriv.Inputs) != 1 || deriv.Inputs[0].InputAssetID != srcAsset.ID || deriv.Inputs[0].Role != "source" {
		t.Fatalf("derivation record = %#v", deriv)
	}
}

func encodeJPEGWithEXIFOrientation(t *testing.T, w, h int, orientation uint16, bigEndian bool) []byte {
	t.Helper()
	raw := encodeJPEGBytes(t, w, h)
	if len(raw) < 2 || raw[0] != 0xFF || raw[1] != 0xD8 {
		t.Fatalf("unexpected JPEG header")
	}
	var order binary.ByteOrder = binary.LittleEndian
	byteOrderTag := []byte("II")
	if bigEndian {
		order = binary.BigEndian
		byteOrderTag = []byte("MM")
	}
	// APP1 payload: "Exif\0\0" + 8-byte TIFF header + 2-byte IFD count + 12-byte Orientation entry + 4-byte next IFD
	payload := make([]byte, 6+8+2+12+4)
	copy(payload[0:6], "Exif\x00\x00")
	copy(payload[6:8], byteOrderTag)
	order.PutUint16(payload[8:10], 0x002A)
	order.PutUint32(payload[10:14], 8)
	order.PutUint16(payload[14:16], 1)
	order.PutUint16(payload[16:18], 0x0112)
	order.PutUint16(payload[18:20], 3)
	order.PutUint32(payload[20:24], 1)
	order.PutUint16(payload[24:26], orientation)
	var out bytes.Buffer
	out.Write(raw[:2])
	out.Write([]byte{0xFF, 0xE1})
	var lenBuf [2]byte
	binary.BigEndian.PutUint16(lenBuf[:], uint16(len(payload)+2))
	out.Write(lenBuf[:])
	out.Write(payload)
	out.Write(raw[2:])
	return out.Bytes()
}

func TestPrepareDerivedImageNodeJPEGEXIFOrientation(t *testing.T) {
	t.Parallel()
	f := newConfigPlanFixture(t)
	createNodeTestProject(t, f.store, "proj-exif")

	srcNode := node.NewNode("proj-exif", "image")
	srcNode.Name = "Portrait"
	srcNode.TypeLocked = true
	rot6LE := importNodeTestImage(t, f, "proj-exif", "rot6-le.jpg", "image/jpeg", encodeJPEGWithEXIFOrientation(t, 40, 20, 6, false))
	rot8BE := importNodeTestImage(t, f, "proj-exif", "rot8-be.jpg", "image/jpeg", encodeJPEGWithEXIFOrientation(t, 40, 20, 8, true))
	rot1 := importNodeTestImage(t, f, "proj-exif", "rot1.jpg", "image/jpeg", encodeJPEGWithEXIFOrientation(t, 40, 20, 1, false))
	plain := importNodeTestImage(t, f, "proj-exif", "plain.jpg", "image/jpeg", encodeJPEGBytes(t, 40, 20))
	srcNode.CurrentAssetID = rot6LE.ID
	srcStmts, err := f.nodes.CreateNodeStatements(srcNode)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.Transaction(f.ctx, srcStmts); err != nil {
		t.Fatal(err)
	}

	swappedParams := `{"x":0,"y":0,"width":10,"height":20,"source_width":20,"source_height":40,"aspect_ratio":"free"}`
	attempt := func(src asset.Asset, params string) error {
		prepared, err := f.nodes.PrepareImageMediaFromReader(f.ctx, "proj-exif", "crop.jpg", "image/jpeg", bytes.NewReader(encodeJPEGBytes(t, 10, 20)))
		if err != nil {
			return err
		}
		defer prepared.Release()
		return f.store.WithWrite(f.ctx, func(ctx context.Context) error {
			out, prepErr := f.nodes.PrepareDerivedImageNodeStatements(ctx, "proj-exif", srcNode.ID, src.ID, prepared, node.DerivationOpImageCrop, params)
			if prepErr != nil {
				return prepErr
			}
			_, prepErr = f.store.Transaction(ctx, out.Statements)
			if prepErr == nil {
				prepared.Commit()
			}
			return prepErr
		})
	}

	if err := attempt(rot6LE, swappedParams); err != nil {
		t.Fatalf("EXIF Orientation=6 (LE) swapped source dims rejected: %v", err)
	}
	if err := attempt(rot8BE, swappedParams); err != nil {
		t.Fatalf("EXIF Orientation=8 (BE) swapped source dims rejected: %v", err)
	}
	for _, tc := range []struct {
		name string
		src  asset.Asset
	}{
		{"orientation 1", rot1},
		{"no exif", plain},
	} {
		if got := appErrorCode(t, attempt(tc.src, swappedParams)).Code; got != "invalid_derivation_params" {
			t.Fatalf("%s: code = %q, want invalid_derivation_params", tc.name, got)
		}
	}
}

func TestPrepareDerivedImageNodeMIMEAndBoundaryChecks(t *testing.T) {
	t.Parallel()
	f := newConfigPlanFixture(t)
	createNodeTestProject(t, f.store, "proj-a")
	createNodeTestProject(t, f.store, "proj-b")

	pngSrc := importNodeTestImage(t, f, "proj-a", "src.png", "image/png", testkit.PNG(6, 6))
	jpgSrc := importNodeTestImage(t, f, "proj-a", "src.jpg", "image/jpeg", encodeJPEGBytes(t, 6, 6))
	gifSrc := importNodeTestImage(t, f, "proj-a", "src.gif", "image/gif", encodeGIFBytes(t, 6, 6))

	srcNode := node.NewNode("proj-a", "image")
	srcNode.Name = "Source"
	srcNode.CurrentAssetID = pngSrc.ID
	srcNode.TypeLocked = true
	srcStmts, err := f.nodes.CreateNodeStatements(srcNode)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.Transaction(f.ctx, srcStmts); err != nil {
		t.Fatal(err)
	}
	validParams := `{"x":0,"y":0,"width":4,"height":4,"source_width":6,"source_height":6,"aspect_ratio":"1:1"}`

	attempt := func(sourceAsset asset.Asset, outName, outMIME string, outBytes []byte, params string) error {
		prepared, err := f.nodes.PrepareImageMediaFromReader(f.ctx, "proj-a", outName, outMIME, bytes.NewReader(outBytes))
		if err != nil {
			return err
		}
		defer prepared.Release()
		return f.store.WithWrite(f.ctx, func(ctx context.Context) error {
			out, prepErr := f.nodes.PrepareDerivedImageNodeStatements(ctx, "proj-a", srcNode.ID, sourceAsset.ID, prepared, node.DerivationOpImageCrop, params)
			if prepErr != nil {
				return prepErr
			}
			_, prepErr = f.store.Transaction(ctx, out.Statements)
			if prepErr == nil {
				prepared.Commit()
			}
			return prepErr
		})
	}

	if err := attempt(gifSrc, "out.png", "image/png", testkit.PNG(4, 4), validParams); err != nil {
		t.Fatalf("GIF source -> PNG output rejected: %v", err)
	}
	if err := attempt(jpgSrc, "out.jpg", "image/jpeg", encodeJPEGBytes(t, 4, 4), validParams); err != nil {
		t.Fatalf("JPEG source -> JPEG output rejected: %v", err)
	}

	for _, tc := range []struct {
		name     string
		src      asset.Asset
		outName  string
		outMIME  string
		outBytes []byte
		params   string
		wantCode string
	}{
		{"png->gif", pngSrc, "out.gif", "image/gif", encodeGIFBytes(t, 4, 4), validParams, "derivation_output_format_mismatch"},
		{"png->jpeg", pngSrc, "out.jpg", "image/jpeg", encodeJPEGBytes(t, 4, 4), validParams, "derivation_output_format_mismatch"},
		{"gif->jpeg", gifSrc, "out.jpg", "image/jpeg", encodeJPEGBytes(t, 4, 4), validParams, "derivation_output_format_mismatch"},
		{"jpeg->png", jpgSrc, "out.png", "image/png", testkit.PNG(4, 4), validParams, "derivation_output_format_mismatch"},
		{"source size mismatch", pngSrc, "out.png", "image/png", testkit.PNG(4, 4), `{"x":0,"y":0,"width":4,"height":4,"source_width":8,"source_height":6,"aspect_ratio":"1:1"}`, "invalid_derivation_params"},
		{"output size mismatch", pngSrc, "out.png", "image/png", testkit.PNG(3, 4), validParams, "invalid_derivation_params"},
	} {
		err := attempt(tc.src, tc.outName, tc.outMIME, tc.outBytes, tc.params)
		if got := appErrorCode(t, err).Code; got != tc.wantCode {
			t.Fatalf("%s: code = %q, want %q (err=%v)", tc.name, got, tc.wantCode, err)
		}
	}
}

// serial: 修改全局界面语言存储，禁止并行执行
func TestPrepareDerivedImageNodeAnnotateNamingAndCanonicalParams(t *testing.T) {
	previousLocale := testLocale.Load()
	t.Cleanup(func() { testLocale.Store(previousLocale) })

	f := newConfigPlanFixture(t)
	createNodeTestProject(t, f.store, "proj-ann")
	srcAsset := importNodeTestImage(t, f, "proj-ann", "orig.png", "image/png", testkit.PNG(10, 8))

	runAnnotate := func(src node.Node, params string) node.PreparedDerivedImageNode {
		t.Helper()
		prepared, err := f.nodes.PrepareImageMediaFromReader(f.ctx, "proj-ann", "raw.png", "image/png", bytes.NewReader(testkit.PNG(10, 8)))
		if err != nil {
			t.Fatal(err)
		}
		defer prepared.Release()
		var out node.PreparedDerivedImageNode
		err = f.store.WithWrite(f.ctx, func(ctx context.Context) error {
			var prepErr error
			out, prepErr = f.nodes.PrepareDerivedImageNodeStatements(ctx, "proj-ann", src.ID, srcAsset.ID, prepared, node.DerivationOpImageAnnotate, params)
			if prepErr != nil {
				return prepErr
			}
			_, prepErr = f.store.Transaction(ctx, out.Statements)
			if prepErr == nil {
				prepared.Commit()
			}
			return prepErr
		})
		if err != nil {
			t.Fatal(err)
		}
		return out
	}

	makeSourceNode := func(name string) node.Node {
		t.Helper()
		src := node.NewNode("proj-ann", "image")
		src.Name = name
		src.CurrentAssetID = srcAsset.ID
		src.TypeLocked = true
		stmts, err := f.nodes.CreateNodeStatements(src)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.store.Transaction(f.ctx, stmts); err != nil {
			t.Fatal(err)
		}
		return src
	}

	rawParams := `{"tools_used":["text","arrow","brush"],"annotation_count":4,"source_height":8,"source_width":10}`
	const wantCanonical = `{"source_width":10,"source_height":8,"annotation_count":4,"tools_used":["brush","arrow","text"]}`

	testLocale.Store("zh-Hans")
	zhSrc := makeSourceNode(`镜头:01/测试`)
	zhFirst := runAnnotate(zhSrc, rawParams)
	if zhFirst.Node.Name != "镜头:01/测试 批注" || !zhFirst.Node.NameIsAuto ||
		!zhFirst.Node.TypeLocked || zhFirst.Node.SelectedVersionID != "" ||
		zhFirst.Node.NextVersionNumber != 1 || zhFirst.SourceNodeID != zhSrc.ID {
		t.Fatalf("zh first annotate node = %#v", zhFirst)
	}
	if zhFirst.Node.Media == nil || zhFirst.Node.Media.Name != "镜头-01-测试-annotate.png" ||
		!zhFirst.Node.Media.HasDerivation || zhFirst.Node.Media.HasMetadata {
		t.Fatalf("zh first media = %#v", zhFirst.Node.Media)
	}
	if zhFirst.Node.Config == nil || len(zhFirst.Node.Config.References) != 1 ||
		zhFirst.Node.Config.References[0].Kind != "node_reference" ||
		zhFirst.Node.Config.References[0].SourceNodeID != zhSrc.ID {
		t.Fatalf("zh first config = %#v", zhFirst.Node.Config)
	}
	zhSecond := runAnnotate(zhSrc, rawParams)
	if zhSecond.Node.Name != "镜头:01/测试 批注 2" || !zhSecond.Node.NameIsAuto {
		t.Fatalf("zh second annotate name = %q (auto=%v), want incremented name", zhSecond.Node.Name, zhSecond.Node.NameIsAuto)
	}
	zhEmpty := runAnnotate(makeSourceNode("   "), rawParams)
	if zhEmpty.Node.Name != "图片 批注" || zhEmpty.Node.Media == nil || zhEmpty.Node.Media.Name != "图片-annotate.png" {
		t.Fatalf("zh empty-name annotate node = %#v media=%#v", zhEmpty.Node, zhEmpty.Node.Media)
	}

	deriv, err := f.assets.GetAssetDerivation(f.ctx, zhFirst.Node.CurrentAssetID)
	if err != nil || deriv == nil {
		t.Fatalf("derivation = %#v, err=%v", deriv, err)
	}
	if deriv.Operation != node.DerivationOpImageAnnotate || deriv.ParamsJSON != wantCanonical ||
		len(deriv.Inputs) != 1 || deriv.Inputs[0].InputAssetID != srcAsset.ID || deriv.Inputs[0].Role != "source" {
		t.Fatalf("derivation record = %#v, want canonical %s", deriv, wantCanonical)
	}

	testLocale.Store("en")
	enSrc := makeSourceNode("Shot 1")
	enFirst := runAnnotate(enSrc, rawParams)
	if enFirst.Node.Name != "Shot 1 Annotate" || !enFirst.Node.NameIsAuto ||
		enFirst.Node.Media == nil || enFirst.Node.Media.Name != "Shot 1-annotate.png" {
		t.Fatalf("en first annotate node = %#v media=%#v", enFirst.Node, enFirst.Node.Media)
	}
	enSecond := runAnnotate(enSrc, rawParams)
	if enSecond.Node.Name != "Shot 1 Annotate 2" || !enSecond.Node.NameIsAuto {
		t.Fatalf("en second annotate name = %q (auto=%v), want incremented name", enSecond.Node.Name, enSecond.Node.NameIsAuto)
	}
	enEmpty := runAnnotate(makeSourceNode(""), rawParams)
	if enEmpty.Node.Name != "Image Annotate" || enEmpty.Node.Media == nil || enEmpty.Node.Media.Name != "Image-annotate.png" {
		t.Fatalf("en empty-name annotate node = %#v media=%#v", enEmpty.Node, enEmpty.Node.Media)
	}
}

func TestPrepareDerivedImageNodeAnnotateEXIFAndMIMEChecks(t *testing.T) {
	t.Parallel()
	f := newConfigPlanFixture(t)
	createNodeTestProject(t, f.store, "proj-ann-checks")

	pngSrc := importNodeTestImage(t, f, "proj-ann-checks", "src.png", "image/png", testkit.PNG(10, 8))
	jpgSrc := importNodeTestImage(t, f, "proj-ann-checks", "src.jpg", "image/jpeg", encodeJPEGBytes(t, 10, 8))
	gifSrc := importNodeTestImage(t, f, "proj-ann-checks", "src.gif", "image/gif", encodeGIFBytes(t, 10, 8))
	rot6LE := importNodeTestImage(t, f, "proj-ann-checks", "rot6-le.jpg", "image/jpeg", encodeJPEGWithEXIFOrientation(t, 40, 20, 6, false))
	rot8BE := importNodeTestImage(t, f, "proj-ann-checks", "rot8-be.jpg", "image/jpeg", encodeJPEGWithEXIFOrientation(t, 40, 20, 8, true))
	rot1 := importNodeTestImage(t, f, "proj-ann-checks", "rot1.jpg", "image/jpeg", encodeJPEGWithEXIFOrientation(t, 40, 20, 1, false))
	plain := importNodeTestImage(t, f, "proj-ann-checks", "plain.jpg", "image/jpeg", encodeJPEGBytes(t, 40, 20))

	srcNode := node.NewNode("proj-ann-checks", "image")
	srcNode.Name = "Source"
	srcNode.CurrentAssetID = pngSrc.ID
	srcNode.TypeLocked = true
	srcStmts, err := f.nodes.CreateNodeStatements(srcNode)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.Transaction(f.ctx, srcStmts); err != nil {
		t.Fatal(err)
	}

	attempt := func(sourceAsset asset.Asset, outName, outMIME string, outBytes []byte, params string) error {
		prepared, err := f.nodes.PrepareImageMediaFromReader(f.ctx, "proj-ann-checks", outName, outMIME, bytes.NewReader(outBytes))
		if err != nil {
			return err
		}
		defer prepared.Release()
		return f.store.WithWrite(f.ctx, func(ctx context.Context) error {
			out, prepErr := f.nodes.PrepareDerivedImageNodeStatements(ctx, "proj-ann-checks", srcNode.ID, sourceAsset.ID, prepared, node.DerivationOpImageAnnotate, params)
			if prepErr != nil {
				return prepErr
			}
			_, prepErr = f.store.Transaction(ctx, out.Statements)
			if prepErr == nil {
				prepared.Commit()
			}
			return prepErr
		})
	}

	swappedParams := `{"source_width":20,"source_height":40,"annotation_count":1,"tools_used":["arrow"]}`
	if err := attempt(rot6LE, "ann.jpg", "image/jpeg", encodeJPEGBytes(t, 20, 40), swappedParams); err != nil {
		t.Fatalf("EXIF Orientation=6 (LE) annotate rejected: %v", err)
	}
	if err := attempt(rot8BE, "ann.jpg", "image/jpeg", encodeJPEGBytes(t, 20, 40), swappedParams); err != nil {
		t.Fatalf("EXIF Orientation=8 (BE) annotate rejected: %v", err)
	}
	for _, tc := range []struct {
		name string
		src  asset.Asset
	}{
		{"orientation 1", rot1},
		{"no exif", plain},
	} {
		if got := appErrorCode(t, attempt(tc.src, "ann.jpg", "image/jpeg", encodeJPEGBytes(t, 20, 40), swappedParams)).Code; got != "invalid_derivation_params" {
			t.Fatalf("%s: code = %q, want invalid_derivation_params", tc.name, got)
		}
	}

	validParams := `{"source_width":10,"source_height":8,"annotation_count":2,"tools_used":["ellipse","rect"]}`
	if err := attempt(gifSrc, "out.png", "image/png", testkit.PNG(10, 8), validParams); err != nil {
		t.Fatalf("GIF source -> PNG annotate rejected: %v", err)
	}
	if err := attempt(jpgSrc, "out.jpg", "image/jpeg", encodeJPEGBytes(t, 10, 8), validParams); err != nil {
		t.Fatalf("JPEG source -> JPEG annotate rejected: %v", err)
	}
	for _, tc := range []struct {
		name     string
		src      asset.Asset
		outName  string
		outMIME  string
		outBytes []byte
		params   string
		wantCode string
	}{
		{"png->gif", pngSrc, "out.gif", "image/gif", encodeGIFBytes(t, 10, 8), validParams, "derivation_output_format_mismatch"},
		{"png->jpeg", pngSrc, "out.jpg", "image/jpeg", encodeJPEGBytes(t, 10, 8), validParams, "derivation_output_format_mismatch"},
		{"gif->jpeg", gifSrc, "out.jpg", "image/jpeg", encodeJPEGBytes(t, 10, 8), validParams, "derivation_output_format_mismatch"},
		{"jpeg->png", jpgSrc, "out.png", "image/png", testkit.PNG(10, 8), validParams, "derivation_output_format_mismatch"},
		{"source size mismatch", pngSrc, "out.png", "image/png", testkit.PNG(12, 8), `{"source_width":12,"source_height":8,"annotation_count":1,"tools_used":["brush"]}`, "invalid_derivation_params"},
		{"output size mismatch", pngSrc, "out.png", "image/png", testkit.PNG(8, 8), validParams, "invalid_derivation_params"},
	} {
		if got := appErrorCode(t, attempt(tc.src, tc.outName, tc.outMIME, tc.outBytes, tc.params)).Code; got != tc.wantCode {
			t.Fatalf("%s: code = %q, want %q", tc.name, got, tc.wantCode)
		}
	}
}

// serial: 修改全局界面语言存储，禁止并行执行
func TestValidateAndPrepareImageInpaintDerivation(t *testing.T) {
	previousLocale := testLocale.Load()
	testLocale.Store("zh-Hans")
	t.Cleanup(func() { testLocale.Store(previousLocale) })

	valid := `{"prompt":"  把杯子换成花束  ","provider_id":"prov-1","provider_name":"MiniMax","model_id":"MiniMax-H3-Image","model_display_name":"MiniMax H3 Image","resolution":"2K","source_width":10,"source_height":8,"mask_bounds":{"x":1,"y":2,"width":4,"height":3},"mask_coverage":0.15}`
	if err := node.ValidateDerivedImageOperation(node.DerivationOpImageInpaint, valid); err != nil {
		t.Fatalf("valid inpaint params rejected: %v", err)
	}
	prompt4000 := strings.Repeat("画", 3999) + "🎨"
	valid4000 := `{"prompt":"` + prompt4000 + `","provider_id":"prov-1","provider_name":"MiniMax","model_id":"MiniMax-H3-Image","model_display_name":"MiniMax H3 Image","resolution":"1K","source_width":10,"source_height":8,"mask_bounds":{"x":0,"y":0,"width":10,"height":8},"mask_coverage":1}`
	if err := node.ValidateDerivedImageOperation(node.DerivationOpImageInpaint, valid4000); err != nil {
		t.Fatalf("4000-rune inpaint prompt rejected: %v", err)
	}

	for _, tc := range []struct {
		name, params, wantCode string
	}{
		{"invalid json", "{", "invalid_params_json"},
		{"null json", "null", "invalid_params_json"},
		{"trailing garbage", valid + "{}", "invalid_params_json"},
		{"unknown field", `{"prompt":"ok","provider_id":"p","provider_name":"P","model_id":"m","model_display_name":"M","resolution":"1K","source_width":4,"source_height":4,"mask_bounds":{"x":0,"y":0,"width":2,"height":2},"mask_coverage":0.25,"extra":true}`, "invalid_derivation_params"},
		{"missing model_display_name", `{"prompt":"ok","provider_id":"p","provider_name":"P","model_id":"m","resolution":"1K","source_width":4,"source_height":4,"mask_bounds":{"x":0,"y":0,"width":2,"height":2},"mask_coverage":0.25}`, "invalid_derivation_params"},
		{"blank model_display_name", `{"prompt":"ok","provider_id":"p","provider_name":"P","model_id":"m","model_display_name":"   ","resolution":"1K","source_width":4,"source_height":4,"mask_bounds":{"x":0,"y":0,"width":2,"height":2},"mask_coverage":0.25}`, "invalid_derivation_params"},
		{"blank prompt", `{"prompt":"   ","provider_id":"p","provider_name":"P","model_id":"m","model_display_name":"M","resolution":"1K","source_width":4,"source_height":4,"mask_bounds":{"x":0,"y":0,"width":2,"height":2},"mask_coverage":0.25}`, "invalid_derivation_params"},
		{"prompt 4001 runes", `{"prompt":"` + strings.Repeat("字", 4001) + `","provider_id":"p","provider_name":"P","model_id":"m","model_display_name":"M","resolution":"1K","source_width":4,"source_height":4,"mask_bounds":{"x":0,"y":0,"width":2,"height":2},"mask_coverage":0.25}`, "invalid_derivation_params"},
		{"bad resolution", `{"prompt":"ok","provider_id":"p","provider_name":"P","model_id":"m","model_display_name":"M","resolution":"8K","source_width":4,"source_height":4,"mask_bounds":{"x":0,"y":0,"width":2,"height":2},"mask_coverage":0.25}`, "invalid_derivation_params"},
		{"mask bounds overflow", `{"prompt":"ok","provider_id":"p","provider_name":"P","model_id":"m","model_display_name":"M","resolution":"1K","source_width":4,"source_height":4,"mask_bounds":{"x":3,"y":0,"width":2,"height":2},"mask_coverage":0.25}`, "invalid_derivation_params"},
		{"mask bounds zero width", `{"prompt":"ok","provider_id":"p","provider_name":"P","model_id":"m","model_display_name":"M","resolution":"1K","source_width":4,"source_height":4,"mask_bounds":{"x":0,"y":0,"width":0,"height":2},"mask_coverage":0.25}`, "invalid_derivation_params"},
		{"mask coverage zero", `{"prompt":"ok","provider_id":"p","provider_name":"P","model_id":"m","model_display_name":"M","resolution":"1K","source_width":4,"source_height":4,"mask_bounds":{"x":0,"y":0,"width":2,"height":2},"mask_coverage":0}`, "invalid_derivation_params"},
		{"mask coverage above 1", `{"prompt":"ok","provider_id":"p","provider_name":"P","model_id":"m","model_display_name":"M","resolution":"1K","source_width":4,"source_height":4,"mask_bounds":{"x":0,"y":0,"width":2,"height":2},"mask_coverage":1.01}`, "invalid_derivation_params"},
	} {
		err := node.ValidateDerivedImageOperation(node.DerivationOpImageInpaint, tc.params)
		if got := appErrorCode(t, err).Code; got != tc.wantCode {
			t.Fatalf("%s: code = %q, want %q (err=%v)", tc.name, got, tc.wantCode, err)
		}
	}

	f := newConfigPlanFixture(t)
	createNodeTestProject(t, f.store, "proj-inpaint")
	jpgSrc := importNodeTestImage(t, f, "proj-inpaint", "src.jpg", "image/jpeg", encodeJPEGBytes(t, 10, 8))
	pngSrc := importNodeTestImage(t, f, "proj-inpaint", "src.png", "image/png", testkit.PNG(10, 8))
	gifSrc := importNodeTestImage(t, f, "proj-inpaint", "src.gif", "image/gif", encodeGIFBytes(t, 10, 8))
	rot6Src := importNodeTestImage(t, f, "proj-inpaint", "rot6.jpg", "image/jpeg", encodeJPEGWithEXIFOrientation(t, 40, 20, 6, false))
	rot1Src := importNodeTestImage(t, f, "proj-inpaint", "rot1.jpg", "image/jpeg", encodeJPEGWithEXIFOrientation(t, 40, 20, 1, false))

	srcNode := node.NewNode("proj-inpaint", "image")
	srcNode.Name = `镜头:01/测试`
	srcNode.CurrentAssetID = jpgSrc.ID
	srcNode.TypeLocked = true
	srcStmts, err := f.nodes.CreateNodeStatements(srcNode)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.Transaction(f.ctx, srcStmts); err != nil {
		t.Fatal(err)
	}

	runInpaint := func(target node.Node, src asset.Asset, outName, outMIME string, outBytes []byte, params string) (node.PreparedDerivedImageNode, error) {
		prepared, err := f.nodes.PrepareImageMediaFromReader(f.ctx, "proj-inpaint", outName, outMIME, bytes.NewReader(outBytes))
		if err != nil {
			return node.PreparedDerivedImageNode{}, err
		}
		defer prepared.Release()
		var out node.PreparedDerivedImageNode
		err = f.store.WithWrite(f.ctx, func(ctx context.Context) error {
			var prepErr error
			out, prepErr = f.nodes.PrepareDerivedImageNodeStatements(ctx, "proj-inpaint", target.ID, src.ID, prepared, node.DerivationOpImageInpaint, params)
			if prepErr != nil {
				return prepErr
			}
			_, prepErr = f.store.Transaction(ctx, out.Statements)
			if prepErr == nil {
				prepared.Commit()
			}
			return prepErr
		})
		return out, err
	}

	// JPEG / PNG / GIF 源图全部强制要求无损 image/png 输出
	first, err := runInpaint(srcNode, jpgSrc, "out.png", "image/png", testkit.PNG(10, 8), valid)
	if err != nil {
		t.Fatalf("JPEG->PNG inpaint failed: %v", err)
	}
	if first.Node.Name != "镜头:01/测试 局部重绘" || !first.Node.NameIsAuto ||
		first.Node.Media == nil || first.Node.Media.Name != "镜头-01-测试-inpaint.png" ||
		!first.Node.Media.HasDerivation || first.Node.Media.HasMetadata {
		t.Fatalf("first inpaint node = %#v media=%#v", first.Node, first.Node.Media)
	}
	deriv, err := f.assets.GetAssetDerivation(f.ctx, first.Node.CurrentAssetID)
	if err != nil || deriv == nil {
		t.Fatalf("inpaint derivation = %#v, err=%v", deriv, err)
	}
	var saved node.ImageInpaintParams
	if err := json.Unmarshal([]byte(deriv.ParamsJSON), &saved); err != nil {
		t.Fatal(err)
	}
	if deriv.Operation != node.DerivationOpImageInpaint || saved.Prompt != "把杯子换成花束" ||
		saved.ModelDisplayName != "MiniMax H3 Image" || saved.Resolution != "2K" ||
		saved.MaskBounds != (node.ImageInpaintMaskBounds{X: 1, Y: 2, Width: 4, Height: 3}) || saved.MaskCoverage != 0.15 {
		t.Fatalf("saved inpaint derivation = %#v params=%#v", deriv, saved)
	}

	second, err := runInpaint(srcNode, pngSrc, "out.png", "image/png", testkit.PNG(10, 8), valid)
	if err != nil || second.Node.Name != "镜头:01/测试 局部重绘 2" {
		t.Fatalf("second PNG->PNG inpaint = %#v err=%v", second.Node, err)
	}
	if _, err := runInpaint(srcNode, gifSrc, "out.png", "image/png", testkit.PNG(10, 8), valid); err != nil {
		t.Fatalf("GIF->PNG inpaint failed: %v", err)
	}
	// 空源节点名回退图片默认前缀
	emptyNameNode := node.NewNode("proj-inpaint", "image")
	emptyNameNode.Name = "   "
	emptyNameNode.CurrentAssetID = pngSrc.ID
	emptyNameNode.TypeLocked = true
	emptyStmts, err := f.nodes.CreateNodeStatements(emptyNameNode)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.Transaction(f.ctx, emptyStmts); err != nil {
		t.Fatal(err)
	}
	fallback, err := runInpaint(emptyNameNode, pngSrc, "out.png", "image/png", testkit.PNG(10, 8), valid)
	if err != nil || fallback.Node.Name != "图片 局部重绘" || fallback.Node.Media == nil || fallback.Node.Media.Name != "图片-inpaint.png" {
		t.Fatalf("empty-name inpaint node = %#v media=%#v err=%v", fallback.Node, fallback.Node.Media, err)
	}
	for _, tc := range []struct {
		name     string
		src      asset.Asset
		outName  string
		outMIME  string
		outBytes []byte
		params   string
		wantCode string
	}{
		{"jpeg->jpeg rejected", jpgSrc, "out.jpg", "image/jpeg", encodeJPEGBytes(t, 10, 8), valid, "derivation_output_format_mismatch"},
		{"png->gif rejected", pngSrc, "out.gif", "image/gif", encodeGIFBytes(t, 10, 8), valid, "derivation_output_format_mismatch"},
		{"output size mismatch", pngSrc, "out.png", "image/png", testkit.PNG(9, 8), valid, "invalid_derivation_params"},
	} {
		_, err := runInpaint(srcNode, tc.src, tc.outName, tc.outMIME, tc.outBytes, tc.params)
		if got := appErrorCode(t, err).Code; got != tc.wantCode {
			t.Fatalf("%s: code = %q, want %q (err=%v)", tc.name, got, tc.wantCode, err)
		}
	}

	// EXIF Orientation=6 竖拍 JPEG (编码 40x20，显示 20x40)：严格仅接受 (20, 40)，显式拒绝未旋转 (40, 20)
	rotatedParams := `{"prompt":"fix","provider_id":"p","provider_name":"MiniMax","model_id":"MiniMax-H3-Image","model_display_name":"MiniMax H3 Image","resolution":"1K","source_width":20,"source_height":40,"mask_bounds":{"x":0,"y":0,"width":10,"height":10},"mask_coverage":0.125}`
	unrotatedParams := `{"prompt":"fix","provider_id":"p","provider_name":"MiniMax","model_id":"MiniMax-H3-Image","model_display_name":"MiniMax H3 Image","resolution":"1K","source_width":40,"source_height":20,"mask_bounds":{"x":0,"y":0,"width":10,"height":10},"mask_coverage":0.125}`
	if _, err := runInpaint(srcNode, rot6Src, "rot.png", "image/png", testkit.PNG(20, 40), rotatedParams); err != nil {
		t.Fatalf("EXIF=6 rotated display size rejected: %v", err)
	}
	if _, err := runInpaint(srcNode, rot6Src, "unrot.png", "image/png", testkit.PNG(40, 20), unrotatedParams); appErrorCode(t, err).Code != "invalid_derivation_params" {
		t.Fatalf("EXIF=6 unrotated coded size should be rejected, got err=%v", err)
	}
	if _, err := runInpaint(srcNode, rot1Src, "rot1.png", "image/png", testkit.PNG(40, 20), unrotatedParams); err != nil {
		t.Fatalf("EXIF=1 normal size rejected: %v", err)
	}
	if _, err := runInpaint(srcNode, rot1Src, "rot1-swap.png", "image/png", testkit.PNG(20, 40), rotatedParams); appErrorCode(t, err).Code != "invalid_derivation_params" {
		t.Fatalf("EXIF=1 swapped size should be rejected, got err=%v", err)
	}
}
