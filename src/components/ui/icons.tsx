import { forwardRef } from "react";
import {
  AlignCenterVertical as KubaiAlignCenterVertical,
  AlignEndVertical as KubaiAlignEndVertical,
  AlignStartVertical as KubaiAlignStartVertical,
  ArrowLeft as KubaiArrowLeft,
  ArrowLeftRight as KubaiArrowLeftRight,
  ArrowLeftToLine as KubaiArrowLeftToLine,
  ArrowRight as KubaiArrowRight,
  ArrowRightToLine as KubaiArrowRightToLine,
  ArrowUp as KubaiArrowUp,
  ArrowUpDown as KubaiArrowUpDown,
  ArrowUpRight as KubaiArrowUpRight,
  AudioLines as KubaiAudioLines,
  Ban as KubaiBan,
  Bold as KubaiBold,
  Camera as KubaiCamera,
  Check as KubaiCheck,
  ChevronDown as KubaiChevronDown,
  ChevronRight as KubaiChevronRight,
  ChevronUp as KubaiChevronUp,
  Circle as KubaiCircle,
  CircleAlert as KubaiCircleAlert,
  ClipboardPaste as KubaiClipboardPaste,
  Copy as KubaiCopy,
  Crop as KubaiCrop,
  Crosshair as KubaiCrosshair,
  Cursor as KubaiCursor,
  Download as KubaiDownload,
  Eraser as KubaiEraser,
  Eye as KubaiEye,
  EyeOff as KubaiEyeOff,
  FastForward as KubaiFastForward,
  FileText as KubaiFileText,
  Film as KubaiFilm,
  Folder as KubaiFolder,
  FolderInput as KubaiFolderInput,
  FolderOpen as KubaiFolderOpen,
  FolderPlus as KubaiFolderPlus,
  Gauge as KubaiGauge,
  Globe as KubaiGlobe,
  Hand as KubaiHand,
  Heading1 as KubaiHeading1,
  Image as KubaiImage,
  Info as KubaiInfo,
  Italic as KubaiItalic,
  LayoutGrid as KubaiLayoutGrid,
  Layers as KubaiLayers,
  Library as KubaiLibrary,
  Link as KubaiLink,
  List as KubaiList,
  ListOrdered as KubaiListOrdered,
  ListTodo as KubaiListTodo,
  LoaderCircle as KubaiLoaderCircle,
  Lock as KubaiLock,
  Magnet as KubaiMagnet,
  Map as KubaiMap,
  Maximize as KubaiMaximize,
  Minus as KubaiMinus,
  MoreHorizontal as KubaiMoreHorizontal,
  Paintbrush as KubaiPaintbrush,
  Pause as KubaiPause,
  Pencil as KubaiPencil,
  PencilLine as KubaiPencilLine,
  Pin as KubaiPin,
  PinOff as KubaiPinOff,
  Play as KubaiPlay,
  Plus as KubaiPlus,
  Quote as KubaiQuote,
  Redo2 as KubaiRedo2,
  Repeat as KubaiRepeat,
  Rewind as KubaiRewind,
  Rotate3d as KubaiRotate3d,
  RotateCcw as KubaiRotateCcw,
  Save as KubaiSave,
  Scan as KubaiScan,
  Scissors as KubaiScissors,
  Search as KubaiSearch,
  Server as KubaiServer,
  Settings as KubaiSettings,
  SkipBack as KubaiSkipBack,
  Sliders as KubaiSliders,
  Square as KubaiSquare,
  SquareArrowUpRight as KubaiSquareArrowUpRight,
  Stamp as KubaiStamp,
  Sync as KubaiSync,
  Terminal as KubaiTerminal,
  Trash as KubaiTrash,
  TriangleAlert as KubaiTriangleAlert,
  Type as KubaiType,
  Undo2 as KubaiUndo2,
  Unplug as KubaiUnplug,
  Upload as KubaiUpload,
  Volume1 as KubaiVolume1,
  Volume2 as KubaiVolume2,
  VolumeX as KubaiVolumeX,
  Wifi as KubaiWifi,
  X as KubaiX,
  ZoomIn as KubaiZoomIn,
  ZoomOut as KubaiZoomOut,
  type KubaiIconComponent,
  type KubaiIconProps,
} from "kubai-icons-react/line";

export type IconComponent = KubaiIconComponent;

function withTrigger(
  Icon: KubaiIconComponent,
  defaultTrigger: NonNullable<KubaiIconProps["trigger"]>,
  displayName?: string,
): IconComponent {
  const Wrapped = forwardRef<SVGSVGElement, KubaiIconProps>(
    ({ trigger = defaultTrigger, ...props }, ref) => (
      <Icon ref={ref} trigger={trigger} {...props} />
    ),
  );
  Wrapped.displayName = displayName ?? Icon.displayName;
  return Wrapped;
}

function withAutoTrigger(Icon: KubaiIconComponent, displayName?: string): IconComponent {
  return withTrigger(Icon, "auto", displayName);
}

export const AlignCenterVertical: IconComponent =
  /* @__PURE__ */ withAutoTrigger(KubaiAlignCenterVertical);
export const AlignEndVertical: IconComponent =
  /* @__PURE__ */ withAutoTrigger(KubaiAlignEndVertical);
export const AlignStartVertical: IconComponent =
  /* @__PURE__ */ withAutoTrigger(KubaiAlignStartVertical);
export const ArrowLeft: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiArrowLeft);
export const ArrowLeftRight: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiArrowLeftRight);
export const ArrowLeftToLine: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiArrowLeftToLine);
export const ArrowRight: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiArrowRight);
export const ArrowRightToLine: IconComponent =
  /* @__PURE__ */ withAutoTrigger(KubaiArrowRightToLine);
export const ArrowUp: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiArrowUp);
export const ArrowUpDown: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiArrowUpDown);
export const ArrowUpRight: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiArrowUpRight);
export const AudioLines: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiAudioLines);
export const Bold: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiBold);
export const Camera: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiCamera);
export const Check: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiCheck);
export const ChevronDown: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiChevronDown);
export const ChevronRight: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiChevronRight);
export const ChevronUp: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiChevronUp);
export const Circle: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiCircle);
export const CircleAlert: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiCircleAlert);
export const CircleSlash2: IconComponent = /* @__PURE__ */ withAutoTrigger(
  KubaiBan,
  "CircleSlash2",
);
export const ClipboardPaste: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiClipboardPaste);
export const Copy: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiCopy);
export const Crop: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiCrop);
export const Crosshair: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiCrosshair);
export const Download: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiDownload);
export const Eraser: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiEraser);
// kubai-icons 的 more-horizontal 内置循环的 variable/iterative 逐点点亮动画；
// 在「更多选项」菜单按钮上开启 auto 悬停触发会被误读为加载中，因此默认禁用触发器（守卫见 tests/uiPrimitives.test.tsx）
export const Ellipsis: IconComponent = /* @__PURE__ */ withTrigger(
  KubaiMoreHorizontal,
  "none",
  "Ellipsis",
);
export const Eye: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiEye);
export const EyeOff: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiEyeOff);
export const FastForward: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiFastForward);
export const FileText: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiFileText);
export const Film: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiFilm);
export const Folder: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiFolder);
export const FolderInput: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiFolderInput);
export const FolderOpen: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiFolderOpen);
export const FolderPlus: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiFolderPlus);
export const Gauge: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiGauge);
export const Globe: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiGlobe);
export const Hand: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiHand);
export const Heading1: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiHeading1);
export const ImageIcon: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiImage, "ImageIcon");
export const Info: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiInfo);
export const Italic: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiItalic);
export const LayoutGrid: IconComponent = /* @__PURE__ */ withAutoTrigger(
  KubaiLayoutGrid,
  "LayoutGrid",
);
export const Layers3: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiLayers, "Layers3");
export const Library: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiLibrary);
export const Link: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiLink);
export const List: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiList);
export const ListOrdered: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiListOrdered);
export const ListTodo: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiListTodo);
export const LoaderCircle: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiLoaderCircle);
export const Lock: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiLock);
export const Magnet: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiMagnet);
export const MapIcon: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiMap, "MapIcon");
export const Maximize: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiMaximize);
export const Minus: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiMinus);
export const MousePointer2: IconComponent = /* @__PURE__ */ withAutoTrigger(
  KubaiCursor,
  "MousePointer2",
);
export const Paintbrush: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiPaintbrush);
export const Pause: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiPause);
export const Pencil: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiPencil);
export const PencilLine: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiPencilLine);
export const Pin: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiPin);
export const PinOff: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiPinOff);
export const Play: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiPlay);
export const Plus: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiPlus);
export const Quote: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiQuote);
export const Redo2: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiRedo2);
export const RefreshCw: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiSync, "RefreshCw");
export const Repeat: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiRepeat);
export const Rewind: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiRewind);
export const Rotate3d: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiRotate3d);
export const RotateCcw: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiRotateCcw);
export const Save: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiSave);
export const Scan: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiScan);
export const Scissors: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiScissors);
export const Search: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiSearch);
export const Server: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiServer);
export const Settings: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiSettings);
export const SkipBack: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiSkipBack);
export const SlidersHorizontal: IconComponent = /* @__PURE__ */ withAutoTrigger(
  KubaiSliders,
  "SlidersHorizontal",
);
export const Square: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiSquare);
export const SquareArrowUpRight: IconComponent = /* @__PURE__ */ withAutoTrigger(
  KubaiSquareArrowUpRight,
  "SquareArrowUpRight",
);
export const Stamp: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiStamp);
export const Terminal: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiTerminal);
export const Trash2: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiTrash, "Trash2");
export const TriangleAlert: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiTriangleAlert);
export const Type: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiType);
export const Undo2: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiUndo2);
export const Unplug: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiUnplug);
export const Upload: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiUpload);
export const Volume1: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiVolume1);
export const Volume2: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiVolume2);
export const VolumeX: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiVolumeX);
export const Wifi: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiWifi);
export const XIcon: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiX, "XIcon");
export const ZoomIn: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiZoomIn);
export const ZoomOut: IconComponent = /* @__PURE__ */ withAutoTrigger(KubaiZoomOut);
