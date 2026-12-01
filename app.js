/*
 * Markdown Edit — application logic
 *
 * ES module. Imports { t, applyStaticI18n } from ./i18n.js and translates the
 * static markup on boot. All user-facing strings go through t().
 *
 * Storage: localStorage key 'markdownedit' (autosaved draft).
 * Deps: Turndown 7.2.0 bundled inline in index.html (HTML → Markdown);
 * all other code is self-contained. No uploads, no backend.
 */
import { t, applyStaticI18n } from './i18n.js';

applyStaticI18n();

(function () {
    'use strict';
    (() => {
      // Markdown Edit app: a contenteditable rich-text editor with a live Markdown
      // preview. All state lives in memory and localStorage; nothing is
      // uploaded anywhere.
      /** Query the first element matching a CSS selector. @param {string} selector @returns {Element|null} */
      const $ = selector => document.querySelector(selector);
      /** Query all elements matching a CSS selector. @param {string} selector @returns {Element[]} */
      const $$ = selector => [...document.querySelectorAll(selector)];
      const editor = $('#editor');
      const STORAGE_KEY = 'markdownedit';
      const MAX_HTML = 2000000;
      /** Escape HTML special chars so a value can be safely interpolated into markup strings. @param {*} value @returns {string} */
      const escapeHTML = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
      let markdown = '', saved = false, dirty = false, storageLocked = false, lastStored = null;
      let saveTimer = 0, outputFrame = 0, toastTimer = 0;
      let undoStack = [], redoStack = [], lastGroup = '', lastEdit = 0, lastDocument = null;
      let lastSelection = null, pendingBefore = null, compositionBefore = null, composing = false, applying = false;
      let linkSelection = null, editingLink = null;
      const modalOpeners = new WeakMap();
      const BLOCK_TAGS = new Set(['P', 'DIV', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'LI', 'BLOCKQUOTE', 'PRE', 'HR']);

      // ---------- HTML sanitizing ----------
      // Accept only web/mail/tel links; anything else is dropped so pasted HTML cannot navigate anywhere unsafe.
      /**
       * Return the URL unchanged when it uses a safe protocol (http/https/mailto/tel),
       * else null. Rejects whitespace/control chars/backslashes that could smuggle navigation.
       * @param {string} value - candidate URL
       * @returns {string|null} the URL if safe, otherwise null
       */
      function safeURL(value) {
        const url = String(value || '').trim();
        if (!url || /[\u0000-\u0020\u007f\\]/.test(url)) return null;
        try {
          const parsed = new URL(url, 'https://folio.invalid/');
          if (!['https:', 'http:', 'mailto:', 'tel:'].includes(parsed.protocol)) return null;
          return url;
        } catch { return null; }
      }

      // Templates are inert: pasted scripts, images and frames never enter the live document.
      // Rebuild pasted or loaded HTML from scratch, keeping only formatting tags and safe links.
      /**
       * Rebuild HTML into an inert allowlist tree — scripts, images, forms and other
       * active content are stripped or flattened to text.
       * @param {string} html - raw HTML to sanitize
       * @returns {HTMLElement} a <div> container holding the sanitized nodes
       */
      function sanitize(html) {
        const source = document.createElement('template');
        source.innerHTML = html;
        const allowed = new Set(['P', 'DIV', 'BR', 'STRONG', 'EM', 'DEL', 'UL', 'OL', 'LI', 'BLOCKQUOTE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'PRE', 'CODE', 'A', 'HR']);
        const blocked = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'SVG', 'MATH', 'FORM', 'INPUT', 'BUTTON', 'TEXTAREA', 'SELECT', 'TEMPLATE', 'META', 'LINK', 'BASE', 'NOSCRIPT', 'AUDIO', 'VIDEO']);
        const aliases = { B: 'STRONG', I: 'EM', S: 'DEL', STRIKE: 'DEL' };
        /**
         * Recursively copy allowed nodes into a fresh fragment, mapping inline
         * style-based emphasis onto semantic tags. Depth-capped so hostile
         * nesting cannot exhaust the stack.
         * @param {Node} parent - node whose children are cleaned
         * @param {number} [depth=0] - current recursion depth
         * @returns {DocumentFragment} sanitized children of parent
         */
        function clean(parent, depth = 0) {
          const fragment = document.createDocumentFragment();
          if (depth > 80) { fragment.textContent = parent.textContent || ''; return fragment; }
          for (const child of parent.childNodes) {
            if (child.nodeType === Node.TEXT_NODE) {
              fragment.append(document.createTextNode(child.data.replace(/\u200b/g, '')));
              continue;
            }
            if (child.nodeType !== Node.ELEMENT_NODE || blocked.has(child.tagName)) continue;
            if (child.tagName === 'IMG') {
              if (child.getAttribute('alt')) fragment.append(document.createTextNode(child.getAttribute('alt')));
              continue;
            }
            if (child.tagName === 'TABLE') {
              for (const row of child.querySelectorAll('tr')) {
                const paragraph = document.createElement('p');
                paragraph.textContent = [...row.children].map(cell => cell.textContent.trim()).join(' · ');
                fragment.append(paragraph);
              }
              continue;
            }
            const tag = aliases[child.tagName] || child.tagName;
            const children = clean(child, depth + 1);
            const style = child.style;
            const decorations = [
              [tag !== 'STRONG' && (style.fontWeight === 'bold' || Number(style.fontWeight) >= 600), 'strong'],
              [tag !== 'EM' && style.fontStyle === 'italic', 'em'],
              [tag !== 'DEL' && (style.textDecorationLine || style.textDecoration).includes('line-through'), 'del']
            ];
            for (const [active, name] of decorations) {
              if (!active) continue;
              const wrapper = document.createElement(name);
              wrapper.append(...children.childNodes);
              children.append(wrapper);
            }
            if (!allowed.has(tag)) { fragment.append(children); continue; }
            if (tag === 'A' && !safeURL(child.getAttribute('href'))) { fragment.append(children); continue; }
            const element = document.createElement(tag.toLowerCase());
            if (tag === 'A') {
              element.setAttribute('href', safeURL(child.getAttribute('href')));
              if (child.getAttribute('title')) element.setAttribute('title', child.getAttribute('title'));
            }
            if (tag === 'OL' && /^\d{1,9}$/.test(child.getAttribute('start') || '')) element.setAttribute('start', child.getAttribute('start'));
            if (tag === 'CODE') {
              const language = (child.getAttribute('class') || '').match(/(?:^|\s)language-([a-zA-Z0-9_-]{1,40})(?:\s|$)/)?.[1];
              if (language) element.className = 'language-' + language;
            }
            element.append(children);
            fragment.append(element);
          }
          return fragment;
        }
        const container = document.createElement('div');
        container.append(clean(source.content));
        for (const list of container.querySelectorAll('ul, ol')) {
          let previous = null;
          for (const child of [...list.childNodes]) {
            if (child.nodeType === Node.TEXT_NODE && !child.textContent.trim()) { child.remove(); continue; }
            if (child.nodeType === Node.ELEMENT_NODE && child.tagName === 'LI') { previous = child; continue; }
            if (child.nodeType === Node.ELEMENT_NODE && ['UL', 'OL'].includes(child.tagName) && previous) previous.append(child);
            else {
              const item = document.createElement('li');
              list.insertBefore(item, child);
              item.append(child);
              previous = item;
            }
          }
        }
        // Adjacent emphasis nodes should form one Markdown span, not a run of ambiguous delimiters.
        for (const element of [...container.querySelectorAll('strong, em, del')].reverse()) {
          if (element.parentElement?.tagName === element.tagName) element.replaceWith(...element.childNodes);
          else if (element.nextSibling?.nodeName === element.nodeName) {
            element.append(...element.nextSibling.childNodes);
            element.nextSibling.remove();
          }
        }
        return container;
      }

      // ---------- Markdown conversion (Turndown) ----------
      // Flatten a <pre> block back to plain text, preserving line breaks between block children.
      /**
       * Extract plain text from a <pre> subtree, emitting newlines for <br>
       * and between block-level children.
       * @param {Element} element - the <pre> element
       * @returns {string} plain text with \n line breaks (ZWSP stripped)
       */
      function codeText(element) {
        /**
         * Flatten one node's text; block children get a trailing \n unless
         * they already end with one.
         * @param {Node} node
         * @returns {string}
         */
        function read(node) {
          if (node.nodeType === Node.TEXT_NODE) return node.data;
          if (node.nodeType !== Node.ELEMENT_NODE) return '';
          if (node.tagName === 'BR') return '\n';
          return [...node.childNodes].map((child, index) => {
            const text = read(child);
            return text + (child.nodeType === Node.ELEMENT_NODE && ['DIV', 'P'].includes(child.tagName) && index < node.childNodes.length - 1 && !text.endsWith('\n') ? '\n' : '');
          }).join('');
        }
        return read(element).replace(/\u200b/g, '').replace(/\r\n?/g, '\n');
      }

      const converter = new TurndownService({
        headingStyle: 'atx', hr: '---', bulletListMarker: '-', codeBlockStyle: 'fenced',
        fence: '```', emDelimiter: '*', strongDelimiter: '**', linkStyle: 'inlined', preformattedCode: true
      });
      /**
       * Escape a text node for Markdown output: HTML entities first, then
       * backslash-escape Markdown metacharacters and neutralize line-leading
       * constructs (lists, headings, setext, hr) that would change meaning.
       * @param {string} text - raw text from the DOM
       * @returns {string} Markdown-escaped text
       */
      converter.escape = text => text.replace(/&/g, '&amp;').replace(/[\\`*_[\]<>~|]/g, '\\$&')
        .replace(/^-/, '\\-').replace(/^\+ /, '\\+ ').replace(/^(=+)/, '\\$1')
        .replace(/^(#{1,6}) /, '\\$1 ').replace(/^(\d+)([.)]) /, '$1\\$2 ');
      converter.addRule('strikethrough', {
        filter: ['del', 's', 'strike'],
        replacement: content => content.trim() ? '~~' + content + '~~' : ''
      });
      converter.addRule('allCodeBlocks', {
        filter: 'pre',
        replacement: (content, node) => {
          const text = codeText(node);
          // Fence must be longer than any backtick run inside the code, else it would close early.
          const runs = text.match(/`+/g) || [];
          const fence = '`'.repeat(Math.max(3, ...runs.map(run => run.length + 1)));
          const language = node.querySelector('code')?.className.match(/(?:^|\s)language-([a-zA-Z0-9_-]+)/)?.[1] || '';
          return '\n\n' + fence + language + '\n' + text.replace(/\n$/, '') + '\n' + fence + '\n\n';
        }
      });
      converter.addRule('safeInlineLinks', {
        filter: node => node.nodeName === 'A' && !!node.getAttribute('href'),
        replacement: (content, node) => {
          // Angle-bracket link destination can't contain <, >, \, or whitespace — percent-encode stragglers.
          const href = node.getAttribute('href').replace(/[<>"\\]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase());
          const title = (node.getAttribute('title') || '').replace(/[\r\n]+/g, ' ').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
          return '[' + (content || href) + '](<' + href + '>' + (title ? ' "' + title + '"' : '') + ')';
        }
      });

      // ---------- selection bookmarks ----------
      // Express a DOM node's position as a list of child indexes so selections survive re-renders.
      /**
       * Express a node's position as a list of child indexes from #editor,
       * so selections survive DOM re-renders.
       * @param {Node} node - node inside the editor
       * @returns {number[]|null} index path, or null if node is outside the editor
       */
      function nodePath(node) {
        const path = [];
        while (node && node !== editor) {
          const parent = node.parentNode;
          if (!parent) return null;
          path.unshift([...parent.childNodes].indexOf(node));
          node = parent;
        }
        return node === editor ? path : null;
      }
      // Capture the current selection as a path-based bookmark (null when it is outside the editor).
      /**
       * Capture the current selection as a path-based bookmark.
       * @returns {object|null} {start,end,startOffset,endOffset,backward} or null when outside the editor
       */
      function bookmark() {
        const selection = getSelection();
        if (!selection.rangeCount || !editor.contains(selection.anchorNode) || !editor.contains(selection.focusNode)) return null;
        const range = selection.getRangeAt(0);
        return {
          start: nodePath(range.startContainer), startOffset: range.startOffset,
          end: nodePath(range.endContainer), endOffset: range.endOffset,
          backward: !range.collapsed && selection.anchorNode === range.endContainer && selection.anchorOffset === range.endOffset
        };
      }
      // Resolve a bookmark path back to a DOM node inside the editor.
      /**
       * Resolve a bookmark index path back to a DOM node inside the editor,
       * clamping out-of-range indexes to the last child.
       * @param {number[]} [path] - index path produced by nodePath
       * @returns {Node} the resolved node (may be the editor itself for an empty path)
       */
      function pathNode(path) {
        let node = editor;
        for (const index of path || []) {
          if (!node.childNodes.length) break;
          node = node.childNodes[Math.min(index, node.childNodes.length - 1)];
        }
        return node;
      }
      // Re-apply a saved bookmark, clamping offsets so stale paths cannot throw.
      /**
       * Focus the editor and re-apply a bookmark (defaults to the last known
       * selection, or end-of-document). Offsets are clamped so stale paths
       * cannot throw.
       * @param {object} [value] - bookmark from bookmark()
       * @returns {Range} the applied DOM range
       */
      function restoreSelection(value = lastSelection) {
        editor.focus({ preventScroll: true });
        const selection = getSelection();
        const range = document.createRange();
        if (value) {
          const start = pathNode(value.start), end = pathNode(value.end);
          const length = node => node.nodeType === Node.TEXT_NODE ? node.data.length : node.childNodes.length;
          range.setStart(start, Math.min(value.startOffset, length(start)));
          range.setEnd(end, Math.min(value.endOffset, length(end)));
        } else { range.selectNodeContents(editor); range.collapse(false); }
        selection.removeAllRanges();
        selection.addRange(range);
        if (value?.backward && selection.extend) { selection.collapse(range.endContainer, range.endOffset); selection.extend(range.startContainer, range.startOffset); }
        return range;
      }
      // Move the caret to the end of an element (after inserting blocks or resetting the doc).
      /**
       * Move the caret to the end of an element and refresh lastSelection.
       * @param {Element} element - element inside the editor
       */
      function caretAtEnd(element) {
        editor.focus({ preventScroll: true });
        const range = document.createRange();
        range.selectNodeContents(element);
        range.collapse(false);
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        lastSelection = bookmark();
      }
      // Return the element node at the caret, or null when the selection is outside the editor.
      /**
       * Return the element node at the caret.
       * @returns {Element|null} caret element, or null when selection is outside the editor
       */
      function selectionElement() {
        const selection = getSelection();
        const node = selection.anchorNode;
        if (!node || !editor.contains(node)) return null;
        return node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
      }
      // Find the nearest ancestor matching a selector that still lives inside the editor.
      /**
       * Find the nearest ancestor of the caret matching a selector, only if
       * it lives inside the editor.
       * @param {string} selector - CSS selector
       * @returns {Element|null} matching ancestor or null
       */
      function inside(selector) {
        const element = selectionElement()?.closest(selector);
        return element && editor.contains(element) ? element : null;
      }
      // ---------- document state & undo history ----------
      // Capture everything undo needs: HTML, filename and selection.
      /**
       * Capture everything an undo step needs: editor HTML, filename and selection.
       * @returns {object} {html, name, selection}
       */
      function snapshot() {
        return { html: editor.innerHTML, name: $('#filename').value, selection: bookmark() || lastSelection };
      }
      // Two snapshots are equal only if content, filename and selection all match.
      /**
       * Whether two snapshots have identical content and filename (selection
       * is ignored — caret moves alone are not document changes).
       * @param {object} a - snapshot
       * @param {object} b - snapshot
       * @returns {boolean}
       */
      function sameDocument(a, b) { return a && b && a.html === b.html && a.name === b.name; }
      // The editor must always contain at least one empty paragraph to keep the caret valid.
      /**
       * Guarantee the editor contains at least one empty paragraph so the
       * caret always has a valid host.
       */
      function ensureDocument() {
        if (!editor.childNodes.length) {
          editor.innerHTML = '<p><br></p>';
          if (document.activeElement === editor) caretAtEnd(editor.firstElementChild);
        }
      }
      // Record a document change: push undo state, clear redo, queue preview and save.
      /**
       * Record a document change: push the before-snapshot onto the undo stack
       * (unless an equivalent grouped edit just happened), clear redo, and
       * refresh preview, save timer and toolbar.
       * @param {object} [before] - snapshot to push; defaults to lastDocument
       * @param {string} [group] - typing-group key; same group within ~900ms coalesces into one undo step
       * @sideeffect mutates undoStack/redoStack, dirty/saved flags; schedules preview and save
       */
      function commit(before = lastDocument, group = '') {
        ensureDocument();
        const after = snapshot();
        if (sameDocument(before, after)) { lastDocument = after; updateToolbar(); return; }
        const now = Date.now();
        if (before && (!group || group !== lastGroup || now - lastEdit > 900)) {
          undoStack.push(before);
          if (undoStack.length > 100) undoStack.shift();
        }
        lastGroup = group;
        lastEdit = now;
        redoStack = [];
        lastSelection = bookmark() || lastSelection;
        lastDocument = after;
        dirty = true;
        saved = false;
        queueOutput();
        scheduleSave();
        updateToolbar();
      }
      // Run a DOM mutation, then commit the before/after snapshots as one undo step.
      /**
       * Restore selection, run a DOM-mutating action, then commit the
       * before/after snapshots as a single undo step. The `applying` flag
       * suppresses input-event handling during the mutation.
       * @param {Function} action - synchronous DOM mutation
       */
      function transact(action) {
        restoreSelection();
        const before = snapshot();
        applying = true;
        try { action(); }
        finally { applying = false; }
        commit(before);
      }
      // Move through the undo/redo stacks and restore the matching snapshot.
      /**
       * Move one step through the undo/redo stacks: push the current snapshot
       * onto the opposite stack, restore the popped snapshot, and refresh
       * preview, save and toolbar. No-op while an IME composition is active.
       * @param {'undo'|'redo'} direction
       */
      function history(direction) {
        if (composing) return;
        const from = direction === 'undo' ? undoStack : redoStack;
        const to = direction === 'undo' ? redoStack : undoStack;
        if (!from.length) return;
        to.push(snapshot());
        const next = from.pop();
        editor.innerHTML = next.html;
        $('#filename').value = next.name;
        lastSelection = next.selection;
        restoreSelection();
        lastDocument = snapshot();
        lastGroup = '';
        dirty = true;
        saved = false;
        updateOutput();
        scheduleSave();
        updateToolbar();
        announce(direction === 'undo' ? t('js.undone') : t('js.redone'));
      }

      // ---------- preview & stats ----------
      // Derive a safe .md filename from the title, capped for common filesystem limits.
      /**
       * Derive a filesystem-safe .md filename from the title input. Unsafe
       * characters become '-', an existing .md/.markdown extension is kept,
       * and the result is capped at 100 chars / ~240 UTF-8 bytes.
       * @returns {string} filename like "My notes.md"
       */
      function fileName() {
        const name = $('#filename').value.trim().replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '-').replace(/[. ]+$/, '');
        const extension = name.match(/\.(?:md|markdown)$/i)?.[0] || '.md';
        const stem = /\.(?:md|markdown)$/i.test(name) ? name.slice(0, -extension.length) : name;
        let base = '';
        for (const char of stem) {
          const candidate = base + char + extension;
          if (candidate.length > 100 || new TextEncoder().encode(candidate).length > 240) break;
          base += char;
        }
        return (base.replace(/[. ]+$/, '') || t('file.untitled')) + extension;
      }
      // Apply lightweight Markdown syntax coloring to one preview line.
      /**
       * Apply lightweight Markdown syntax coloring to one preview line,
       * wrapping code/heading/quote/list/emphasis tokens in CSS classes.
       * @param {string} text - one line of generated Markdown
       * @param {boolean} inCode - true while inside a fenced code block
       * @returns {string} HTML for the highlighted line
       */
      function highlightLine(text, inCode) {
        if (inCode || /^`{3,}/.test(text)) return `<span class="md-code">${escapeHTML(text)}</span>`;
        if (/^#{1,6}\s/.test(text)) return `<span class="md-heading">${escapeHTML(text)}</span>`;
        if (/^>\s?/.test(text)) return `<span class="md-quote">${escapeHTML(text)}</span>`;
        if (/^---+$/.test(text)) return `<span class="md-symbol">${escapeHTML(text)}</span>`;
        const pattern = /(`+)(?:[^`]|(?!\1)`)*?\1|\*\*[^*]+\*\*|~~[^~]+~~|\*[^*]+\*|\[[^\]]*\]\([^\n]*?\)|^[ \t]*(?:[-+*]|\d+\.)\s+/g;
        let result = '', position = 0, match;
        while ((match = pattern.exec(text))) {
          result += escapeHTML(text.slice(position, match.index));
          const token = match[0];
          const kind = token.startsWith('`') ? 'code' : token.startsWith('[') ? 'link' : /^[ \t]*(?:[-+*]|\d+\.)\s+$/.test(token) ? 'symbol' : 'emphasis';
          result += `<span class="md-${kind}">${escapeHTML(token)}</span>`;
          position = match.index + token.length;
        }
        return result + escapeHTML(text.slice(position));
      }
      // Schedule a preview rebuild on the next animation frame (coalesces rapid edits).
      /**
       * Schedule a preview rebuild on the next animation frame, cancelling any
       * pending one so rapid edits coalesce into a single update.
       */
      function queueOutput() {
        cancelAnimationFrame(outputFrame);
        outputFrame = requestAnimationFrame(updateOutput);
      }
      // Rebuild the Markdown preview, stats and toolbar state from the current document.
      /**
       * Rebuild the Markdown preview, word/char/reading-time stats, filename
       * display and toolbar state from the current document. Also updates the
       * module-level `markdown` string used by copy/export.
       * @sideeffect writes to several #… DOM nodes and module state
       */
      function updateOutput() {
        cancelAnimationFrame(outputFrame);
        const clean = sanitize(editor.innerHTML);
        const converted = converter.turndown(clean);
        markdown = converted ? converted + '\n' : '';
        const lines = converted ? converted.split('\n') : [];
        let fence = 0;
        $('#markdown-lines').innerHTML = lines.length ? lines.map((line, index) => {
          const match = line.match(/^(`{3,})/);
          const highlighted = highlightLine(line, !!fence);
          if (match) fence = fence ? match[1].length >= fence ? 0 : fence : match[1].length;
          return `<span class="source-line"><span class="line-number" aria-hidden="true">${index + 1}</span><code class="line-text">${highlighted || '\n'}</code></span>`;
        }).join('') : `<span class="output-empty">${escapeHTML(t('js.emptyOutput'))}</span>`;
        const text = editor.innerText.replace(/\u200b/g, '').trim();
        const words = text.match(/\S+/gu)?.length || 0;
        const characters = [...text].length;
        $('#writing-stats').textContent = `${t(words === 1 ? 'stats.wordOne' : 'stats.wordMany', { n: words.toLocaleString() })} · ${t(characters === 1 ? 'stats.charOne' : 'stats.charMany', { n: characters.toLocaleString() })}`;
        $('#reading-time').textContent = t('stats.readMin', { n: Math.max(1, Math.ceil(words / 200)) });
        const bytes = new TextEncoder().encode(markdown).length;
        $('#output-stats').textContent = `${t(lines.length === 1 ? 'stats.lineOne' : 'stats.lineMany', { n: lines.length })} · ${bytes < 1024 ? bytes + ' B' : (bytes / 1024).toFixed(1) + ' KB'}`;
        $('#output-filename').textContent = fileName();
        $('#output-filename').title = fileName();
        $('#writing-title').setAttribute('aria-label', fileName());
        editor.classList.toggle('is-empty', !text && !editor.querySelector('hr'));
        $('#undo-button').disabled = !undoStack.length;
        $('#redo-button').disabled = !redoStack.length;
      }

      // ---------- persistence ----------
      // Show the persistent storage warning banner.
      /**
       * Show the persistent storage warning banner with a message.
       * @param {string} message - localized warning text
       */
      function storageNotice(message) {
        $('#storage-notice').textContent = message;
        $('#storage-notice').hidden = false;
      }
      // Update the save indicator text/state for the current save situation.
      /**
       * Update the save-status indicator text and unsaved styling.
       * @param {boolean} [waiting=false] - true while a debounced save is pending
       */
      function updateSaveStatus(waiting = false) {
        $('#save-label').textContent = waiting && !storageLocked ? t('save.saving') : saved ? t('save.saved') : dirty || storageLocked ? t('save.unsavedTab') : t('save.example');
        $('#save-status').classList.toggle('unsaved', !saved && (dirty || storageLocked) && !waiting);
      }
      // Debounce localStorage writes so typing does not thrash storage.
      /**
       * Debounce the localStorage write by 250ms so typing does not thrash
       * storage; shows the "saving" indicator meanwhile.
       */
      function scheduleSave() {
        clearTimeout(saveTimer);
        updateSaveStatus(true);
        saveTimer = setTimeout(save, 250);
      }
      // Persist the draft to localStorage, detecting writes from other tabs.
      /**
       * Persist the draft (name + editor HTML) to localStorage. Detects writes
       * from other tabs by comparing the stored value with lastStored and
       * locks saving when they diverge; failures show a notice instead of
       * throwing.
       * @sideeffect writes localStorage, updates saved/storageLocked/lastStored
       */
      function save() {
        clearTimeout(saveTimer);
        saveTimer = 0;
        if (!dirty) return;
        saved = false;
        if (!storageLocked) {
          try {
            if (localStorage.getItem(STORAGE_KEY) !== lastStored) {
              storageLocked = true;
              storageNotice(t('notice.otherTab'));
            } else {
              const data = { version: 1, name: $('#filename').value, html: editor.innerHTML };
              if (data.html.length > MAX_HTML) throw new Error('Draft too large.');
              const serialized = JSON.stringify(data);
              localStorage.setItem(STORAGE_KEY, serialized);
              lastStored = serialized;
              saved = true;
              $('#storage-notice').hidden = true;
            }
          } catch {
            storageNotice(t('notice.saveFail'));
          }
        }
        updateSaveStatus();
      }
      // Restore the saved draft (or the sample) into the editor on startup.
      /**
       * Restore the saved draft (or the localized sample) into the editor on
       * startup. Malformed or oversized stored data falls back to the sample
       * and locks storage with a notice.
       * @sideeffect replaces editor content, sets name/saved/storageLocked
       */
      function load() {
        editor.innerHTML = t('editor.sample');
        try {
          lastStored = localStorage.getItem(STORAGE_KEY);
          if (lastStored !== null) {
            const data = JSON.parse(lastStored);
            if (!data || data.version !== 1 || typeof data.name !== 'string' || data.name.length > 100 || typeof data.html !== 'string' || data.html.length > MAX_HTML) throw new Error('Unreadable draft.');
            editor.replaceChildren(...sanitize(data.html).childNodes);
            $('#filename').value = data.name;
            ensureDocument();
            saved = true;
          }
        } catch {
          storageLocked = true;
          storageNotice(lastStored === null
            ? t('notice.noStorage')
            : t('notice.unreadable'));
        }
        lastDocument = snapshot();
        updateOutput();
        updateSaveStatus();
      }

      // ---------- editing commands ----------
      // Sync toolbar pressed/disabled states with the current selection and history.
      /**
       * Sync toolbar button aria-pressed/disabled states with the current
       * selection context (bold/italic/code/link/quote/lists) and undo history.
       * @sideeffect updates toolbar DOM and may refresh lastSelection
       */
      function updateToolbar() {
        const element = selectionElement();
        if (element && !$('dialog[open]')) lastSelection = bookmark();
        for (const button of $$('#format-toolbar [data-command][aria-pressed]')) {
          let active = false;
          try { active = !!element && document.queryCommandState(button.dataset.command); } catch {}
          button.setAttribute('aria-pressed', String(active));
        }
        const block = element?.closest('h1,h2,h3,h4,h5,h6,p,div,pre');
        $('#block-select').value = block && /^H[1-6]$/.test(block.tagName) ? block.tagName.toLowerCase() : 'p';
        $('[data-action="inline-code"]').setAttribute('aria-pressed', String(!!inside('code') && !inside('pre')));
        $('[data-action="code-block"]').setAttribute('aria-pressed', String(!!inside('pre')));
        $('[data-action="quote"]').setAttribute('aria-pressed', String(!!inside('blockquote')));
        $('#link-button').setAttribute('aria-pressed', String(!!inside('a')));
        $('[data-command="indent"]').disabled = !inside('li');
        $('[data-command="outdent"]').disabled = !inside('li');
        $('#undo-button').disabled = !undoStack.length;
        $('#redo-button').disabled = !redoStack.length;
      }
      // Run a native editing command; styleWithCSS stays off to keep markup semantic.
      /**
       * Run a native document.execCommand. styleWithCSS and
       * defaultParagraphSeparator are pinned so output markup stays semantic.
       * @param {string} command - execCommand name (e.g. 'bold', 'insertHTML')
       * @param {*} [value=null] - command value
       * @returns {boolean} whether the command succeeded
       */
      function exec(command, value = null) {
        document.execCommand('styleWithCSS', false, false);
        document.execCommand('defaultParagraphSeparator', false, 'p');
        return document.execCommand(command, false, value);
      }
      // Apply the block type chosen in the block dropdown (paragraph or heading).
      /**
       * Apply the block type chosen in the block dropdown (p or h1–h6).
       * @param {string} tag - lowercase tag name
       */
      function setBlock(tag) {
        transact(() => exec('formatBlock', '<' + tag + '>'));
      }
      // Toggle <code> on the selection, unwrapping existing code first.
      /**
       * Toggle inline <code> on the selection: unwraps an existing inline
       * code span, otherwise wraps the selection (or inserts an empty span
       * with a ZWSP caret host).
       */
      function toggleInlineCode() {
        transact(() => {
          const current = inside('code');
          if (current && !inside('pre')) {
            const last = current.lastChild;
            current.replaceWith(...current.childNodes);
            if (last) caretAtEnd(last);
            return;
          }
          const range = getSelection().getRangeAt(0);
          const content = range.toString().replace(/\r?\n/g, ' ');
          const code = document.createElement('code');
          code.textContent = content || '\u200b';
          range.deleteContents();
          range.insertNode(code);
          caretAtEnd(code);
        });
      }
      // Convert the current block to or from a fenced <pre><code> block.
      /**
       * Convert the current block to or from a <pre> code block. Converting
       * back preserves line breaks as <br> inside a paragraph.
       */
      function toggleCodeBlock() {
        transact(() => {
          const current = inside('pre');
          if (current) {
            const paragraph = document.createElement('p');
            paragraph.innerHTML = escapeHTML(codeText(current)).replace(/\n/g, '<br>') || '<br>';
            current.replaceWith(paragraph);
            caretAtEnd(paragraph);
          } else exec('formatBlock', '<pre>');
        });
      }
      // Toggle blockquote formatting on the current block(s).
      /**
       * Toggle blockquote formatting on the current block(s). Unwrapping
       * restores block children or merges contents into a paragraph.
       */
      function toggleQuote() {
        transact(() => {
          const quote = inside('blockquote');
          if (quote) {
            const paragraph = document.createElement('p');
            if ([...quote.children].some(child => BLOCK_TAGS.has(child.tagName))) {
              const last = quote.lastChild;
              quote.replaceWith(...quote.childNodes);
              if (last) caretAtEnd(last);
            } else {
              paragraph.append(...quote.childNodes);
              quote.replaceWith(paragraph);
              caretAtEnd(paragraph);
            }
          } else exec('formatBlock', '<blockquote>');
        });
      }
      // Leave a code block with Enter, splitting into a normal paragraph after it.
      /**
       * Leave the enclosing <pre> code block, inserting a fresh paragraph
       * after it with the caret inside.
       */
      function exitCodeBlock() {
        transact(() => {
          const pre = inside('pre');
          if (!pre) return;
          const paragraph = document.createElement('p');
          paragraph.append(document.createElement('br'));
          pre.after(paragraph);
          caretAtEnd(paragraph);
        });
      }
      // Insert an <hr> at the caret.
      /**
       * Insert a horizontal rule at the caret, followed by an empty
       * paragraph so typing can continue after it.
       */
      function insertDivider() {
        transact(() => {
          exec('insertHorizontalRule');
          if (editor.lastElementChild?.tagName === 'HR') {
            const paragraph = document.createElement('p');
            paragraph.append(document.createElement('br'));
            editor.append(paragraph);
            caretAtEnd(paragraph);
          }
        });
      }
      // Insert plain text, used by the insert-code affordance.
      /**
       * Insert plain text at the caret (used for code-block content).
       * A trailing newline gets a ZWSP caret host appended, otherwise
       * browsers would place the caret before the newline.
       * @param {string} text - text to insert (newlines normalized to \n)
       */
      function insertCodeText(text) {
        const range = getSelection().getRangeAt(0);
        range.deleteContents();
        const value = text.replace(/\r\n?/g, '\n');
        // A trailing newline needs a caret host, otherwise browsers type before it.
        const node = document.createTextNode(value + (value.endsWith('\n') ? '\u200b' : ''));
        range.insertNode(node);
        range.setStart(node, value.length);
        range.collapse(true);
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        lastSelection = bookmark();
      }
      // Sanitize pasted content and insert it at the caret.
      /**
       * Sanitize pasted clipboard content and insert it at the caret.
       * Inside <pre> the text is inserted literally; elsewhere sanitized HTML
       * or plain text is used.
       * @param {string} html - text/html clipboard payload
       * @param {string} text - text/plain clipboard payload
       */
      function insertPaste(html, text) {
        if (html.length > MAX_HTML || text.length > MAX_HTML) { toast(t('toast.pasteLarge')); return; }
        transact(() => {
          if (inside('pre')) insertCodeText(text || codeText(sanitize(html)));
          else if (html) exec('insertHTML', sanitize(html).innerHTML);
          else exec('insertText', text.replace(/\r\n?/g, '\n'));
        });
      }

      // ---------- dialogs & feedback ----------
      // Update the screen-reader live region.
      /**
       * Update the aria-live region; deferred a frame so repeated writes
       * are announced reliably.
       * @param {string} message - announcement text
       */
      function announce(message) {
        $('#announcer').textContent = '';
        requestAnimationFrame(() => { $('#announcer').textContent = message; });
      }
      // Show a transient toast, optionally with an Undo action.
      /**
       * Show a transient toast notification, optionally with an Undo button.
       * Also announces the message to screen readers.
       * @param {string} message - toast text
       * @param {boolean} [undo=false] - show the Undo action and extend display time
       */
      function toast(message, undo = false) {
        clearTimeout(toastTimer);
        $('#toast-text').textContent = message;
        $('#toast-undo').hidden = !undo;
        $('#toast').classList.add('show');
        announce(message);
        toastTimer = setTimeout(() => $('#toast').classList.remove('show'), undo ? 6500 : 4000);
      }
      // Open a <dialog> modal and remember what opened it for focus restore.
      /**
       * Open a modal <dialog> and remember its opener plus the current
       * selection so focus can be restored on close.
       * @param {HTMLDialogElement} dialog - dialog element to open
       * @param {Element} [opener] - element to refocus later (defaults to activeElement)
       */
      function showDialog(dialog, opener) {
        modalOpeners.set(dialog, { opener: opener || document.activeElement, selection: bookmark() || lastSelection });
        dialog.showModal();
      }
      // Close a dialog and restore focus to its opener.
      /**
       * Close a dialog, tagging it 'changed' in returnValue when the close
       * resulted from a content edit; the close handler restores focus.
       * @param {HTMLDialogElement} dialog
       * @param {boolean} [changed=false] - mark the dialog result as 'changed'
       */
      function closeDialog(dialog, changed = false) {
        dialog.close(changed ? 'changed' : '');
      }
      // Open the link dialog seeded with the current selection or link.
      /**
       * Seed and open the link dialog from the current selection or the
       * <a> element at the caret.
       */
      function openLink() {
        restoreSelection();
        linkSelection = bookmark();
        editingLink = inside('a');
        $('#link-text').value = editingLink?.textContent || getSelection().toString();
        $('#link-url').value = editingLink?.getAttribute('href') || '';
        $('#link-error').hidden = true;
        $('#link-url').removeAttribute('aria-invalid');
        $('#remove-link').hidden = !editingLink;
        showDialog($('#link-dialog'), $('#link-button'));
        $('#link-url').focus();
      }
      // Apply the URL/title from the link form to the selection.
      /**
       * Validate and apply the link form: updates the existing link element,
       * converts a matching selection via execCommand, or inserts a new <a>.
       * @param {Event} event - form submit event
       */
      function saveLink(event) {
        event.preventDefault();
        const href = safeURL($('#link-url').value);
        if (!href) {
          $('#link-error').textContent = t('dlg.link.error');
          $('#link-error').hidden = false;
          $('#link-url').setAttribute('aria-invalid', 'true');
          $('#link-url').focus();
          return;
        }
        const label = $('#link-text').value || href;
        closeDialog($('#link-dialog'), true);
        lastSelection = linkSelection;
        transact(() => {
          if (editingLink?.isConnected && editor.contains(editingLink)) {
            editingLink.setAttribute('href', href);
            if (editingLink.textContent !== label) editingLink.textContent = label;
            caretAtEnd(editingLink);
          } else if (!getSelection().isCollapsed && getSelection().toString() === label) exec('createLink', href);
          else exec('insertHTML', `<a href="${escapeHTML(href)}">${escapeHTML(label)}</a>`);
        });
        editingLink = null;
      }
      // Unwrap the link at the caret, keeping its text.
      /**
       * Unwrap the link at the caret, keeping its text (execCommand 'unlink'
       * fallback when no stored link element exists).
       */
      function removeLink() {
        closeDialog($('#link-dialog'), true);
        lastSelection = linkSelection;
        transact(() => {
          if (editingLink?.isConnected && editor.contains(editingLink)) {
            const last = editingLink.lastChild;
            editingLink.replaceWith(...editingLink.childNodes);
            if (last) caretAtEnd(last);
          } else exec('unlink');
        });
        editingLink = null;
      }
      // ---------- clipboard & export ----------
      // Copy the generated Markdown to the clipboard.
      /**
       * Copy the generated Markdown to the clipboard. Falls back to a dialog
       * with a pre-selected textarea when the async Clipboard API is
       * unavailable or denied.
       * @async
       */
      async function copyMarkdown() {
        updateOutput();
        const text = markdown;
        try {
          if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable.');
          await navigator.clipboard.writeText(text);
          toast(t('toast.copied'));
        } catch {
          $('#copy-area').value = text;
          showDialog($('#copy-dialog'), $('#copy-button'));
          $('#copy-area').focus();
          $('#copy-area').select();
        }
      }
      // Trigger a .md file download.
      /**
       * Download the generated Markdown as a .md file named after the title.
       * @sideeffect creates and clicks a temporary <a download> element
       */
      function exportMarkdown() {
        updateOutput();
        const url = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown;charset=utf-8' }));
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = fileName();
        document.body.append(anchor);
        anchor.click();
        anchor.remove();
        setTimeout(() => URL.revokeObjectURL(url), 30000);
        toast(t('toast.exported', { name: fileName() }));
      }

      // ---------- editor events ----------
      editor.addEventListener('beforeinput', event => {
        if (applying || composing) return;
        if (event.inputType === 'historyUndo' || event.inputType === 'historyRedo') {
          event.preventDefault();
          history(event.inputType === 'historyUndo' ? 'undo' : 'redo');
          return;
        }
        pendingBefore = snapshot();
      });
      editor.addEventListener('input', event => {
        if (applying || composing || event.isComposing) return;
        // inputType groups typing/deletes so a burst of keystrokes becomes one undo step.
        const group = event.inputType === 'insertText' ? 'typing' : /^delete/.test(event.inputType || '') ? 'delete' : '';
        commit(pendingBefore || lastDocument, group);
        pendingBefore = null;
      });
      editor.addEventListener('compositionstart', () => { compositionBefore = snapshot(); composing = true; });
      editor.addEventListener('compositionend', () => {
        composing = false;
        commit(compositionBefore);
        compositionBefore = null;
        pendingBefore = null;
      });
      editor.addEventListener('pointerdown', () => { lastGroup = ''; });
      editor.addEventListener('blur', () => { lastGroup = ''; });
      editor.addEventListener('click', event => { if (event.target.closest('a')) event.preventDefault(); });
      editor.addEventListener('paste', event => {
        event.preventDefault();
        const data = event.clipboardData;
        if (!data) return;
        insertPaste(data.getData('text/html'), data.getData('text/plain'));
      });
      editor.addEventListener('dragover', event => event.preventDefault());
      editor.addEventListener('drop', event => {
        event.preventDefault();
        const data = event.dataTransfer;
        if (!data) return;
        if (data.files.length) { toast(t('toast.pasteHint')); return; }
        const range = document.caretRangeFromPoint?.(event.clientX, event.clientY);
        if (range && editor.contains(range.startContainer)) {
          const selection = getSelection();
          selection.removeAllRanges();
          selection.addRange(range);
          lastSelection = bookmark();
        }
        insertPaste(data.getData('text/html'), data.getData('text/plain'));
      });
      editor.addEventListener('keydown', event => {
        if (event.isComposing || composing) return;
        if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(event.key)) lastGroup = '';
        if (event.key === 'Tab' && inside('li')) {
          event.preventDefault();
          transact(() => exec(event.shiftKey ? 'outdent' : 'indent'));
        } else if (event.key === 'Enter' && inside('pre')) {
          event.preventDefault();
          if (event.metaKey || event.ctrlKey) exitCodeBlock();
          else transact(() => insertCodeText('\n'));
        }
      });
      document.addEventListener('selectionchange', () => { if (!composing && !$('dialog[open]')) updateToolbar(); });
      // ---------- toolbar ----------
      $('#format-toolbar').addEventListener('mousedown', event => { if (event.target.closest('button')) event.preventDefault(); });
      $('#format-toolbar').addEventListener('click', event => {
        const button = event.target.closest('button');
        if (!button || button.disabled) return;
        if (button.dataset.command) transact(() => exec(button.dataset.command));
        else ({
          'inline-code': toggleInlineCode, 'link': openLink, 'quote': toggleQuote,
          'code-block': toggleCodeBlock, 'divider': insertDivider
        })[button.dataset.action]?.();
      });
      $('#block-select').addEventListener('change', event => setBlock(event.target.value));
      // ---------- header actions ----------
      $('#filename').addEventListener('beforeinput', () => { pendingBefore = snapshot(); });
      $('#filename').addEventListener('input', () => { commit(pendingBefore || lastDocument, 'filename'); pendingBefore = null; });
      $('#filename').addEventListener('blur', () => {
        const before = snapshot();
        $('#filename').value = fileName();
        commit(before);
        lastGroup = '';
      });
      $('#undo-button').addEventListener('click', () => history('undo'));
      $('#redo-button').addEventListener('click', () => history('redo'));
      $('#toast-undo').addEventListener('click', () => { history('undo'); $('#toast').classList.remove('show'); });
      $('#copy-button').addEventListener('click', copyMarkdown);
      $('#export-button').addEventListener('click', exportMarkdown);
      $('#help-button').addEventListener('click', () => showDialog($('#help-dialog'), $('#help-button')));
      $('#new-button').addEventListener('click', () => showDialog($('#new-dialog'), $('#new-button')));
      $('#confirm-new').addEventListener('click', () => {
        closeDialog($('#new-dialog'), true);
        const before = snapshot();
        editor.innerHTML = '<p><br></p>';
        $('#filename').value = t('file.untitled') + '.md';
        caretAtEnd(editor.firstElementChild);
        commit(before);
        toast(t('toast.fresh'), true);
      });
      $('#wrap-button').addEventListener('click', () => {
        const wrap = $('#wrap-button').getAttribute('aria-pressed') !== 'true';
        $('#wrap-button').setAttribute('aria-pressed', String(wrap));
        $('#markdown-source').classList.toggle('wrap', wrap);
      });
      $('#link-form').addEventListener('submit', saveLink);
      $('#remove-link').addEventListener('click', removeLink);
      // ---------- dialogs ----------
      $$('dialog').forEach(dialog => {
        dialog.querySelectorAll('[data-close]').forEach(button => button.addEventListener('click', () => closeDialog(dialog)));
        dialog.addEventListener('click', event => {
          if (event.target !== dialog) return;
          const bounds = dialog.getBoundingClientRect();
          if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) closeDialog(dialog);
        });
        dialog.addEventListener('close', () => {
          const opener = modalOpeners.get(dialog);
          if (dialog.returnValue !== 'changed') {
            if (dialog === $('#link-dialog')) { lastSelection = opener?.selection || linkSelection; restoreSelection(); }
            else opener?.opener?.focus({ preventScroll: true });
          }
          dialog.returnValue = '';
        });
      });
      // ---------- keyboard shortcuts ----------
      document.addEventListener('keydown', event => {
        if (event.isComposing || composing || $('dialog[open]') || !(event.metaKey || event.ctrlKey) || event.altKey) return;
        const key = event.key.toLowerCase();
        if (key === 'z') { event.preventDefault(); history(event.shiftKey ? 'redo' : 'undo'); }
        else if (key === 'y') { event.preventDefault(); history('redo'); }
        else if (key === 's') { event.preventDefault(); exportMarkdown(); }
        else if (document.activeElement === editor && key === 'b') { event.preventDefault(); transact(() => exec('bold')); }
        else if (document.activeElement === editor && key === 'i') { event.preventDefault(); transact(() => exec('italic')); }
        else if (document.activeElement === editor && key === 'k') { event.preventDefault(); openLink(); }
      });
      // ---------- autosave & lifecycle ----------
      window.addEventListener('storage', event => {
        // event.key === null means another tab ran localStorage.clear().
        if ((event.key === STORAGE_KEY || event.key === null) && event.newValue !== lastStored) {
          storageLocked = true;
          saved = false;
          storageNotice(t('notice.otherTab'));
          updateSaveStatus();
        }
      });
      window.addEventListener('pagehide', save);
      document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') save(); });
      window.addEventListener('beforeunload', event => {
        if (saveTimer) save();
        if (dirty && !saved) { event.preventDefault(); event.returnValue = ''; }
      });
      const modifier = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl';
      $('#modifier-key').textContent = modifier;
      $('#modifier-key-2').textContent = modifier;
      load();

      // ---------- Language selector ----------
      // Custom dropdown: the button face swaps to a short code on small screens
      // via CSS, while the menu always lists full names. Each language is a
      // separate HTML file, so picking one navigates to it.
      const langSelect = document.getElementById('langSelect');
      if (langSelect) {
        const langBtn = langSelect.querySelector('.lang-btn');
        const langMenu = langSelect.querySelector('.lang-menu');
        const langItems = [...langMenu.querySelectorAll('li')];
        const langFull = langBtn.querySelector('.lang-full');
        const langCode = langBtn.querySelector('.lang-code');
        const curFile = location.pathname.split('/').pop() || 'index.html';
        /**
         * Mark the menu item matching the current page file and update the
         * button label (full name + short code).
         */
        const markLang = () => {
          langItems.forEach(li => {
            const on = li.dataset.value === curFile;
            li.setAttribute('aria-selected', on ? 'true' : 'false');
            if (on) { langFull.textContent = li.dataset.full; langCode.textContent = li.dataset.code; }
          });
        };
        /** Close the language menu and reset aria-expanded. */
        const closeLang = () => { langMenu.hidden = true; langBtn.setAttribute('aria-expanded', 'false'); };
        markLang();
        langBtn.addEventListener('click', e => {
          e.stopPropagation();
          const open = langMenu.hidden;
          langMenu.hidden = !open;
          langBtn.setAttribute('aria-expanded', String(open));
        });
        langItems.forEach(li => li.addEventListener('click', () => { location.href = li.dataset.value; }));
        document.addEventListener('click', e => { if (!langSelect.contains(e.target)) closeLang(); });
        document.addEventListener('keydown', e => { if (e.key === 'Escape') closeLang(); });
      }

      // ---------- Share ----------
      // Share the current page via the Web Share API, falling back to copying the URL.
      const shareBtn = document.getElementById('shareBtn');
      if (shareBtn) shareBtn.addEventListener('click', async () => {
        const data = { title: document.title, url: location.href };
        try {
          if (navigator.share) { await navigator.share(data); }
          else {
            await navigator.clipboard.writeText(location.href);
            toast(t('nav.copied'));
          }
        } catch (e) {}
      });
      // ---------- Footer share + contact dialog ----------
      const footShare = document.getElementById('footShare');
      if (footShare && shareBtn) footShare.addEventListener('click', () => shareBtn.click());

      const contactSheet = document.getElementById('contactSheet');
      const contactBtns = document.querySelectorAll('[data-contact-open]');
      const contactForm = document.getElementById('contactForm');
      const contactStatus = document.getElementById('contactStatus');
      const cfSend = document.getElementById('cfSend');

      /** Hide the contact sheet overlay. */
      function closeContact(){ if (contactSheet) contactSheet.hidden = true; }
      contactBtns.forEach(btn => btn.addEventListener('click', () => {
        if (!contactSheet) return;
        contactStatus.hidden = true; contactStatus.textContent = '';
        contactStatus.className = 'cStatus';
        contactSheet.hidden = false;
        const n = document.getElementById('cfName'); if (n) n.focus();
      }));
      document.querySelectorAll('[data-close-contact]').forEach(el => el.addEventListener('click', closeContact));
      document.addEventListener('keydown', e => { if (e.key === 'Escape' && contactSheet && !contactSheet.hidden) closeContact(); });

      if (contactForm) contactForm.addEventListener('submit', async ev => {
        ev.preventDefault();
        if (cfSend.disabled) return;
        /**
         * Render the contact-form status line with ok/error styling.
         * @param {string} msg - status text
         * @param {boolean} ok - true for success styling, false for error
         */
        const status = (msg, ok) => {
          contactStatus.hidden = false;
          contactStatus.textContent = msg;
          contactStatus.className = 'cStatus ' + (ok ? 'ok' : 'err');
        };
        const name = document.getElementById('cfName').value.trim();
        const email = document.getElementById('cfEmail').value.trim();
        const message = document.getElementById('cfMessage').value.trim();
        if (!name) { status(t('contact.errName'), false); return; }
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { status(t('contact.errEmail'), false); return; }
        if (message.length < 10) { status(t('contact.errMessage'), false); return; }
        cfSend.disabled = true;
        const sendLabel = cfSend.querySelector('span');
        const oldLabel = sendLabel ? sendLabel.textContent : '';
        if (sendLabel) sendLabel.textContent = t('contact.sending');
        try {
          const body = new URLSearchParams({
            name, email, message,
            // Honeypot: bots fill the hidden "website" field; humans never see it.
            website: document.querySelector('#contactForm [name="website"]').value || ''
          });
          const res = await fetch('https://jctansg.alwaysdata.net/contact/', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
            body
          });
          const data = await res.json().catch(() => ({}));
          if (res.ok && data.ok) {
            contactForm.reset();
            status(t('contact.success'), true);
            setTimeout(closeContact, 2200);
          } else {
            status(t('contact.error'), false);
          }
        } catch (e) {
          status(t('contact.error'), false);
        } finally {
          cfSend.disabled = false;
          if (sendLabel) sendLabel.textContent = oldLabel;
        }
      });

    })();
})();
