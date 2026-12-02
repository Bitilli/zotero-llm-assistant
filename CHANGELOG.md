# Changelog

## 3.2.14

- Preserve the exact active PDF attachment instead of collapsing it to the parent paper.
- Send the currently opened main paper or supplement to the model, rather than whichever PDF attachment happens to be first.
- Show the active PDF attachment name in the context indicator and full-text status.

## 3.2.13

- Added live tracking for the active PDF reader tab, reader pop-out windows and library selections.
- The panel title now refreshes when the reading target changes and shows a full citation tooltip.
- Unattached conversations now switch to the current paper's conversation when a question is sent.
- PDF attachments selected in the library now resolve to their parent paper.

## 3.2.12

- Fixed conversation controls retaining the initially selected session after switching chats.
- Added a confirmation dialog before clearing the current conversation.
- Clearing now also stops an active request, removes the pending image, draft and rendered answer.

## 3.2.11

- Added bundled KaTeX 0.16.22 formula rendering as native MathML.
- Supports inline and display formulas written with `$...$`, `$$...$$`, `\\(...\\)`, `\\[...\\]`, or math code fences.
- Protected TeX from Markdown emphasis rules so subscripts, fractions and asterisks render correctly.

## 3.2.10

- Removed the remaining detached-window fallback and related diagnostics.
- Added an in-composer image preview with thumbnail, file name, size and a remove button.
- Reused the cached image data URL so previewing does not encode the same image twice.

## 3.2.9

- Removed the separate-window button, menu entry, localization keys and diagnostic status.
- Kept the floating panel inside the main Zotero window.

## 3.2.8

- Forbidden the model from suggesting a nonexistent PDF-fulltext checkbox.
- Sanitized legacy fulltext guidance in recent conversation history.
- Trimmed request history to the latest 30 messages.

## 3.2.7

- Added left-edge and bottom-left resize handles.
- Left-edge resizing keeps the right edge anchored and updates the window position with its width.

## 3.2.6

- Vertically centered button labels inside all floating-window controls.
- Standardized bottom-toolbar button heights and padding.

## 3.2.5

- Centered the complete bottom toolbar as well as its status text.
- Centered settings and diagnostics feedback messages.
- Kept settings and diagnostics on the same relative text-size scale as the main conversation.

## 3.2.4

- Centered the bottom status line in the floating window.
- Made settings and diagnostics inherit the window's text zoom.
- Renamed the public project to Zotero LLM Assistant and generalized model-provider wording.

## 3.2.3

- Added pointer capture and an interaction shield to window dragging and edge resizing.
- Coalesced resize updates with `requestAnimationFrame`.
- Changed text zoom to scale typography without changing window coordinates.
- Added compact 136 × 40 px collapsed mode.
- Added safe Markdown rendering for headings, bold text, lists, quotes and code.
- Removed the abstract and PDF checkboxes; abstract and full text are always included.
- Limited image input to images explicitly pasted into the question box.

## 3.2.0

- Redesigned the floating window.
- Added dedicated right, bottom and corner resize handles.
- Added double-click maximize/restore.

## 3.1.0

- Made full-PDF context automatic.
- Removed the clipboard polling and nearest-PDF screenshot behavior.

## 3.0.0

- Added automatic abstract and full-PDF context.
- Added a public-build mode without the localhost bridge.
