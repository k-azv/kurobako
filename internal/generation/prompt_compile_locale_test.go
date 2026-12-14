package generation

import (
	"bytes"
	"context"
	"net/http"
	"testing"

	"github.com/egoist/mygo/i18n"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/testkit"
)

// serial: 修改进程级界面语言，验证出站编译载荷不随界面语言变化
func TestOutboundPromptPayloadsAreLocaleInvariant(t *testing.T) {
	current := "en"
	i18n.SetLocaleFunc(func() string { return current })
	t.Cleanup(func() { i18n.SetLocaleFunc(nil) })

	captureMiniMax := func(tag string) []byte {
		t.Helper()
		current = tag
		if got := i18n.Locale(); got != tag {
			t.Fatalf("active locale = %q, want %q", got, tag)
		}
		fake := testkit.NewMiniMaxFakeServer(t)
		conn := promptTestConnection(t, fake, "MiniMax-H3")
		request := ExecutionRequest{
			ModelID: "MiniMax-H3", InputMode: "first-last-frame",
			Params: map[string]string{"duration": "5"},
			Prompt: []asset.ArchivedPromptToken{
				promptTestTextToken("from "), promptTestRef(0),
				promptTestTextToken(" to "), promptTestRef(1),
			},
			Inputs: []ExecutionInput{
				promptTestMedia(0, NodeKindImage, "first_frame", "first.png", testkit.PNG(2, 2)),
				promptTestMedia(1, NodeKindImage, "last_frame", "last.png", testkit.PNG(3, 3)),
			},
		}
		if _, err := (miniMaxH3VideoDriver{}).Submit(context.Background(), conn, request); err != nil {
			t.Fatalf("MiniMax submit under %s: %v", tag, err)
		}
		reqs := fake.Requests("/v2/video_generation")
		if len(reqs) != 1 {
			t.Fatalf("MiniMax submit requests under %s = %d, want 1", tag, len(reqs))
		}
		if !bytes.Contains(reqs[0].Body, []byte("首帧")) || !bytes.Contains(reqs[0].Body, []byte("尾帧")) {
			t.Fatalf("MiniMax payload under %s lacks frame protocol terms: %s", tag, reqs[0].Body)
		}
		return reqs[0].Body
	}

	captureText := func(tag string) map[string][]byte {
		t.Helper()
		current = tag
		if got := i18n.Locale(); got != tag {
			t.Fatalf("active locale = %q, want %q", got, tag)
		}
		imageBytes := testkit.PNG(2, 2)
		bodies := make(map[string][]byte, len(TextProtocols()))
		for _, protocol := range TextProtocols() {
			srv, reqs := newSSEServer(t, http.StatusOK, "text/event-stream", textSSEChunkForProtocol(protocol))
			request := ExecutionRequest{
				ModelID: "vision-model",
				Prompt: []asset.ArchivedPromptToken{
					promptTestTextToken("compose "), promptTestRef(1),
				},
				Inputs: []ExecutionInput{
					promptTestText(0, "unreferenced upstream"),
					promptTestMedia(1, NodeKindImage, "reference", "image.png", imageBytes),
				},
			}
			if err := textDriverForProtocol(t, protocol).StreamText(
				context.Background(), textConn(protocol, srv.URL, "key", "vision-model"), request,
				func(string) error { return nil },
			); err != nil {
				t.Fatalf("text stream under %s/%s: %v", tag, protocol, err)
			}
			body := (<-reqs).Body
			if !bytes.Contains(body, []byte("图片 1")) {
				t.Fatalf("text payload under %s/%s lacks image protocol term: %s", tag, protocol, body)
			}
			bodies[protocol] = body
		}
		return bodies
	}

	enMiniMax := captureMiniMax("en")
	zhMiniMax := captureMiniMax("zh-Hans")
	if !bytes.Equal(enMiniMax, zhMiniMax) {
		t.Fatalf("MiniMax payload differs across locales:\nen: %s\nzh-Hans: %s", enMiniMax, zhMiniMax)
	}

	enText := captureText("en")
	zhText := captureText("zh-Hans")
	for _, protocol := range TextProtocols() {
		if !bytes.Equal(enText[protocol], zhText[protocol]) {
			t.Fatalf("text payload %s differs across locales:\nen: %s\nzh-Hans: %s",
				protocol, enText[protocol], zhText[protocol])
		}
	}
}
