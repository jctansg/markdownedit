# Markdown Edit

A self-contained rich-text editor that writes naturally and hands you clean Markdown — conversion happens entirely in your browser.

**Live:** https://jctansg.github.io/markdownedit/

## Features
- Contenteditable rich-text writing with a live Markdown preview
- Formatting toolbar, keyboard shortcuts and undo/redo history
- Autosaves your draft to localStorage (works across tabs)
- Export or copy the document as a `.md` file
- Link insertion dialog, long-line wrap toggle and live word/character stats
- Sanitizes pasted HTML so only safe formatting survives
- Dark/light theme, installable PWA with offline support

## Languages
English, 中文, हिन्दी, Español, Français, Bahasa Indonesia, Português, Русский, العربية, 日本語, 한국어, Tiếng Việt — pick a language in the topbar.

## How it works
- Runs entirely in the browser; no backend
- Markdown↔HTML conversion is bundled (Turndown 7.2.0, inlined in index.html) — fully offline
- Documents stay on your device; no accounts, no uploads (no BYOK)

## Run locally
Any static server from the repo root or this folder:
```bash
python3 -m http.server 8000
# → http://localhost:8000/markdownedit/index.html
```

## Structure
```
markdownedit/
├── index.html … vn.html   # one page per language
├── style.css              # all styles
├── app.js                 # application logic (ES module)
├── i18n.js                # dictionaries + t()/applyStaticI18n()
├── sw.js                  # service worker (PWA offline cache)
├── manifest.webmanifest   # PWA manifest
└── icon.svg / og-image.png
```

## License
MIT
