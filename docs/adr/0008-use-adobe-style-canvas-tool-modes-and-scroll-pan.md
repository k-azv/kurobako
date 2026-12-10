# Use Adobe-Style Canvas Tool Modes and Scroll Panning

Kurobako's infinite canvas will use mutually exclusive `Select` (`V`) and `Hand` (`H`) tool modes—defaulting to `Select` on each project open—paired with a `Space` spring-loaded `Hand` quasimode, middle-mouse panning in every mode, and scroll/trackpad panning (`Shift+scroll` horizontal panning, `Ctrl/Cmd+scroll` or pinch zooming), instead of React Flow's default left-drag viewport panning and scroll-to-zoom.

## Considered Options

- **React Flow default (`left-drag` pan + `scroll` zoom)**: Requires holding `Shift` for marquee selection and conflicts with trackpad two-finger panning habits shared by multimodal creative canvases and Adobe/Figma workflows.
- **Modeless dual-binding (`selectionOnDrag` + `panOnDrag` on button `0`)**: Causes browser `pointerdown` (selection) and `mousedown` (d3-zoom pan) to race on real left-button drags, breaking marquee selection and muddying blank-canvas cursor signifiers.
- **Separate Mouse vs. Trackpad navigation preference switch**: Adds persistent mode state and extra HUD surface without being necessary once `Hand`, `Space`, middle-mouse drag, and `Ctrl/Cmd+scroll` / pinch zoom are cleanly separated.

## Consequences

- `Select` mode dedicates primary-button blank-canvas drag strictly to `Partial` marquee selection while keeping `panOnDrag` limited to middle-button (`[1]`); `Hand` mode (including `Space` quasimode) dedicates primary-button drag across the entire canvas surface to viewport panning without selecting, dragging, or opening nodes.
- Keyboard shortcuts (`V`, `H`, `Space`, and fallback `Esc`) must yield to text inputs, inline rename inputs, editors, blocking overlays, and media playback controls, and `Space` must reset on window blur to prevent stuck mode errors.
- Future maintainers must not re-enable `zoomOnScroll` alongside `panOnScroll` or bind primary button `0` simultaneously to selection and panning.
