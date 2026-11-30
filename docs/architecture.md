# Architecture

Zotero LLM Assistant is a Zotero 7+ extension with a bootstrap entry point and no npm runtime dependencies.

## Main components

- `bootstrap.js`: lifecycle hooks, menus, toolbar button, reader selection popup, floating window and API client.
- `manifest.json`: plugin identity, compatibility and update manifest URL.
- `chrome/content/icons/`: Zotero UI icons.
- `locale/`: Fluent localization files.

## Context flow

1. The plugin identifies the item or group selected in Zotero.
2. Bibliographic metadata and the abstract are added to the prompt context.
3. PDF text is read from Zotero's full-text cache.
4. A pasted image is added only if the user explicitly pasted it into the question box.
5. Context and the user question are sent to the configured chat-completions endpoint.
6. The streamed answer is rendered through a restricted Markdown parser after HTML escaping.

## Public-build security boundary

The public build sets `SHARED_BUILD = true`. It does not register the localhost code-execution endpoint and does not enable the local filesystem update channel.

## UI interactions

Drag and resize gestures use pointer capture and a temporary full-viewport event shield. Resize updates are coalesced with `requestAnimationFrame`. Text scaling changes typography only and does not alter window coordinates.
