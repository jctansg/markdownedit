# Markdown Edit

A self-contained rich-text editor that writes naturally and hands you clean Markdown — conversion happens entirely in your browser.

**Live:** https://jctansg.github.io/markdownedit/

## Requirements
- Node.js `>=22.23.4`
- npm

## Commands
Run these from the project root:

```sh
npm install
npm run dev       # local dev server at localhost:4321/markdownedit/
npm run build     # production build into dist/
npm run preview   # preview dist/ locally
npm run astro ... # run Astro CLI commands
```

The deployable site is the `dist/` directory. It is deployed at `https://jctansg.github.io/markdownedit/`, so `astro.config.mjs` sets `site` and `base`.

## Features
- Contenteditable rich-text writing with a live Markdown preview
- Formatting toolbar, keyboard shortcuts and undo/redo history
- Autosaves your draft to localStorage (works across tabs)
- Export or copy the document as a `.md` file
- Link insertion dialog, long-line wrap toggle and live word/character stats
- Sanitizes pasted HTML so only safe formatting survives
- Dark/light theme, installable PWA with offline support

## Languages
English lives at `/`; the other eleven languages get their own routes (`/zh/`, `/hi/`, `/es/`, `/fr/`, `/id/`, `/pt/`, `/ru/`, `/ar/`, `/ja/`, `/ko/`, `/vi/`). `vn` is the internal code; it maps to the ISO `vi` prefix. Pick a language in the topbar to switch. Arabic renders right-to-left. The list of languages is English, 中文, हिन्दी, Español, Français, Bahasa Indonesia, Português, Русский, العربية, 日本語, 한국어, Tiếng Việt.

## How it works
- Runs entirely in the browser; no backend
- Markdown↔HTML conversion is bundled (Turndown 7.2.0, inlined in the page component `MarkdownEdit.astro`) — fully offline
- Documents stay on your device; no accounts, no uploads (no BYOK)

## Project structure
```text
src/
├── pageComponents/   Page body (MarkdownEdit.astro)
├── layouts/          Base HTML document and head metadata
├── lib/              i18n dictionaries, locale helpers, SEO, sitemap
├── pages/            Routes (/, /[locale]/), 404 and sitemap.xml endpoint
├── scripts/          Application logic (app.js)
├── styles/           Global CSS
├── data/             Per-language head copy and JSON-LD metadata (seo.js)
└── content.js        Site identity and canonical URL
public/
├── icon.svg
├── og-image.png
├── manifest.webmanifest
└── sw.js             Service worker (PWA offline cache)
```

All twelve routes share one page component, one stylesheet and the same application code; changing tool logic or a translation is a single-file edit that takes effect on every language. The bundled Turndown script stays inline in the page component.

## Updating content
- Site identity and canonical URL: `SITE` in `src/content.js`
- Languages and URL prefixes: `src/lib/locales.js`
- Translations: `STR` in `src/lib/i18n.js`
- Per-language head copy and JSON-LD metadata: `SEO` and `JSONLD` in `src/data/seo.js`
- Page copy and markup: `src/pageComponents/MarkdownEdit.astro`
- Application logic: `src/scripts/app.js`
- Styles: `src/styles/global.css`
- Static files (icons, manifest, service worker): `public/`

## Deployment
1. Run `npm run build`.
2. Upload the contents of `dist/` to the static host.
3. Confirm `SITE.url` in `src/content.js` and `base` in `astro.config.mjs` match the final public URL.

## License
MIT
