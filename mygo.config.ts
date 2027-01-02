import { defineConfig } from "mygo-cli";

export default defineConfig({
  name: "Kurobako",
  slug: "kurobako",
  identifier: "com.example.kurobako",
  version: "0.1.0",
  main: "./cmd/kurobako",
  // `mygo dev` runs devCommand and loads devUrl; `mygo build` runs
  // buildCommand and embeds frontendDist into the app.
  devUrl: "http://localhost:5173",
  devCommand: "bun run dev:web",
  buildCommand: "bun run build:web",
  frontendDist: "dist",
  i18n: { dir: "locales", source: "en" },
  bindings: "src/mygo.ts",
  out: "build",
  linux: {
    command: "kurobako",
    depends: {
      deb: [
        "ffmpeg",
        "libayatana-appindicator3-1",
        "gstreamer1.0-plugins-base",
        "gstreamer1.0-plugins-good",
        "gstreamer1.0-plugins-bad",
        "gstreamer1.0-plugins-ugly",
        "gstreamer1.0-libav",
      ],
      rpm: [
        "/usr/bin/ffmpeg",
        "libayatana-appindicator-gtk3",
        "gstreamer1-plugins-base",
        "gstreamer1-plugins-good",
        "gstreamer1-plugins-bad-free",
        "gstreamer1-plugins-ugly-free",
        "gstreamer1-libav",
      ],
      arch: [
        "ffmpeg",
        "libayatana-appindicator",
        "gst-plugins-base",
        "gst-plugins-good",
        "gst-plugins-bad",
        "gst-plugins-ugly",
        "gst-libav",
      ],
    },
  },
  windows: {
    installerInclude: "scripts/windows/installer.nsh",
  },
});
