# scripts

## 桌面端到端验证

默认自动构建保留 inspector 且嵌入前端资源的 Linux 应用，在独立的 `mutter --wayland --headless --no-x11 --virtual-monitor 1280x800` 中运行，临时构建目录随测试结束清理：

```sh
python3 scripts/e2e-ticket01.py
```

也可传入已有构建：

```sh
out=$(mktemp -d /tmp/kurobako-e2e-build.XXXXXX)
node_modules/.bin/mygo build -debug -skip-installer -o "$out"
```

运行 Ticket 01 验证：

```sh
scripts/e2e-ticket01.py "$out/linux-amd64/kurobako"
```

脚本在临时 `XDG_CONFIG_HOME` 与隔离 D-Bus 会话中启动应用，通过 `MYGO_AUTOMATION` Unix socket 驱动页面。验证内容包括项目创建与重命名、HUD 保存状态与失败重试、任务列表浮窗空态、左下角缩放控制、画布平移缩放、关闭窗口隐藏、从应用注册的 StatusNotifierItem 托盘菜单恢复窗口、通过绑定接口更新后由 `resourceChanged` 同步已打开项目名称和画布视口、退出前待保存视口落盘、重启恢复以及截图

托盘恢复依赖 `python3-dbus`、PyGObject 与 `dbus-daemon`；脚本自行启动测试用 `org.kde.StatusNotifierWatcher`，不依赖桌面环境预先提供 watcher

截图默认写入临时目录下带进程 ID 的文件，例如 `/tmp/kurobako-ticket01-e2e-<pid>.png`；`--screenshot PATH` 可指定输出路径

默认模式依赖 `mutter`，测试子环境设置 `WEBKIT_DISABLE_DMABUF_RENDERER=1`。使用 `--headed` 可显式选择当前桌面

## Ticket 02 画布验证

```sh
python3 scripts/e2e-ticket02.py
```

复用桌面启动与独立 mutter 环境，通过窗口页面事件验证四类节点、右键创建、正文自动保存、文本与画布撤销、修饰键多选、批量移动、删除撤销及应用重启恢复

截图默认写入临时目录下带进程 ID 的文件，例如 `/tmp/kurobako-ticket02-e2e-<pid>.png`；`--screenshot PATH` 可指定输出路径

## Ticket 04 图片素材验证

```sh
python3 scripts/e2e-ticket04.py --screenshot /tmp/kurobako-ticket04-e2e.png
```

脚本通过真实窗口验证文件选择导入、拖入替换与创建、剪贴板粘贴创建、节点宽高比、回环图片加载、内容撤销、另存为字节一致，以及关闭重开后的媒体关联与预览恢复。原生选择与另存对话框在页面运行时层返回测试路径，导入、归档、导出仍由 Go 后端执行

## Ticket 05 音视频素材验证

```sh
python3 scripts/e2e-ticket05.py --screenshot /tmp/kurobako-ticket05-e2e.png
```

依赖系统 `ffmpeg` 生成小型 MP4 与 WAV 样本、`ffprobe` 探测媒体，以及独立 mutter 环境。通过真实窗口验证视频拖入、音频粘贴、文件选择导入、视频宽高比、回环加载与 Seek、视频和音频实际播放及播放时间推进、音频引用、另存为字节一致、播放中离开视口与项目关闭时释放播放器和流资源，以及项目重开和应用重启后的播放恢复
