---
status: accepted
---

# Assign Desktop Context Menu Responsibilities to the Application and WebView

Kurobako will render business context menus through its shared Base UI `Menu` primitive. The application will resolve the business target, provide pointer or keyboard anchors, and coordinate menu ownership with the active dialog. A desktop DOM fallback will cancel remaining context-menu events. Text-entry controls and directly targeted, non-empty text selections will retain the platform WebView menu, including platform-specific editing and copy actions.

The DOM fallback lets business handlers claim events before suppression and applies the same policy to development and release builds. Development inspection uses the existing View menu. Filtering native items through MyGo would allow finer control over the entries offered on text, but changes how WebView2 presents modified menus and depends on runtime support for its callback. The accepted policy preserves the full native menu on the text exceptions.

The application owns keyboard invocation, focus restoration, and Escape ordering across its overlays. Base UI owns menu positioning, collision handling, and menu navigation. The [application architecture](../architecture.md) describes the implemented interaction contracts.
