/**
 * ChatJump — question navigation and prompt index.
 *
 * This file owns the extension's UI and state. It deliberately knows nothing
 * about ChatGPT's markup: every question about the page ("where are the
 * turns?", "who wrote this one?", "what is its id?") goes through CGXDom in
 * src/chatgpt-dom.js, and prompt ordering goes through CGXOrder in
 * src/turn-order.js.
 */
(() => {
  const EXT_NS = "cgx";
  const SIDEBAR_ID = "cgx-sidebar";
  const PREFS_KEY = "chatjump_prefs_v1";
  const TITLE_CACHE_VERSION = "2";
  const DEBOUNCE_MS = 250;
  // A streaming answer mutates the DOM continuously, which resets a plain
  // debounce forever. Cap the total wait so the sidebar still updates mid-answer.
  const MAX_SCAN_DELAY_MS = 800;
  const SEARCH_INPUT_DEBOUNCE_MS = 140;
  const IDLE_TIMEOUT_MS = 300;
  // ChatGPT navigates from the page's own world. A content script runs in an
  // isolated world, so the history.pushState wrapper installed below never
  // sees those calls — reading location.pathname is the only reliable signal.
  // It is a string compare, so polling it often costs nothing.
  const ROUTE_POLL_MS = 150;
  // If a click looked like navigation but the URL never moved, put the list back.
  const NAV_INTENT_TIMEOUT_MS = 1500;
  const INIT_DELAY_MS = 200;
  // How long after a conversation switch we keep ignoring turns belonging to
  // the conversation we just left.
  const STALE_GUARD_MS = 4000;
  const FILE_NAME_EXTENSIONS = new Set([
    "pdf",
    "doc",
    "docx",
    "txt",
    "md",
    "rtf",
    "csv",
    "tsv",
    "xls",
    "xlsx",
    "ppt",
    "pptx",
    "json",
    "xml",
    "yaml",
    "yml",
    "zip",
    "rar",
    "7z",
    "tar",
    "gz",
    "png",
    "jpg",
    "jpeg",
    "gif",
    "webp",
    "bmp",
    "svg",
    "heic",
    "heif",
    "mp3",
    "wav",
    "m4a",
    "ogg",
    "aac",
    "flac",
    "mp4",
    "mov",
    "avi",
    "mkv",
    "webm",
    "srt",
    "vtt",
    "py",
    "js",
    "jsx",
    "ts",
    "tsx",
    "css",
    "html",
    "sql",
    "ipynb"
  ]);
  const FILE_EXT_PATTERN = Array.from(FILE_NAME_EXTENSIONS)
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp)
    .join("|");
  const FILE_NAME_IN_TEXT_RE = new RegExp(
    `([A-Za-z0-9][A-Za-z0-9 _().-]{0,118}\\.(?:${FILE_EXT_PATTERN}))(?=$|[^A-Za-z0-9]|[A-Z]{2,}(?=[a-z]))`,
    "gi"
  );
  const BOOKMARK_SVG = `
    <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
      <path fill="currentColor" d="M6 2c-1.1 0-2 .9-2 2v16l8-3.2 8 3.2V4c0-1.1-.9-2-2-2H6zm0 2h12v13.2l-6-2.4-6 2.4V4z"/>
    </svg>
  `;
  const MINUS_SVG = `
    <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
      <rect x="6" y="11" width="12" height="2" fill="currentColor" rx="1" />
    </svg>
  `;
  let prefsCache = { hiddenByDefault: false, position: "right" };
  const titleCacheByElement = new WeakMap();
  const regexCache = new Map();

  function textPreview(s, max = 120) {
    if (!s) return "";
    const t = s.replace(/\s+/g, " ").trim();
    return t.length > max ? t.slice(0, max - 1) + "…" : t;
  }

  function dedupeStrings(values) {
    const seen = new Set();
    const out = [];
    for (const raw of values || []) {
      const v = String(raw || "").trim();
      if (!v) continue;
      const key = v.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(v);
    }
    return out;
  }

  // FNV-1a. Used to derive a stable id for a prompt when the markup gives us
  // no id of its own — see stableIdForElement.
  function hashString(value) {
    let h = 0x811c9dc5;
    const s = String(value || "");
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(36);
  }

  function sanitizeFileNameCandidate(value) {
    return String(value || "")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/^[`"'([{<\s]+|[`"')\]}>.,;:!?]+$/g, "");
  }

  function escapeRegExp(value) {
    return String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function isLikelyFileName(value) {
    const name = sanitizeFileNameCandidate(value);
    if (!name) return false;
    if (name.length < 3 || name.length > 140) return false;
    if (/[/\\]/.test(name)) return false;
    const dot = name.lastIndexOf(".");
    if (dot <= 0 || dot === name.length - 1) return false;
    const ext = name.slice(dot + 1).toLowerCase();
    return FILE_NAME_EXTENSIONS.has(ext);
  }

  function extractFileNamesFromText(value) {
    const text = String(value || "").replace(/\s+/g, " ").trim();
    if (!text) return [];
    if (!text.includes(".")) return [];
    const matches = [];
    FILE_NAME_IN_TEXT_RE.lastIndex = 0;
    let m = null;
    while ((m = FILE_NAME_IN_TEXT_RE.exec(text))) {
      if (m[1]) matches.push(m[1]);
      if (!m[0]) break;
    }
    FILE_NAME_IN_TEXT_RE.lastIndex = 0;
    return dedupeStrings(matches.map((name) => sanitizeFileNameCandidate(name)).filter((name) => isLikelyFileName(name)));
  }

  function collectFileNameCandidates(source, out) {
    if (!source) return;
    if (isLikelyFileName(source)) {
      out.push(sanitizeFileNameCandidate(source));
      return;
    }
    const parsed = extractFileNamesFromText(source);
    if (parsed.length) out.push(...parsed);
  }

  function extractUploadedFileNames(el) {
    if (!el?.querySelectorAll) return [];
    if (!el.querySelector?.(CGXDom.ATTACHMENT_SELECTOR)) return [];
    const nodes = el.querySelectorAll(CGXDom.ATTACHMENT_SELECTOR);
    if (!nodes.length) return [];

    const names = [];
    nodes.forEach((node) => {
      collectFileNameCandidates(node.getAttribute?.("download"), names);
      collectFileNameCandidates(node.getAttribute?.("title"), names);
      collectFileNameCandidates(node.getAttribute?.("aria-label"), names);
      collectFileNameCandidates(node.textContent, names);
    });
    return dedupeStrings(names);
  }

  function bracketUploadedFileNames(text, fileNames) {
    const names = dedupeStrings(fileNames);
    if (!names.length) return (text || "").trim();
    let out = String(text || "");
    let replacedAny = false;
    const sorted = names.slice().sort((a, b) => b.length - a.length);

    for (const name of sorted) {
      const bracketed = `[${name}]`;
      if (out.includes(bracketed)) continue;
      if (out.includes(name)) {
        out = out.split(name).join(bracketed);
        replacedAny = true;
      }
    }

    if (!replacedAny) {
      const prefix = names.map((name) => `[${name}]`).join(" ");
      out = out ? `${prefix} ${out}` : prefix;
    }

    return out.replace(/\s+/g, " ").trim();
  }

  function bracketStandaloneFileTitle(title) {
    const text = String(title || "").trim();
    if (!text) return "";
    if (/^\[[^\]]+\]$/.test(text)) return text;
    if (!isLikelyFileName(text)) return text;
    return `[${sanitizeFileNameCandidate(text)}]`;
  }

  function extractTextWithoutAttachmentNodes(el) {
    if (!el?.querySelectorAll) return (el?.textContent || "").trim();
    if (!el.querySelector?.(CGXDom.ATTACHMENT_SELECTOR)) {
      return String(el.textContent || "").replace(/\s+/g, " ").trim();
    }
    const attachmentNodes = el.querySelectorAll(CGXDom.ATTACHMENT_SELECTOR);
    const skipSet = new Set(attachmentNodes);
    const parts = [];
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        let parent = node.parentNode;
        while (parent && parent !== el) {
          if (skipSet.has(parent)) return NodeFilter.FILTER_REJECT;
          parent = parent.parentNode;
        }
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    while (walker.nextNode()) {
      const v = walker.currentNode.nodeValue;
      if (v) parts.push(v);
    }
    return parts.join(" ").replace(/\s+/g, " ").trim();
  }

  function getCachedRegex(pattern, flags) {
    const key = `${flags}:${pattern}`;
    let re = regexCache.get(key);
    if (!re) {
      re = new RegExp(pattern, flags);
      if (regexCache.size > 200) regexCache.clear();
      regexCache.set(key, re);
    }
    re.lastIndex = 0;
    return re;
  }

  function stripFileArtifactsFromText(text, fileNames) {
    let out = String(text || "");
    const names = dedupeStrings(fileNames);
    if (!names.length) return out.replace(/\s+/g, " ").trim();

    const exts = [];
    for (const name of names) {
      const cleanName = sanitizeFileNameCandidate(name);
      if (!cleanName) continue;
      const dot = cleanName.lastIndexOf(".");
      const ext = dot > 0 ? cleanName.slice(dot + 1) : "";
      if (ext) exts.push(ext);
      const escapedName = escapeRegExp(cleanName);
      if (ext) {
        const escapedExt = escapeRegExp(ext);
        out = out.replace(getCachedRegex(`${escapedName}\\s*${escapedExt}(?=\\b|\\s|$)`, "gi"), "");
      }
      out = out.replace(getCachedRegex(escapedName, "gi"), "");
    }

    const uniqueExts = dedupeStrings(exts);
    if (uniqueExts.length) {
      const extPattern = uniqueExts.map((ext) => escapeRegExp(ext)).join("|");
      out = out.replace(getCachedRegex(`\\b(?:${extPattern})\\b`, "gi"), "");
      out = out.replace(getCachedRegex(`(^|\\s)(?:${extPattern})(?=[A-Za-z])`, "gi"), "$1");
    }

    return out.replace(/\s+/g, " ").trim();
  }

  function extractAttachmentLikeFileNamesFromText(textInput) {
    const text = String(textInput || "").replace(/\s+/g, " ").trim();
    if (!text) return [];
    const candidates = extractFileNamesFromText(text);
    if (!candidates.length) return [];

    const lower = text.toLowerCase();
    const out = [];
    for (const name of candidates) {
      const idx = lower.indexOf(name.toLowerCase());
      if (idx < 0) continue;
      const after = text.slice(idx + name.length);
      const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : "";
      const hasBadge = ext ? getCachedRegex(`^\\s*${escapeRegExp(ext)}\\b`, "i").test(after) : false;
      const hasGluedBadge = /^[A-Z]{2,}(?=[A-Za-z])/.test(after);
      if (hasBadge || hasGluedBadge) out.push(name);
    }
    return dedupeStrings(out);
  }

  function extractAttachmentLikeFileNamesFromMessageText(el) {
    return extractAttachmentLikeFileNamesFromText(el?.textContent || "");
  }

  function normalizeAttachmentArtifactsInTitle(title) {
    const text = String(title || "").replace(/\s+/g, " ").trim();
    if (!text) return "";
    const files = extractAttachmentLikeFileNamesFromText(text);
    if (!files.length) return text;
    const cleanedPromptText = stripFileArtifactsFromText(text, files);
    return bracketUploadedFileNames(cleanedPromptText, files) || text;
  }

  function safeAttrSelector(value) {
    if (window.CSS && CSS.escape) return CSS.escape(value);
    return String(value).replace(/"/g, '\\"');
  }

  function applyThemeFromDom() {
    const theme = CGXDom.detectTheme();
    if (theme) document.documentElement.setAttribute("data-cgx-theme", theme);
    else document.documentElement.removeAttribute("data-cgx-theme");
  }

  function isChatRoute(pathname = location.pathname) {
    return CGXDom.isChatRoute(pathname);
  }

  function removeInjectedUI() {
    document.getElementById(SIDEBAR_ID)?.remove();
    document.getElementById("cgx-show-pill")?.remove();
  }

  function classifyMutations(records) {
    let hasChange = false;
    let hasRemoval = false;
    for (const m of records) {
      const target = m.target.nodeType === 1 ? m.target : m.target.parentElement;
      const prompt = target?.closest("[data-cgx-id]");
      const entry = prompt && indexById.get(prompt.getAttribute("data-cgx-id"));
      if (entry?.el === prompt && /^\[(?:Media|Empty)\]$/.test(entry.title)) {
        titleCacheByElement.delete(prompt);
        prompt.removeAttribute(`data-${EXT_NS}-title`);
        forceFullScan = true;
        hasChange = true;
      }
      if (m.type !== "childList") continue;
      if (!hasChange && m.addedNodes) {
        for (const node of m.addedNodes) {
          if (CGXDom.containsMessage(node)) { hasChange = true; break; }
        }
      }
      if (m.removedNodes) {
        for (const node of m.removedNodes) {
          if (CGXDom.containsMessage(node)) {
            hasChange = true;
            hasRemoval = true;
            break;
          }
        }
      }
    }
    return { hasChange, hasRemoval };
  }

  function extractUserText(el, uploadedFiles) {
    const files = Array.isArray(uploadedFiles) ? uploadedFiles : extractUploadedFileNames(el);
    if (!files.length) return String(el?.textContent || "").replace(/\s+/g, " ").trim();
    const txtWithoutAttachments = extractTextWithoutAttachmentNodes(el);
    const cleanedPromptText = stripFileArtifactsFromText(txtWithoutAttachments, files);
    return bracketUploadedFileNames(cleanedPromptText, files);
  }

  function getCachedTitle(el) {
    const memoTitle = titleCacheByElement.get(el);
    if (memoTitle != null && memoTitle !== "[Media]") return memoTitle;

    const cached = el.getAttribute?.(`data-${EXT_NS}-title`);
    const cachedVersion = el.getAttribute?.(`data-${EXT_NS}-title-ver`);
    if (cached && cached !== "[Media]" && cachedVersion === TITLE_CACHE_VERSION) {
      titleCacheByElement.set(el, cached);
      return cached;
    }

    const uploadedFiles = dedupeStrings([
      ...extractUploadedFileNames(el),
      ...extractAttachmentLikeFileNamesFromMessageText(el)
    ]);
    const raw = extractUserText(el, uploadedFiles);
    const baseTitle = textPreview(raw.split("\n").find(Boolean) || raw, 90);
    const title = normalizeAttachmentArtifactsInTitle(bracketStandaloneFileTitle(baseTitle) || "[Media]");
    el.setAttribute?.(`data-${EXT_NS}-title`, title);
    el.setAttribute?.(`data-${EXT_NS}-title-ver`, TITLE_CACHE_VERSION);
    titleCacheByElement.set(el, title);
    return title;
  }

  /**
   * A key for a turn that survives ChatGPT unmounting and remounting it.
   *
   * Order matters. An id we already stamped wins, then whatever id the markup
   * exposes, then the absolute turn number. Only if all of those are missing do
   * we fall back to hashing the prompt text — remounting must not mint a new
   * id, or the sidebar fills up with duplicates of the same question.
   */
  function stableIdForElement(el, idx, role) {
    const existing = el.getAttribute(`data-${EXT_NS}-id`);
    if (existing) return existing;

    let base = CGXDom.stableKey(el);
    if (!base) {
      const turn = CGXDom.turnNumber(el);
      if (turn != null) base = `turn${turn}`;
    }
    if (!base && role === CGXDom.ROLE_USER) {
      // Two prompts with identical text would collide; upsertUserEntry
      // disambiguates when it sees both mounted at once.
      base = `h${hashString((el.textContent || "").replace(/\s+/g, " ").trim())}`;
    }
    if (!base) base = `${idx.toString(36)}_${Math.random().toString(36).slice(2, 9)}`;

    const id = `${EXT_NS}_${base}`;
    el.setAttribute(`data-${EXT_NS}-id`, id);
    return id;
  }

  function ensureSidebar() {
    let sb = document.getElementById(SIDEBAR_ID);
    if (sb) return sb;

    sb = document.createElement("div");
    sb.id = SIDEBAR_ID;
    sb.dataset.position = prefsCache.position;
    sb.classList.add("cgx-hidden");
    sb.inert = true;
    sb.setAttribute("aria-hidden", "true");

    sb.innerHTML = `
      <div id="cgx-header">
        <div id="cgx-brand-row">
          <strong id="cgx-brand">ChatJump</strong>
          <select id="cgx-position" class="cgx-btn" aria-label="ChatJump position">
            <option value="left">Top left</option>
            <option value="right">Top right</option>
          </select>
        </div>
        <div id="cgx-title-row">
          <label id="cgx-hidden-default-row" for="cgx-hidden-default">
            <span>Hidden by Default</span>
            <span class="cgx-switch">
              <input type="checkbox" id="cgx-hidden-default" />
              <span class="cgx-switch-track" aria-hidden="true"></span>
            </span>
          </label>
          <button class="cgx-btn cgx-icon-btn" id="cgx-hide" title="Hide sidebar (Alt+N to show again)" aria-label="Hide sidebar">
            ${MINUS_SVG}
          </button>
        </div>
        <div id="cgx-search-row">
          <input id="cgx-search" aria-label="Search questions" placeholder="Search questions…" />
          <button type="button" class="cgx-btn" id="cgx-refresh" title="Refresh the question list">Refresh</button>
        </div>
      </div>
      <div id="cgx-status" role="status" aria-live="polite"></div>
      <div id="cgx-list" aria-label="Questions"></div>
    `;

    document.documentElement.appendChild(sb);
    updateSidebarInset();
    ensureShowPill();
    const position = sb.querySelector("#cgx-position");
    position.value = prefsCache.position;
    position.addEventListener("change", () => {
      prefsCache.position = position.value;
      sb.dataset.position = prefsCache.position;
      const pill = document.getElementById("cgx-show-pill");
      if (pill) pill.dataset.position = prefsCache.position;
      void savePrefs();
    });

    // Hide button
    sb.querySelector("#cgx-hide").addEventListener("click", () => hideSidebar());

    // Search filter
    const search = sb.querySelector("#cgx-search");
    search.addEventListener("input", scheduleSearchRender);
    sb.querySelector("#cgx-list").addEventListener("click", onListClick);
    sb.querySelector("#cgx-refresh").addEventListener("click", () => {
      if (location.pathname !== lastPath) {
        void handleRouteChange();
        return;
      }
      CGXDom.resetStrategy();
      startObserver();
      void scanAndRender({ force: true });
      void loadFromApi(routeEpoch).catch(() => {});
    });

    const hiddenDefaultToggle = sb.querySelector("#cgx-hidden-default");
    syncHiddenByDefaultToggle(sb);
    hiddenDefaultToggle.addEventListener("change", () => {
      setHiddenByDefault(hiddenDefaultToggle.checked);
    });

    return sb;
  }

  function ensureShowPill() {
    if (!isChatRoute()) return null;
    let pill = document.getElementById("cgx-show-pill");
    if (pill) return pill;

    pill = document.createElement("button");
    pill.type = "button";
    pill.id = "cgx-show-pill";
    pill.dataset.position = prefsCache.position;
    pill.setAttribute("aria-label", "Show sidebar (Alt+N)");
    pill.setAttribute("title", "Show sidebar (Alt+N)");
    pill.innerHTML = BOOKMARK_SVG;

    pill.addEventListener("click", () => showSidebar());

    document.documentElement.appendChild(pill);
    return pill;
  }

  function isSidebarHidden(sb) {
    return !!sb?.classList?.contains("cgx-hidden");
  }

  function showSidebar() {
    const sb = ensureSidebar();
    const pill = document.getElementById("cgx-show-pill");
    const restoreFocus = pill && document.activeElement === pill;
    sb.classList.remove("cgx-hidden");
    sb.inert = false;
    sb.setAttribute("aria-hidden", "false");
    pill?.remove();
    if (restoreFocus) sb.querySelector("#cgx-search")?.focus();
  }

  function hideSidebar() {
    const sb = ensureSidebar();
    const restoreFocus = sb.contains(document.activeElement);
    sb.classList.add("cgx-hidden");
    sb.inert = true;
    sb.setAttribute("aria-hidden", "true");
    const pill = ensureShowPill();
    if (restoreFocus) pill?.focus();
  }

  function applySidebarDefaultVisibility() {
    if (prefsCache.hiddenByDefault) hideSidebar();
    else showSidebar();
  }

  // ---------- Storage ----------
  function normalizePrefs(raw) {
    const prefs = raw && typeof raw === "object" ? raw : {};
    const hasHiddenByDefault = Object.prototype.hasOwnProperty.call(prefs, "hiddenByDefault");
    const hiddenByDefault = hasHiddenByDefault ? !!prefs.hiddenByDefault : false;
    return {
      hiddenByDefault,
      position: prefs.position === "left" ? "left" : "right"
    };
  }

  async function loadPrefs() {
    return new Promise((resolve) => {
      chrome.storage.local.get([PREFS_KEY], (res) => resolve(normalizePrefs(res[PREFS_KEY])));
    });
  }

  async function savePrefs(prefs = prefsCache) {
    const next = normalizePrefs(prefs);
    return new Promise((resolve) => {
      chrome.storage.local.set({ [PREFS_KEY]: next }, () => resolve());
    });
  }

  async function setHiddenByDefault(value) {
    prefsCache.hiddenByDefault = !!value;
    await savePrefs(prefsCache);
  }

  function syncHiddenByDefaultToggle(root = document) {
    const toggle = root.querySelector?.("#cgx-hidden-default");
    if (toggle) toggle.checked = !!prefsCache.hiddenByDefault;
  }

  // ---------- Sidebar index ----------
  // Prompts accumulate in `indexById` (keyed by a stable id) instead of being
  // rebuilt from the DOM on every scan. ChatGPT virtualizes/windows long
  // conversations, so questions that scroll out of view leave the DOM; keeping
  // them here is what lets the sidebar list *all* prompts in long chats.
  let indexById = new Map(); // stableId -> {id, el, title, titleLower, turn, rank, seq, idx, anchorHint}
  let discoverySeq = 0;
  let currentIndex = []; // ordered snapshot of indexById, used for rendering
  let lastRenderedFilter = "";
  let lastUserSignature = "";
  let forceFullScan = true;
  let searchRenderTimer = null;

  function setCurrentIndex(nextIndex) {
    currentIndex = nextIndex || [];
  }

  function resetScanState() {
    revealSequence++;
    const status = document.getElementById("cgx-status");
    if (status) status.textContent = "";
    indexById.clear();
    discoverySeq = 0;
    setCurrentIndex([]);
    lastUserSignature = "";
    forceFullScan = true;
    apiOrder = null;
    regexCache.clear();
    CGXDom.resetStrategy();
  }

  function clearSearchRenderTimer() {
    if (!searchRenderTimer) return;
    clearTimeout(searchRenderTimer);
    searchRenderTimer = null;
  }

  function getSidebarFilterValue(root = document.getElementById(SIDEBAR_ID)) {
    const input = root?.querySelector?.("#cgx-search");
    return (input?.value || "").trim().toLowerCase();
  }

  function scheduleSearchRender() {
    clearSearchRenderTimer();
    searchRenderTimer = setTimeout(() => {
      searchRenderTimer = null;
      const q = getSidebarFilterValue();
      if (q === lastRenderedFilter) return;
      renderList(currentIndex, q);
      lastRenderedFilter = q;
    }, SEARCH_INPUT_DEBOUNCE_MS);
  }

  // ---------- Jumping to a prompt ----------
  // The sidebar lists every prompt, but ChatGPT only mounts a window of them,
  // so the one being clicked often has no element yet. Look for it, then fall
  // back to scrolling the thread until ChatGPT renders it.
  const HUNT_ATTEMPTS = 18;
  const HUNT_MOUNT_TIMEOUT_MS = 300;
  const SETTLE_PASSES = 6;
  const SETTLE_PAUSE_MS = 90;
  const POLL_STEP_MS = 30;

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  // Poll until `predicate` returns something truthy, or give up. Used instead
  // of a fixed number of frames because how long ChatGPT takes to render a
  // freshly scrolled-to turn varies a lot with thread length.
  async function waitFor(predicate, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = predicate();
      if (value) return value;
      if (Date.now() >= deadline) return null;
      await sleep(POLL_STEP_MS);
    }
  }

  function findScroller() {
    const root = CGXDom.conversationRoot();
    const anchor = root.querySelector("[data-chatgpt-search-message-ids], [data-message-id]") || root;
    let el = anchor;
    while (el && el !== document.body) {
      if (el.scrollHeight > el.clientHeight + 32) {
        const overflowY = getComputedStyle(el).overflowY;
        if (overflowY === "auto" || overflowY === "scroll") return el;
      }
      el = el.parentElement;
    }
    return document.scrollingElement || document.documentElement;
  }

  function messageElement(messageId, includePlaceholder = true) {
    if (!messageId) return null;
    const safe = safeAttrSelector(messageId);
    // Queried separately, not as one comma selector: the container wraps the
    // message, so a combined query would return the container by document
    // order. Callers need the message itself when it exists — it is what the
    // turn scan yields.
    return (
      document.querySelector(`[data-chatgpt-search-message-ids~="${safe}"]`) ||
      document.querySelector(`[data-message-id="${safe}"]`) ||
      // Placeholder that survives when the message itself is unmounted; still
      // worth scrolling to.
      (includePlaceholder && (document.querySelector(`[data-turn-id-container="${safe}"]`) ||
      document.querySelector(`[data-turn-key="${safe}"]`) ||
      document.querySelector(`[data-turn-id="${safe}"]`))) || null
    );
  }

  // Which slice of the conversation is mounted, expressed in API positions.
  function mountedApiRange(scroller = findScroller(), visibleOnly = true) {
    if (!apiOrder) return null;
    let min = Infinity;
    let max = -Infinity;
    const viewport = scroller === document.scrollingElement
      ? { top: 0, bottom: window.innerHeight }
      : scroller.getBoundingClientRect();
    for (const el of CGXDom.conversationRoot().querySelectorAll("[data-chatgpt-search-message-ids], [data-message-id], [data-turn-key]")) {
      const rect = el.getBoundingClientRect();
      const top = viewport.bottom > viewport.top ? viewport.top : 0;
      const bottom = viewport.bottom > viewport.top ? viewport.bottom : scroller.clientHeight;
      if (visibleOnly && (rect.bottom <= top || rect.top >= bottom)) continue;
      const pos = apiOrder.get(CGXDom.stableKey(el) || el.getAttribute("data-turn-key"));
      if (pos == null) continue;
      if (pos < min) min = pos;
      if (pos > max) max = pos;
    }
    return min === Infinity ? null : { min, max };
  }

  // The top of a long transcript can be the start of a partial history.
  // ChatGPT prepends older pages and adjusts scrollTop to preserve the view.
  async function loadEarlierTurns(entry, scroller, isCurrent, jumpDeadline) {
    for (let batch = 0; batch < 80 && isCurrent(); batch++) {
      const before = mountedApiRange(scroller, false)?.min;
      const height = scroller.scrollHeight;
      // Let the virtualizer finish anchoring the previous batch before
      // touching the top again. Keep requesting the top while it shifts.
      const deadline = Math.min(jumpDeadline, Date.now() + 8000);
      let advanced = false;
      while (Date.now() < deadline && isCurrent()) {
        const target = messageElement(entry.messageId);
        if (target) return target;
        const earliest = mountedApiRange(scroller, false)?.min;
        if ((earliest != null && (before == null || earliest < before)) || scroller.scrollHeight > height + 32) {
          advanced = true;
          break;
        }
        scroller.scrollTop = 0;
        await sleep(150);
      }
      const range = mountedApiRange(scroller);
      if (!advanced || (range && range.min <= entry.apiIndex)) break;
    }
    return null;
  }

  // Bisect on scroll position until the wanted turn mounts. Each pass compares
  // the target against the range currently on screen, so it converges in a few
  // steps instead of crawling the thread.
  async function huntForMessage(entry, isCurrent) {
    if (!entry.messageId) return null;
    const scroller = findScroller();
    if (scroller.scrollHeight - scroller.clientHeight <= 0) return null;

    const total = apiOrder?.size || currentIndex.length || 1;
    const position = entry.apiIndex != null ? entry.apiIndex : Math.max(0, currentIndex.indexOf(entry));
    let lo = 0;
    let hi = 1;
    const jumpDeadline = Date.now() + 30000;
    let guess = Math.min(1, Math.max(0, position / Math.max(1, total - 1)));

    for (let attempt = 0; attempt < HUNT_ATTEMPTS; attempt++) {
      if (!isCurrent() || Date.now() >= jumpDeadline) return null;
      scroller.scrollTop = (scroller.scrollHeight - scroller.clientHeight) * guess;
      const found = await waitFor(() => messageElement(entry.messageId), HUNT_MOUNT_TIMEOUT_MS);
      if (!isCurrent()) return null;
      if (found) return found;

      const range = mountedApiRange(scroller);
      if (entry.apiIndex != null && (guess < 0.005 || scroller.scrollTop <= 1) &&
          (!range || entry.apiIndex < range.min)) {
        const earlier = await loadEarlierTurns(entry, scroller, isCurrent, jumpDeadline);
        if (earlier || !isCurrent()) return earlier;
        // The scroll range changed as older pages arrived. Start again.
        lo = 0;
        hi = 1;
        guess = position / Math.max(1, total - 1);
        const updated = mountedApiRange(scroller);
        if (updated && updated.min > entry.apiIndex && guess === 0) return null;
        continue;
      }
      if (!range || entry.apiIndex == null || (entry.apiIndex >= range.min && entry.apiIndex <= range.max)) {
        // Empty or mixed render windows provide no reliable direction. Probe
        // the edges first, then sample the remaining scroll range.
        guess = attempt === 0 ? 0 : attempt === 1 ? 1 : (attempt - 1) / (HUNT_ATTEMPTS - 2);
        continue;
      }
      if (entry.apiIndex < range.min) hi = Math.min(hi, guess);
      else lo = Math.max(lo, guess);
      guess = (lo + hi) / 2;
    }
    return messageElement(entry.messageId);
  }

  /**
   * Bring a turn to rest near the top of the viewport.
   *
   * Scrolling to a turn is not a single operation. Landing there makes ChatGPT
   * mount the turns around it, which changes the height of everything above
   * and shifts the target out from under the scroll — a smooth scroll gets
   * abandoned mid-flight and stops short, which is why a jump used to need a
   * second click. So: jump instantly, let the thread relayout, look at where
   * the target actually ended up, and correct until it stays put.
   */
  async function settleOnElement(entry, initial, isCurrent) {
    let el = initial;
    for (let pass = 0; pass < SETTLE_PASSES; pass++) {
      if (!isCurrent()) return null;
      if (!el?.isConnected) {
        el = entry.messageId ? await waitFor(() => messageElement(entry.messageId), HUNT_MOUNT_TIMEOUT_MS) : null;
        if (!isCurrent()) return null;
        if (!el) return null;
      }

      const rect = el.getBoundingClientRect();
      const mounted = messageElement(entry.messageId, false);
      const placeholder = !mounted && !el.textContent.trim() && !el.querySelector("img");
      const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 0;
      const restingNearTop = rect.top >= 0 && rect.top <= Math.max(120, viewportHeight * 0.5);
      if (restingNearTop && !placeholder && rect.height > 0) return el;

      // Explicit instant scrolling overrides site-wide smooth scrolling and
      // cannot be interrupted by the relayout it triggers.
      el.scrollIntoView({ behavior: "instant", block: "start" });
      await sleep(SETTLE_PAUSE_MS);
      if (entry.messageId) el = messageElement(entry.messageId) || el;
    }
    if (!el?.isConnected || !isCurrent()) return null;
    const rect = el.getBoundingClientRect();
    const visible = rect.height > 0 && rect.bottom > 0 && rect.top < window.innerHeight;
    return visible && (messageElement(entry.messageId, false) || el.textContent.trim() || el.querySelector("img"))
      ? el : null;
  }

  function flashElement(el) {
    el.classList.remove("cgx-highlight");
    void el.offsetWidth;
    el.classList.add("cgx-highlight");
    setTimeout(() => el?.classList?.remove("cgx-highlight"), 1300);
  }

  let revealSequence = 0;
  async function revealEntry(entry) {
    if (!entry) return;
    const sequence = ++revealSequence;
    const epoch = routeEpoch;
    const path = location.pathname;
    const isCurrent = () => sequence === revealSequence && epoch === routeEpoch && path === location.pathname;
    const status = document.getElementById("cgx-status");
    if (status) status.textContent = "";
    try {
      let el = entry.el?.isConnected ? entry.el : messageElement(entry.messageId);
      if (!el) el = await huntForMessage(entry, isCurrent);
      if (!isCurrent()) return;
      if (!el) throw new Error("Question not mounted");
      el = await settleOnElement(entry, el, isCurrent);
      if (!isCurrent()) return;
      if (!el?.isConnected) throw new Error("Question unmounted");
      entry.el = el;
      flashElement(el);
      if (status) status.textContent = "";
    } catch {
      if (isCurrent() && status) status.textContent = "Couldn’t reach this question. Refresh the list and try again.";
    }
  }

  function handleIndexItemClick(it) {
    void revealEntry(it);
  }

  function onListClick(event) {
    const card = event?.target?.closest?.(".cgx-item[data-cgx-id]");
    if (!card) return;
    const itemId = card.getAttribute("data-cgx-id");
    if (!itemId) return;
    handleIndexItemClick(indexById.get(itemId));
  }

  // When ChatGPT switches conversations it swaps the thread in place, and for
  // a moment the outgoing conversation's turns are still mounted. Without this
  // they get indexed into the incoming conversation's list, where they linger
  // because the index is cumulative.
  let staleMessageKeys = null;
  let staleGuardUntil = 0;
  let staleForPath = "";

  function beginConversationSwitch(targetPath) {
    // Both the link click and the URL poll call this for the same navigation.
    // Only the first may snapshot: by the time the second runs, turns from the
    // *incoming* conversation may already be mounted, and marking those stale
    // would hide the very questions we are switching to.
    if (staleMessageKeys && staleForPath === targetPath) return;
    staleForPath = targetPath;
    const keys = new Set();
    for (const el of CGXDom.conversationRoot().querySelectorAll("[data-chatgpt-search-message-ids], [data-message-id], [data-turn-id]")) {
      const key = CGXDom.stableKey(el);
      if (key) keys.add(key);
    }
    staleMessageKeys = keys.size ? keys : null;
    staleGuardUntil = Date.now() + STALE_GUARD_MS;
  }

  function dropStaleTurns(scan) {
    if (!staleMessageKeys) return scan;
    if (Date.now() > staleGuardUntil) {
      // Safety valve: never let the guard wedge the sidebar shut, e.g. if the
      // incoming conversation happens to be the one we just left.
      staleMessageKeys = null;
      return scan;
    }

    const keep = scan.turns.filter((t) => {
      const key = CGXDom.stableKey(t.el);
      return key == null || !staleMessageKeys.has(key);
    });
    if (keep.length === scan.turns.length) {
      staleMessageKeys = null;
      return scan;
    }

    const user = [];
    const assistant = [];
    for (const t of keep) {
      if (t.role === CGXDom.ROLE_USER) user.push(t.el);
      else if (t.role === CGXDom.ROLE_ASSISTANT) assistant.push(t.el);
    }
    return { strategy: scan.strategy, turns: keep, user, assistant };
  }

  function renderIfNeeded(changed, q) {
    if (changed || q !== lastRenderedFilter || forceFullScan) {
      renderList(currentIndex, q);
      lastRenderedFilter = q;
    }
  }

  // Insert or refresh a prompt in the cumulative store. Returns the entry plus
  // whether the ordered view needs rebuilding (new entry, or title/turn
  // changed). A moved DOM node (same id) just refreshes `el` silently.
  function upsertUserEntry(el, domIndex, seenThisScan) {
    let id = stableIdForElement(el, domIndex, CGXDom.ROLE_USER);

    // Two different prompts resolved to the same id — only possible via the
    // text-hash fallback, when a question was asked twice verbatim. Give the
    // later one its own id so both stay listed.
    if (seenThisScan?.has(id)) {
      let suffix = 2;
      while (seenThisScan.has(`${id}#${suffix}`)) suffix++;
      id = `${id}#${suffix}`;
      el.setAttribute(`data-${EXT_NS}-id`, id);
    }
    seenThisScan?.add(id);

    const title = getCachedTitle(el) || "[Media]";
    const turn = CGXDom.turnNumber(el);
    const existing = indexById.get(id);
    if (!existing) {
      const entry = {
        id,
        el,
        messageId: CGXDom.stableKey(el),
        title,
        titleLower: title.toLowerCase(),
        turn,
        rank: null,
        apiIndex: null,
        seq: discoverySeq++,
        idx: 0,
        anchorHint: ""
      };
      indexById.set(id, entry);
      return { entry, changed: true };
    }

    existing.el = el;
    if (!existing.messageId) existing.messageId = CGXDom.stableKey(el);
    let changed = false;
    // The API text is the whole prompt; the DOM version is whatever survived
    // rendering, so don't let a rescan downgrade it.
    if ((existing.apiIndex == null || (existing.apiTitleIsFallback && title !== "[Media]")) &&
        existing.title !== title) {
      existing.title = title;
      existing.titleLower = title.toLowerCase();
      changed = true;
    }
    // Never clobber a known turn number with null. Ordering switches to
    // relative ranks the moment a single entry loses its number, so a
    // transient read failure must not flip the whole list.
    if (turn != null && existing.turn !== turn) {
      existing.turn = turn;
      changed = true;
    }
    return { entry: existing, changed };
  }

  // ---------- Conversation API ----------
  // The API is authoritative for *which* prompts exist and in what order; the
  // DOM only supplies live elements to scroll to. Everything here
  // degrades to null/no-op if the fetch fails, leaving the DOM path in charge.
  let apiOrder = null; // messageId -> position on the active branch
  let apiRequestSequence = 0;

  function titleFromApiMessage(message) {
    const files = dedupeStrings(message.attachments || []);
    const firstLine = (message.text || "").split("\n").find((line) => line.trim()) || message.text || "";
    const base = textPreview(firstLine, 90);
    if (files.length) return bracketUploadedFileNames(base, files) || `[${files[0]}]`;
    if (base) return bracketStandaloneFileTitle(base);
    return message.mediaCount ? "[Media]" : "[Empty]";
  }

  function mergeApiMessages(messages) {
    const keep = new Set();

    for (const message of messages) {
      if (message.role !== CGXDom.ROLE_USER) continue;
      const id = `${EXT_NS}_${message.id}`;
      keep.add(id);
      const title = titleFromApiMessage(message);
      const apiTitleIsFallback = title === "[Media]" || title === "[Empty]";
      const existing = indexById.get(id);
      if (existing) {
        existing.apiIndex = message.index;
        existing.messageId = message.id;
        existing.apiTitleIsFallback = apiTitleIsFallback;
        if (existing.title !== title && (!apiTitleIsFallback || /^\[(?:Media|Empty)\]$/.test(existing.title))) {
          existing.title = title;
          existing.titleLower = title.toLowerCase();
        }
        continue;
      }
      indexById.set(id, {
        id,
        el: null,
        messageId: message.id,
        title,
        titleLower: title.toLowerCase(),
        turn: null,
        rank: null,
        apiIndex: message.index,
        apiTitleIsFallback,
        seq: discoverySeq++,
        idx: 0,
        anchorHint: ""
      });
    }

    // Drop anything the API didn't list. A prompt that is on screen right now
    // is on the active branch by definition, so it survives even if it arrived
    // after the fetch; the rest are abandoned edit branches or leftovers from
    // a conversation we already navigated away from.
    for (const [id, entry] of Array.from(indexById)) {
      if (keep.has(id) || entry.el?.isConnected) continue;
      indexById.delete(id);
    }
  }

  async function loadFromApi(epoch) {
    const pathname = location.pathname;
    const conversationId = CGXApi.conversationIdFromPath(pathname);
    if (!conversationId) return;

    const sequence = ++apiRequestSequence;
    const result = await CGXApi.fetchConversation(conversationId);
    if (!result || epoch !== routeEpoch || sequence !== apiRequestSequence || pathname !== location.pathname) return;

    apiOrder = result.order;
    mergeApiMessages(result.messages);
    rebuildOrderedIndex();
    renderList(currentIndex, getSidebarFilterValue());
    // Re-attach element references for whatever ChatGPT has actually mounted.
    forceFullScan = true;
    await scanAndRender();
  }

  function mergeUserNodesIntoIndex(userNodes) {
    let changed = false;
    const seenThisScan = new Set();
    const observed = [];

    for (let i = 0; i < userNodes.length; i++) {
      const el = userNodes[i];
      if (CGXDom.isComposer(el)) continue;
      const { entry, changed: entryChanged } = upsertUserEntry(el, i, seenThisScan);
      if (entryChanged) changed = true;
      observed.push(entry);
    }

    // Keep relative ranks current even when absolute turn numbers are
    // available, so ordering survives ChatGPT dropping that attribute later.
    if (observed.length && CGXOrder.reconcile(observed, indexById.values())) changed = true;
    return changed;
  }

  // Rebuild the ordered render snapshot from the store. Turn-number collisions
  // (editing a prompt spawns a new branch that reuses turn numbers) are resolved
  // in favour of the live in-DOM entry, pruning the stale branch from the store.
  function rebuildOrderedIndex() {
    const entries = Array.from(indexById.values());
    if (!entries.length) {
      setCurrentIndex([]);
      return;
    }

    if (entries.every(CGXOrder.hasTurn)) {
      const byTurn = new Map();
      for (const e of entries) {
        const prev = byTurn.get(e.turn);
        if (!prev) {
          byTurn.set(e.turn, e);
          continue;
        }
        const eLive = !!e.el?.isConnected;
        const prevLive = !!prev.el?.isConnected;
        if (eLive !== prevLive ? eLive : e.seq > prev.seq) byTurn.set(e.turn, e);
      }
      if (byTurn.size !== entries.length) {
        const keep = new Set(byTurn.values());
        for (const [id, e] of indexById) {
          if (!keep.has(e)) indexById.delete(id);
        }
      }
    }

    const ordered = CGXOrder.sortEntries(indexById.values());
    for (let i = 0; i < ordered.length; i++) ordered[i].idx = i + 1;
    setCurrentIndex(ordered);
  }

  function renderPlaceholder(text) {
    const list = ensureSidebar().querySelector("#cgx-list");
    const existing = list.firstElementChild;
    if (list.childElementCount === 1 && existing?.classList?.contains("cgx-muted")) {
      if (existing.textContent !== text) existing.textContent = text;
      return;
    }
    const div = document.createElement("div");
    div.className = "cgx-muted";
    div.textContent = text;
    list.replaceChildren(div);
  }

  function renderList(indexItems, filterLower) {
    const sb = ensureSidebar();
    const list = sb.querySelector("#cgx-list");

    const items = (indexItems || []).filter((it) => {
      if (!filterLower) return true;
      if (typeof it.titleLower === "string") return it.titleLower.includes(filterLower);
      return (it.title || "").toLowerCase().includes(filterLower);
    });

    if (!items.length) {
      renderPlaceholder(filterLower ? "No questions match." : "No questions found.");
      return;
    }

    const existingById = new Map();
    for (const el of list.querySelectorAll(".cgx-item[data-cgx-id]")) {
      existingById.set(el.getAttribute("data-cgx-id"), el);
    }
    list.querySelector(".cgx-muted")?.remove();

    // Keyed, in-place reconciliation. Collecting the cards into a fragment and
    // re-appending would detach every child, which empties the list for an
    // instant and resets its scroll position — so walk the existing nodes and
    // only move the ones that are genuinely out of place. Appending a new
    // question at the end costs exactly one DOM insertion.
    let cursor = list.firstElementChild;
    for (const it of items) {
      let card = existingById.get(it.id);
      if (card) {
        existingById.delete(it.id);
        updateItemCard(card, it);
      } else {
        card = createItemCard(it);
      }
      if (card === cursor) {
        cursor = cursor.nextElementSibling;
        continue;
      }
      list.insertBefore(card, cursor);
    }
    for (const stale of existingById.values()) stale.remove();
  }

  function createItemCard(it) {
    const card = document.createElement("button");
    card.type = "button";
    card.className = "cgx-item";
    const meta = document.createElement("div");
    meta.className = "meta";
    const spanIdx = document.createElement("span");
    spanIdx.textContent = `#${it.idx}`;
    const spanHint = document.createElement("span");
    spanHint.textContent = it.anchorHint || "";
    meta.append(spanIdx, spanHint);
    const q = document.createElement("div");
    q.className = "q";
    q.textContent = it.title || "";
    card.append(meta, q);
    card.setAttribute("data-cgx-id", it.id);
    updateItemCard(card, it);
    return card;
  }

  function updateItemCard(card, it) {
    const qEl = card.querySelector(".q");
    const imageName = /\[([^\]\n]+\.(?:png|jpe?g|webp|gif|avif|heic|bmp|tiff?))\]/gi;
    const source = [...(it.el?.querySelectorAll("img") || [])]
      .find(img => (img.naturalWidth >= 40 && img.naturalHeight >= 40) ||
        img.closest(CGXDom.ATTACHMENT_SELECTOR) || /^(blob:|data:image\/)|\/backend-api\/files\//i.test(img.currentSrc || img.src));
    const candidate = source?.currentSrc || source?.src;
    const url = /^(https:\/\/|blob:|data:image\/)/i.test(candidate || "") ? candidate : it.thumbnail;
    if (url) it.thumbnail = url;
    const hasImage = Boolean(url || it.title?.match(imageName));
    const label = (it.title || "").replace(imageName, "").trim() || (hasImage ? "Image attachment" : "");
    if (qEl && qEl.textContent !== label) qEl.textContent = label;
    let preview = card.querySelector(".cgx-thumbnail");
    if (hasImage && !preview) {
      preview = document.createElement("span");
      preview.className = "cgx-thumbnail";
      preview.setAttribute("aria-hidden", "true");
      preview.textContent = "▧";
      card.prepend(preview);
    }
    if (!hasImage) preview?.remove();
    if (preview && url && preview.dataset.src !== url) {
      preview.dataset.src = url;
      preview.querySelector("img")?.remove();
      const img = document.createElement("img");
      img.alt = "";
      img.addEventListener("error", () => img.remove(), { once: true });
      preview.append(img);
      img.src = url;
    }
    const idxEl = card.querySelector(".meta span");
    const idxText = `#${it.idx}`;
    if (idxEl && idxEl.textContent !== idxText) idxEl.textContent = idxText;
  }

  function getNodeSignaturePart(node, idx) {
    if (!node) return `i${idx}`;
    return (
      node.getAttribute?.("data-message-id") ||
      node.getAttribute?.("data-turn-id") ||
      node.getAttribute?.(`data-${EXT_NS}-id`) ||
      node.id ||
      `i${idx}`
    );
  }

  function buildNodeSignature(nodes) {
    const len = nodes?.length || 0;
    if (!len) return "0";
    if (len === 1) return `1:${getNodeSignaturePart(nodes[0], 0)}`;
    if (len === 2) return `2:${getNodeSignaturePart(nodes[0], 0)}|${getNodeSignaturePart(nodes[1], 1)}`;
    const mid = Math.floor((len - 1) / 2);
    return `${len}:${getNodeSignaturePart(nodes[0], 0)}|${getNodeSignaturePart(nodes[mid], mid)}|${getNodeSignaturePart(nodes[len - 1], len - 1)}`;
  }

  async function scanAndRender(options = {}) {
    if (!isChatRoute()) return;
    if (options.force) forceFullScan = true;

    const sb = ensureSidebar();
    const q = getSidebarFilterValue(sb);

    pauseObserver();
    try {
      const scan = dropStaleTurns(CGXDom.scanTurns());

      const userSignature = buildNodeSignature(scan.user);
      const userChanged = forceFullScan || userSignature !== lastUserSignature;


      if (userChanged) {
        const changed = mergeUserNodesIntoIndex(scan.user);
        if (changed) rebuildOrderedIndex();
        renderIfNeeded(changed, q);
      } else {
        renderIfNeeded(false, q);
      }

      lastUserSignature = userSignature;
      forceFullScan = false;
    } finally {
      resumeObserver();
    }
  }

  // ---------- Observe & init ----------
  let debounceTimer = null;
  let idleHandle = null;
  let pendingSince = 0;

  function runScheduledScan() {
    debounceTimer = null;
    pendingSince = 0;
    if (idleHandle && window.cancelIdleCallback) {
      cancelIdleCallback(idleHandle);
      idleHandle = null;
    }
    if (window.requestIdleCallback) {
      idleHandle = requestIdleCallback(
        () => {
          idleHandle = null;
          scanAndRender();
        },
        { timeout: IDLE_TIMEOUT_MS }
      );
    } else {
      scanAndRender();
    }
  }

  function scheduleScan() {
    if (!isChatRoute()) return;
    if (observeTarget && !document.contains(observeTarget)) startObserver();
    const now = Date.now();
    if (!pendingSince) pendingSince = now;
    // Plain debouncing never fires while an answer streams, because each
    // token resets it. Clamp the delay by how long we have already waited so
    // a scan always lands within MAX_SCAN_DELAY_MS of the first mutation.
    const delay = Math.max(0, Math.min(DEBOUNCE_MS, MAX_SCAN_DELAY_MS - (now - pendingSince)));
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(runScheduledScan, delay);
  }

  let mo = null;
  let observeTarget = null;
  let lastPath = "";
  let routeEpoch = 0;

  function clearScheduledScan() {
    pendingSince = 0;
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (idleHandle && window.cancelIdleCallback) {
      cancelIdleCallback(idleHandle);
      idleHandle = null;
    }
  }

  let observerPaused = false;
  function pauseObserver() { observerPaused = true; }
  function resumeObserver() {
    observerPaused = false;
    if (mo) mo.takeRecords();
  }

  function startObserver() {
    const nextTarget = CGXDom.conversationRoot();
    if (mo && observeTarget === nextTarget) return;
    stopObserver();
    observeTarget = nextTarget;
    updateSidebarInset();
    if (typeof ResizeObserver !== "undefined") {
      sidebarLayoutObserver = new ResizeObserver(updateSidebarInset);
      sidebarLayoutObserver.observe(nextTarget);
      const main = nextTarget.closest("main, [role='main']");
      if (main && main !== nextTarget) sidebarLayoutObserver.observe(main);
    }
    mo = new MutationObserver((records) => {
      if (observerPaused) return;
      // The new thread rendering is frequently the first observable sign that
      // the route moved, since we cannot hook the page's navigation calls.
      // Catching it here rather than waiting for the next poll tick is what
      // keeps the incoming conversation from being merged into the outgoing
      // conversation's list.
      if (location.pathname !== lastPath) {
        void handleRouteChange();
        return;
      }
      const { hasChange, hasRemoval } = classifyMutations(records);
      if (!hasChange) return;
      if (hasRemoval) forceFullScan = true;
      scheduleScan();
    });
    mo.observe(observeTarget, { childList: true, characterData: true, subtree: true });
  }

  function stopObserver() {
    sidebarLayoutObserver?.disconnect();
    sidebarLayoutObserver = null;
    if (mo) {
      mo.disconnect();
      mo = null;
    }
    observeTarget = null;
    clearScheduledScan();
  }

  let sidebarLayoutObserver = null;
  function updateSidebarInset() {
    const root = CGXDom.conversationRoot();
    const main = root.closest("main, [role='main']");
    const left = Math.max(0, root.getBoundingClientRect().left,
      main?.getBoundingClientRect().left || 0);
    document.documentElement.style.setProperty("--cgx-chat-left", `${Math.ceil(left)}px`);
  }

  async function activateForChat(epoch) {
    setCurrentIndex([]);
    lastRenderedFilter = "";
    clearSearchRenderTimer();
    resetScanState();
    ensureSidebar();
    // Replace the outgoing conversation's questions straight away — leaving
    // them up while the new thread renders is what made switching feel slow.
    renderPlaceholder("Loading questions…");
    applySidebarDefaultVisibility();
    startObserver();

    // Start the fetch before anything else — it is what fills the sidebar for
    // long threads, and it runs while the DOM scan produces a partial list.
    const apiLoad = loadFromApi(epoch).catch(() => {});

    if (epoch !== routeEpoch || !isChatRoute()) return;
    await scanAndRender();
    await apiLoad;
  }

  function deactivateForNonChat() {
    stopObserver();
    removeInjectedUI();
    setCurrentIndex([]);
    lastRenderedFilter = "";
    clearSearchRenderTimer();
    resetScanState();
  }

  async function handleRouteChange() {
    const path = location.pathname || "";
    if (path === lastPath) {
      if (isChatRoute(path) && observeTarget !== CGXDom.conversationRoot()) {
        startObserver();
        void scanAndRender({ force: true });
      }
      return;
    }
    const epoch = ++routeEpoch;
    const wasChat = isChatRoute(lastPath);
    lastPath = path;
    if (isChatRoute(path)) {
      if (wasChat) beginConversationSwitch(path);
      stopObserver();
      await activateForChat(epoch);
    } else {
      deactivateForNonChat();
    }
  }

  function pathnameFromHref(href) {
    if (!href) return null;
    try {
      const url = new URL(href, location.href);
      if (url.origin !== location.origin) return null;
      return url.pathname;
    } catch {
      return null;
    }
  }

  function getNavIntentPath(event) {
    if (!event || event.defaultPrevented) return null;
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return null;
    const anchor = event.target?.closest?.("a[href]");
    if (!anchor) return null;
    if (anchor.target && anchor.target !== "_self") return null;
    return pathnameFromHref(anchor.getAttribute("href"));
  }

  let navIntentTimer = null;

  // Clicking a conversation link is the earliest notice we get that the thread
  // is about to change — it arrives before the URL does, and unlike pushState
  // the click event crosses into our world. Clearing here is what stops the
  // outgoing conversation's questions from sitting under the new ones.
  function applyFastNavIntent(path) {
    if (!path || path === location.pathname) return;
    if (!isChatRoute(path)) {
      // Only remove the panel after the URL actually changes.
      return;
    }

    ensureSidebar();
    applySidebarDefaultVisibility();
    if (!isChatRoute()) return;

    beginConversationSwitch(path);
    renderPlaceholder("Loading questions…");

    // The click might not lead anywhere — a cancelled navigation, or a link
    // handled some other way. Restore what we were showing if the URL never
    // catches up.
    if (navIntentTimer) clearTimeout(navIntentTimer);
    navIntentTimer = setTimeout(() => {
      navIntentTimer = null;
      if (location.pathname === path || location.pathname !== lastPath) return;
      staleMessageKeys = null;
      staleForPath = "";
      renderList(currentIndex, getSidebarFilterValue());
    }, NAV_INTENT_TIMEOUT_MS);
  }

  function installRouteListeners() {
    if (window.__cgxRouteHooked) return;
    window.__cgxRouteHooked = true;
    const notify = () => {
      try { window.dispatchEvent(new Event("cgx:locationchange")); } catch {}
    };
    const wrap = (original) =>
      function (...args) {
        const ret = original.apply(this, args);
        notify();
        return ret;
      };
    try {
      if (history?.pushState && !history.pushState.__cgxWrapped) {
        history.pushState = wrap(history.pushState);
        history.pushState.__cgxWrapped = true;
      }
      if (history?.replaceState && !history.replaceState.__cgxWrapped) {
        history.replaceState = wrap(history.replaceState);
        history.replaceState.__cgxWrapped = true;
      }
    } catch {}
    window.addEventListener("popstate", notify, { passive: true });
    window.addEventListener("hashchange", notify, { passive: true });
    if (window.navigation?.addEventListener) {
      window.navigation.addEventListener("navigate", notify);
    }
    document.addEventListener(
      "click",
      (e) => {
        const intentPath = getNavIntentPath(e);
        if (!intentPath) return;
        applyFastNavIntent(intentPath);
      },
      { capture: true, passive: true }
    );
    window.addEventListener("cgx:locationchange", () => handleRouteChange());
  }

  async function init() {
    window.addEventListener("resize", updateSidebarInset);
    prefsCache = await loadPrefs();
    installRouteListeners();
    await handleRouteChange();
    applyThemeFromDom();
    const themeObserver = new MutationObserver(() => applyThemeFromDom());
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "data-theme", "data-color-mode", "data-color-scheme"]
    });
    if (document.body) {
      themeObserver.observe(document.body, {
        attributes: true,
        attributeFilter: ["class", "data-theme", "data-color-mode", "data-color-scheme"]
      });
    }
    let routePollTimer = null;
    function startRoutePoll() {
      if (routePollTimer) return;
      routePollTimer = setInterval(() => handleRouteChange(), ROUTE_POLL_MS);
    }
    function stopRoutePoll() {
      if (!routePollTimer) return;
      clearInterval(routePollTimer);
      routePollTimer = null;
    }
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") {
        stopRoutePoll();
      } else {
        handleRouteChange();
        startRoutePoll();
      }
    });
    if (document.visibilityState !== "hidden") startRoutePoll();

    window.addEventListener("keydown", (e) => {
      if (e.defaultPrevented || e.isComposing || e.repeat) return;
      const sb = document.getElementById(SIDEBAR_ID);
      if (!sb || !isChatRoute()) return;
      if (e.key === "Escape" && !isSidebarHidden(sb) && sb.contains(e.target)) {
        if (e.target.closest("select")) return;
        e.preventDefault();
        hideSidebar();
        return;
      }
      const editing = e.target?.closest?.("input, textarea, select, [contenteditable]:not([contenteditable='false'])");
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && !editing && e.key.toLowerCase() === "n") {
        e.preventDefault();
        if (isSidebarHidden(sb)) showSidebar();
        else hideSidebar();
      }
    });
  }

  setTimeout(init, INIT_DELAY_MS);
})();
