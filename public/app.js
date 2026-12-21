(() => {
  "use strict";

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

  const CATEGORIES = ["文学小说", "诗歌散文", "历史人文", "社会科学", "科学技术", "艺术设计", "生活实用", "其他"];

  const STORAGE = {
    settings: "zbookshelf-reader-settings-v3",
    layout: "zbookshelf-layout-v1",
    bookmarks: "zbookshelf-bookmarks-v1",
    lastRead: "zbookshelf-last-read-v2",
    dismissed: "zbookshelf-dismissed-v1"
  };
  const COVER_STYLES = ["upload", "night", "renjian", "ditan", "prince", "design", "goodbye"];
  const MAX_FILE_SIZE = 500 * 1024 * 1024; // 与后端上限一致，超过 50MB 自动分片

  const state = {
    user: null,
    inviteRequired: false,
    library: [],            // 图书馆（云端已上架）
    submissions: [],        // 自己提交的待审核 / 未通过记录
    shelf: [],              // 我的书架（本机 IndexedDB）
    progress: {},           // 云端同步下来的阅读进度 bookId → {progress, location,...}
    lastRead: readJSON(STORAGE.lastRead, {}),
    dismissed: readJSON(STORAGE.dismissed, []),
    downloading: new Set(),
    downloadProgress: {},
    view: "library",
    filters: { library: "全部", shelf: "全部" },
    query: "",
    sort: { library: "added", shelf: "recent" },
    layout: localStorage.getItem(STORAGE.layout) || "grid",
    uploadMode: "publish",
    selectedFile: null,
    batchFiles: [],
    contextBookId: null,
    categoryKey: null,
    bookmarks: readJSON(STORAGE.bookmarks, []),
    settings: { ...{ fontSize: 14, theme: "paper", lineHeight: "1.95", pageMode: "double" }, ...readJSON(STORAGE.settings, {}) },
    editingBook: null,
    accountTab: "profile"
  };

  const readerState = {
    book: null, type: "static", session: 0, saveTimer: null,
    // 静态文本分页
    chapters: [], ready: false, pages: 1, page: 1, totalCols: 1,
    pageWidth: 0, colGap: 0, cols: 1, chapterStarts: [],
    // EPUB
    epubBook: null, rendition: null, epubNav: null, cfi: null, locationsReady: false,
    // PDF
    pdfDoc: null, pdfPage: 1, renderTask: null
  };

  const EXT_FORMATS = {
    epub: "EPUB", pdf: "PDF", txt: "TXT", md: "MD", markdown: "MD",
    html: "HTML", htm: "HTML", rtf: "RTF", fb2: "FB2", docx: "DOCX"
  };
  const TEXT_FORMATS = ["TXT", "MD", "HTML", "RTF", "FB2", "DOCX"];

  /* ---------- 基础工具 ---------- */

  function readJSON(key, fallback) {
    try { return JSON.parse(localStorage.getItem(key)) || fallback; }
    catch { return fallback; }
  }

  function writeJSON(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); }
    catch { /* 隐私模式下仅保留当前会话状态 */ }
  }

  function escapeHTML(value = "") {
    return String(value).replace(/[&<>'"]/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" }[char]));
  }

  function formatBytes(bytes = 0) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  }

  function hashString(text) {
    return [...text].reduce((hash, char) => ((hash << 5) - hash + char.charCodeAt(0)) | 0, 0);
  }

  function formatDate(ts) {
    if (!ts) return "—";
    const d = new Date(ts);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  function lastReadKey(bookId) { return `${state.user?.id || "guest"}::${bookId}`; }

  function toast(message, type = "success") {
    const element = document.createElement("div");
    element.className = `toast ${type === "error" ? "error" : ""}`;
    element.innerHTML = `<svg><use href="#${type === "error" ? "i-close" : "i-check"}"/></svg><span>${escapeHTML(message)}</span>`;
    $("#toast-region").append(element);
    setTimeout(() => {
      element.classList.add("leaving");
      setTimeout(() => element.remove(), 350);
    }, 3200);
  }

  /* ---------- 本机书架：IndexedDB（图书文件按分块 ArrayBuffer 存储，避免 Blob 写入失败） ---------- */

let dbPromise = null;
const FILE_CHUNK_BYTES = 4 * 1024 * 1024;

function openDatabase() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (!window.indexedDB) return reject(new Error("当前浏览器不支持 IndexedDB，无法保存本机书架"));
    const request = indexedDB.open("zbookshelf-shelf", 2);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains("books")) db.createObjectStore("books", { keyPath: "key" });
      if (!db.objectStoreNames.contains("files")) db.createObjectStore("files", { keyPath: "key" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("无法打开本机书架"));
  });
  return dbPromise;
}

function idbRequest(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("本机书架读写失败"));
  });
}

async function dbGetAll() {
  const db = await openDatabase();
  return idbRequest(db.transaction("books", "readonly").objectStore("books").getAll());
}

function storageError(error) {
  const name = error?.name || "";
  if (name === "QuotaExceededError" || /quota/i.test(error?.message || "")) {
    return new Error("浏览器存储空间不足，无法把这本书存进本机书架。可以删掉一些书，或把书留在图书馆里在线阅读。");
  }
  if (/Blob|File data/i.test(error?.message || "")) {
    return new Error("浏览器无法保存这个文件，请刷新页面后重试。");
  }
  return error || new Error("写入本机书架失败");
}

// 把 Blob / ArrayBuffer 切成固定大小的块，既避免大 Blob 在 Safari 中写入失败，也方便按块重写
async function sourceToChunks(source) {
  if (!source) return [];
  const chunks = [];
  const size = source.size ?? source.byteLength ?? 0;
  if (source instanceof ArrayBuffer) {
    for (let offset = 0; offset < size; offset += FILE_CHUNK_BYTES) {
      chunks.push(source.slice(offset, Math.min(size, offset + FILE_CHUNK_BYTES)));
    }
    return chunks;
  }
  for (let offset = 0; offset < size; offset += FILE_CHUNK_BYTES) {
    chunks.push(await source.slice(offset, Math.min(size, offset + FILE_CHUNK_BYTES)).arrayBuffer());
  }
  return chunks;
}

async function dbPutBook(record, fileSource) {
  const meta = { ...record };
  delete meta.file;
  delete meta.chunks;
  const chunks = fileSource !== undefined ? await sourceToChunks(fileSource) : null;
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction(["books", "files"], "readwrite");
      tx.objectStore("books").put(meta);
      if (chunks) tx.objectStore("files").put({ key: record.key, chunks });
    } catch (error) {
      reject(storageError(error));
      return;
    }
    tx.oncomplete = () => resolve(meta);
    tx.onerror = () => reject(storageError(tx.error));
    tx.onabort = () => reject(storageError(tx.error));
  });
}

async function dbPutBookChunks(record, chunks) {
  const meta = { ...record };
  delete meta.file;
  delete meta.chunks;
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction(["books", "files"], "readwrite");
      tx.objectStore("books").put(meta);
      tx.objectStore("files").put({ key: record.key, chunks });
    } catch (error) {
      reject(storageError(error));
      return;
    }
    tx.oncomplete = () => resolve(meta);
    tx.onerror = () => reject(storageError(tx.error));
    tx.onabort = () => reject(storageError(tx.error));
  });
}

async function dbPutMeta(record) {
  const meta = { ...record };
  const legacyFile = meta.file instanceof Blob ? meta.file : null;
  delete meta.file;
  delete meta.chunks;
  // 旧版本记录把文件直接存在 books 里：改名 / 改分类前先迁移到 files 分块存储，避免丢失文件
  const chunks = legacyFile ? await sourceToChunks(legacyFile) : null;
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction(chunks ? ["books", "files"] : "books", "readwrite");
      tx.objectStore("books").put(meta);
      if (chunks) tx.objectStore("files").put({ key: record.key, chunks });
    } catch (error) {
      reject(storageError(error));
      return;
    }
    tx.oncomplete = () => resolve(meta);
    tx.onerror = () => reject(storageError(tx.error));
    tx.onabort = () => reject(storageError(tx.error));
  });
}

async function dbDelete(key) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(["books", "files"], "readwrite");
    tx.objectStore("books").delete(key);
    tx.objectStore("files").delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

async function dbGetFileBuffer(key) {
  const db = await openDatabase();
  const entry = await idbRequest(db.transaction("files", "readonly").objectStore("files").get(key));
  if (entry?.chunks?.length) {
    const total = entry.chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of entry.chunks) {
      merged.set(new Uint8Array(chunk), offset);
      offset += chunk.byteLength;
    }
    return merged.buffer;
  }
  // 兼容旧版本直接存 Blob 的记录
  const legacy = await idbRequest(db.transaction("books", "readonly").objectStore("books").get(key));
  if (legacy?.file instanceof Blob) return legacy.file.arrayBuffer();
  return null;
}

async function loadBookBuffer(book) {
  const buffer = await dbGetFileBuffer(book.key);
  if (buffer) return buffer;
  if (book.file instanceof Blob) return book.file.arrayBuffer();
  throw new Error("这本书的文件在本机丢失了，请把它移出书架后重新下载。");
}

/* ---------- 云端 API ---------- */

  async function api(path, options = {}) {
    const res = await fetch(path, {
      credentials: "same-origin",
      headers: options.body ? { "Content-Type": "application/json" } : {},
      ...options
    });
    let data = null;
    try { data = await res.json(); } catch { /* 非 JSON 响应 */ }
    if (res.status === 401) { showAuth(); throw new Error((data && data.error) || "登录已失效"); }
    if (!res.ok) throw new Error((data && data.error) || `请求失败 (${res.status})`);
    return data;
  }

  async function loadLibrary() {
    const data = await api("/api/library");
    state.library = (data.items || []).map(book => ({
      id: book.id, title: book.title, author: book.author || "未知作者", category: book.category,
      authorNationality: book.author_nationality || "", translator: book.translator || "", series: book.series || "",
      format: book.format, sizeBytes: book.size_bytes, size: formatBytes(book.size_bytes),
      parts: book.parts, cover: book.cover, quote: book.quote,
      source: book.source, uploadedBy: book.uploaded_by, addedAt: book.created_at
    }));
    state.submissions = (data.mine || []).map(item => ({
      id: item.id, title: item.title, status: item.status, createdAt: item.created_at
    }));
  }

  async function loadServerProgress() {
    try {
      const data = await api("/api/progress");
      const map = {};
      for (const item of data.items || []) map[item.book_id] = item;
      const raw = map._bookmarks;
      if (raw && raw.location) {
        try {
          const list = JSON.parse(raw.location);
          if (Array.isArray(list)) state.bookmarks = [...new Set([...state.bookmarks, ...list])];
        } catch { /* 忽略损坏的书签数据 */ }
      }
      delete map._bookmarks;
      state.progress = map;
    } catch { /* 进度拉取失败时保留本地状态 */ }
  }

  function applyProgress() {
    for (const book of state.shelf) {
      const remote = state.progress[book.bookId];
      if (remote) {
        book.progress = Math.round(remote.progress || 0);
        try { book.location = remote.location ? JSON.parse(remote.location) : null; } catch { book.location = null; }
      }
    }
  }

  async function loadShelf() {
    const records = (await dbGetAll()).filter(record => record.userId === state.user.id);
    records.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
    state.shelf = records;
    applyProgress();
  }

  function findShelfBook(bookId) { return state.shelf.find(book => book.bookId === bookId); }
  function inShelf(bookId) { return state.shelf.some(book => book.bookId === bookId); }

  let syncTimer = null;
  function queueSync() {
    if (!state.user) return;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(pushProgress, 800);
  }

  async function pushProgress() {
    if (!state.user) return;
    const book = readerState.book;
    const items = [];
    if (book) {
      items.push({
        bookId: book.bookId,
        progress: state.progress[book.bookId]?.progress || 0,
        location: state.progress[book.bookId]?.location || "{}",
        favorite: false
      });
    }
    items.push({ bookId: "_bookmarks", progress: 0, location: JSON.stringify(state.bookmarks), favorite: false });
    try { await api("/api/progress/sync", { method: "POST", body: JSON.stringify({ items: items.slice(0, 200) }) }); }
    catch { /* 离线时静默，稍后再次同步 */ }
  }

  /* ---------- 渲染 ---------- */

  function authorLabel(book) {
    const author = book.author || "未知作者";
    const nationality = String(book.authorNationality || "").trim();
    return nationality ? `[${nationality}] ${author}` : author;
  }

  function creditLine(book) {
    const items = [];
    if (String(book.series || "").trim()) items.push(`系列 · ${book.series}`);
    if (String(book.translator || "").trim()) items.push(`译者 · ${book.translator}`);
    return items.length ? `<p class="book-credit">${escapeHTML(items.join("　／　"))}</p>` : "";
  }

  function coverMarkup(book) {
    const style = COVER_STYLES.includes(book.cover) ? book.cover : "upload";
    return `<div class="book-cover cover-${style}" aria-hidden="true">
      <span class="cover-kicker">ZBOOKSHELF · ${escapeHTML(book.format || "BOOK")}</span>
      <strong class="cover-title">${escapeHTML(book.title)}</strong>
      <i class="cover-art"></i>
      <span class="cover-author">${escapeHTML(authorLabel(book))}</span>
    </div>`;
  }

  function progressOf(bookId) {
    const value = Math.round(state.progress[bookId]?.progress || 0);
    return Math.max(0, Math.min(100, value));
  }

  function renderFilterPills(container, view) {
    const source = view === "library" ? state.library : state.shelf;
    const present = new Set(source.map(book => book.category));
    if (state.filters[view] !== "全部" && !present.has(state.filters[view])) state.filters[view] = "全部";
    const pills = ["全部", ...CATEGORIES.filter(category => present.has(category))];
    container.innerHTML = pills.map(category => {
      const count = category === "全部" ? source.length : source.filter(book => book.category === category).length;
      return `<button class="${state.filters[view] === category ? "active" : ""}" data-filter="${escapeHTML(category)}">${escapeHTML(category)}<em>${count}</em></button>`;
    }).join("");
  }

  function libraryCardMarkup(book, index) {
    const progress = progressOf(book.id);
    const added = inShelf(book.id);
    const downloading = state.downloading.has(book.id);
    const badge = progress > 0 ? `<span class="book-progress-badge">已读 ${progress}%</span>` : "";
    const actionLabel = downloading
      ? (state.downloadProgress[book.id] != null ? `下载中 ${state.downloadProgress[book.id]}%` : "下载中…")
      : added ? "已在书架" : "加入书架";
    return `<article class="book-card" data-book-id="${escapeHTML(book.id)}" style="animation-delay:${Math.min(index * 45, 240)}ms">
      <button class="book-cover-button" data-action="open" aria-label="${added ? "阅读" : "下载"}《${escapeHTML(book.title)}》">
        ${coverMarkup(book)}${badge}
      </button>
      <div class="book-info">
        <h3 title="${escapeHTML(book.title)}">${escapeHTML(book.title)}</h3>
        <p>${escapeHTML(authorLabel(book))}</p>
        ${creditLine(book)}
        <div class="book-info-meta"><span>${escapeHTML(book.category)}</span><i></i><span>${escapeHTML(book.size)}</span><span class="book-card-format">${escapeHTML(book.format)}</span></div>
        <button class="book-shelf-action ${added ? "added" : ""}" data-action="add" ${downloading ? "disabled" : ""}>
          <svg><use href="#i-${added ? "check" : "download"}"/></svg><span>${actionLabel}</span>
        </button>
      </div>
    </article>`;
  }

  function shelfCardMarkup(book, index) {
    const progress = progressOf(book.bookId);
    const badge = progress > 0 ? `<span class="book-progress-badge">已读 ${progress}%</span>` : "";
    return `<article class="book-card" data-book-id="${escapeHTML(book.bookId)}" style="animation-delay:${Math.min(index * 45, 240)}ms">
      <button class="book-cover-button" data-action="read" aria-label="阅读《${escapeHTML(book.title)}》">
        ${coverMarkup(book)}${badge}
      </button>
      <div class="book-info">
        <h3 title="${escapeHTML(book.title)}">${escapeHTML(book.title)}</h3>
        <p>${escapeHTML(authorLabel(book))}</p>
        ${creditLine(book)}
        <div class="book-info-meta"><span>${escapeHTML(book.category)}</span><i></i><span>${book.source === "local" ? "本地上传" : "来自图书馆"}</span><span class="book-card-format">${escapeHTML(book.format)}</span></div>
        <button class="book-menu-trigger" data-action="menu" aria-label="《${escapeHTML(book.title)}》更多操作"><svg><use href="#i-more"/></svg></button>
      </div>
    </article>`;
  }

  function filterAndSort(source, view) {
    const category = state.filters[view];
    let books = source.slice();
    if (category !== "全部") books = books.filter(book => book.category === category);
    if (state.query) {
      const query = state.query.toLowerCase();
      books = books.filter(book => `${book.title} ${book.author || ""} ${book.category}`.toLowerCase().includes(query));
    }
    const sort = state.sort[view];
    return books.sort((a, b) => {
      if (sort === "title") return String(a.title).localeCompare(String(b.title), "zh-CN");
      if (sort === "author") return String(a.author || "").localeCompare(String(b.author || ""), "zh-CN");
      if (sort === "recent") return (state.lastRead[lastReadKey(b.bookId)] || b.addedAt || 0) - (state.lastRead[lastReadKey(a.bookId)] || a.addedAt || 0);
      return (b.addedAt || 0) - (a.addedAt || 0);
    });
  }

  function renderSubmissions() {
    const strip = $("#my-submissions");
    const items = state.submissions.filter(item => !state.dismissed.includes(item.id));
    if (!items.length) { strip.hidden = true; strip.innerHTML = ""; return; }
    strip.hidden = false;
    strip.innerHTML = items.map(item => {
      const pending = item.status === "pending";
      return `<div class="submission-item ${pending ? "pending" : "rejected"}">
        <span class="submission-status">${pending ? "待审核" : "未通过"}</span>
        <strong>《${escapeHTML(item.title)}》</strong>
        <span class="submission-text">${pending ? "已提交给管理员，通过后会出现在图书馆" : "管理员没有通过这次申请"}</span>
        ${pending ? "" : `<button class="submission-dismiss" data-dismiss="${escapeHTML(item.id)}" aria-label="知道了">知道了</button>`}
      </div>`;
    }).join("");
  }

  function renderLibrary() {
    renderFilterPills($("#library-filters"), "library");
    const books = filterAndSort(state.library, "library");
    const grid = $("#library-grid");
    grid.className = `books-grid ${state.layout === "list" ? "list-layout" : ""}`;
    grid.innerHTML = books.map(libraryCardMarkup).join("");
    grid.hidden = books.length === 0;
    $("#library-empty").hidden = books.length !== 0;
    $("#library-count").textContent = String(state.library.length).padStart(2, "0");
    const isAdmin = state.user?.role === "admin";
    $("#library-empty-text").textContent = state.query || state.filters.library !== "全部"
      ? "没有找到匹配的书，换个关键词或分类试试。"
      : (isAdmin ? "图书馆还没有书，点右上角「上传图书」上架第一本。" : "管理员还没有上架图书。可以点右上角「申请上架」推荐一本，或去书架上传自己的书。");
    renderSubmissions();
  }

  function renderShelf() {
    renderFilterPills($("#shelf-filters"), "shelf");
    const books = filterAndSort(state.shelf, "shelf");
    const grid = $("#shelf-grid");
    grid.className = `books-grid ${state.layout === "list" ? "list-layout" : ""}`;
    grid.innerHTML = books.map(shelfCardMarkup).join("");
    grid.hidden = books.length === 0;
    $("#shelf-empty").hidden = books.length !== 0;
    $("#shelf-count").textContent = String(state.shelf.length).padStart(2, "0");
  }

  function updateNav() {
    $("#nav-library").textContent = state.library.length;
    $("#nav-shelf").textContent = state.shelf.length;
    const totalBytes = state.shelf.reduce((sum, book) => sum + (book.sizeBytes || 0), 0);
    $("#storage-label").textContent = `本机书架 · ${state.shelf.length} 本 · ${formatBytes(totalBytes)}`;
    $("#storage-bar").style.width = `${Math.max(6, Math.min(100, totalBytes / (1024 * 1024 * 1024) * 100))}%`;
  }

  function updateTopbar() {
    const isAdmin = state.user?.role === "admin";
    const button = $("#primary-upload");
    const config = {
      library: {
        kicker: "PUBLIC LIBRARY", label: "图书馆",
        show: true,
        text: isAdmin ? "上传图书" : "申请上架"
      },
      shelf: {
        kicker: "MY BOOKSHELF", label: "书架",
        show: true,
        text: "上传到书架"
      },
      admin: { kicker: "ADMIN", label: "管理员页面", show: false, text: "" }
    }[state.view] || {};
    $("#breadcrumb-kicker").textContent = config.kicker;
    $("#breadcrumb-label").textContent = config.label;
    button.hidden = !config.show;
    if (config.show) button.innerHTML = `<svg><use href="#i-upload"/></svg><span>${config.text}</span>`;
  }

  function renderAll() {
    $$("[data-view]").forEach(button => button.classList.toggle("active", button.dataset.view === state.view));
    $("#library-section").hidden = state.view !== "library";
    $("#shelf-section").hidden = state.view !== "shelf";
    $("#admin-section").hidden = state.view !== "admin";
    updateTopbar();
    updateNav();
    if (state.view === "library") renderLibrary();
    if (state.view === "shelf") renderShelf();
    $$("[data-layout]").forEach(button => {
      const active = button.dataset.layout === state.layout;
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", String(active));
    });
  }

  function setView(view) {
    state.view = view;
    state.query = "";
    $("#book-search").value = "";
    closeContextMenu();
    closeSidebar();
    renderAll();
    window.scrollTo({ top: 0 });
    if (view === "admin") loadAdminStats();
  }

  function openSidebar() {
    $("#sidebar").classList.add("open");
    $("#sidebar-scrim").classList.add("visible");
  }

  function closeSidebar() {
    $("#sidebar").classList.remove("open");
    $("#sidebar-scrim").classList.remove("visible");
  }

  /* ---------- 图书馆 → 加入书架（下载到本机） ---------- */

  async function downloadToShelf(bookId) {
    const book = state.library.find(item => item.id === bookId);
    if (!book || inShelf(bookId) || state.downloading.has(bookId)) return;
    state.downloading.add(bookId);
    state.downloadProgress[bookId] = 0;
    renderLibrary();
    try {
      const res = await fetch(`/api/books/file?id=${encodeURIComponent(bookId)}`, { credentials: "same-origin" });
      if (!res.ok) {
        let message = `下载失败 (${res.status})`;
        try { const data = await res.json(); if (data?.error) message = data.error; } catch { /* 忽略 */ }
        throw new Error(message);
      }
      const total = Number(res.headers.get("Content-Length")) || book.sizeBytes || 0;
      // 边下载边按 4MB 分块，省去 Blob 二次拷贝，大文件更快也更省内存
      const chunks = [];
      if (res.body && res.body.getReader) {
        const reader = res.body.getReader();
        let pieces = [];
        let pieceBytes = 0;
        let received = 0;
        let lastPaint = 0;
        const flushPiece = () => {
          if (!pieceBytes) return;
          const merged = new Uint8Array(pieceBytes);
          let offset = 0;
          for (const piece of pieces) { merged.set(piece, offset); offset += piece.byteLength; }
          chunks.push(merged.buffer);
          pieces = [];
          pieceBytes = 0;
        };
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || !value.byteLength) continue;
          pieces.push(value);
          pieceBytes += value.byteLength;
          received += value.byteLength;
          if (pieceBytes >= FILE_CHUNK_BYTES) flushPiece();
          const now = typeof performance !== "undefined" ? performance.now() : Date.now();
          if (now - lastPaint > 120) {
            lastPaint = now;
            const percent = total ? Math.min(99, Math.round(received / total * 100)) : 0;
            state.downloadProgress[bookId] = percent;
            updateDownloadCard(bookId);
          }
        }
        flushPiece();
        if (!chunks.length) throw new Error("下载到的文件是空的，请稍后重试");
      } else {
        const buffer = await res.arrayBuffer();
        for (let offset = 0; offset < buffer.byteLength; offset += FILE_CHUNK_BYTES) {
          chunks.push(buffer.slice(offset, Math.min(buffer.byteLength, offset + FILE_CHUNK_BYTES)));
        }
        if (!chunks.length) throw new Error("下载到的文件是空的，请稍后重试");
      }
      const record = {
        key: `${state.user.id}::${bookId}`,
        userId: state.user.id,
        bookId,
        title: book.title,
        author: book.author,
        authorNationality: book.authorNationality || "",
        translator: book.translator || "",
        series: book.series || "",
        category: book.category,
        format: book.format,
        cover: book.cover,
        quote: book.quote,
        sizeBytes: book.sizeBytes,
        source: "library",
        addedAt: Date.now()
      };
      const saved = await dbPutBookChunks(record, chunks);
      if (!inShelf(bookId)) state.shelf.unshift(saved);
      applyProgress();
      refreshManageLists();
      toast(`《${book.title}》已加入书架`);
    } catch (error) {
      toast(error.message || "下载失败，请稍后重试", "error");
    } finally {
      state.downloading.delete(bookId);
      delete state.downloadProgress[bookId];
      if (state.view === "library") renderLibrary();
      updateNav();
      refreshManageLists();
    }
  }

  function updateDownloadCard(bookId) {
    const button = $(`#library-grid [data-book-id="${CSS.escape(bookId)}"] [data-action="add"]`);
    if (!button) return;
    const percent = state.downloadProgress[bookId];
    button.disabled = true;
    const label = button.querySelector("span");
    if (label) label.textContent = percent == null ? "下载中…" : `下载中 ${percent}%`;
  }

  async function removeFromShelf(bookId) {
    const book = findShelfBook(bookId);
    if (!book) return;
    if (!window.confirm(`确定把《${book.title}》移出书架吗？\n本机下载的文件会被删除，之后可在图书馆重新加入。`)) return;
    try {
      await dbDelete(book.key);
      state.shelf = state.shelf.filter(item => item.key !== book.key);
      renderAll();
      refreshManageLists();
      toast(`《${book.title}》已移出书架`);
    } catch {
      toast("暂时无法移除这本书", "error");
    }
  }

  /* ---------- 书架分类 / 右键菜单 ---------- */

  function openContextMenu(bookId, trigger) {
    const book = findShelfBook(bookId);
    if (!book) return;
    state.contextBookId = bookId;
    const menu = $("#book-context-menu");
    menu.hidden = false;
    const rect = trigger.getBoundingClientRect();
    const width = 165;
    const left = Math.min(window.innerWidth - width - 12, Math.max(12, rect.right - width));
    const top = Math.min(window.innerHeight - menu.offsetHeight - 12, rect.bottom + 4);
    menu.style.left = `${left}px`;
    menu.style.top = `${Math.max(12, top)}px`;
  }

  function closeContextMenu() { $("#book-context-menu").hidden = true; }

  function openCategoryModal(bookId) {
    const book = findShelfBook(bookId);
    if (!book) return;
    state.categoryKey = book.key;
    $("#category-book-name").textContent = `《${book.title}》`;
    $("#category-select").innerHTML = CATEGORIES.map(category => `<option value="${escapeHTML(category)}" ${category === book.category ? "selected" : ""}>${escapeHTML(category)}</option>`).join("");
    if (!CATEGORIES.includes(book.category)) {
      $("#category-select").insertAdjacentHTML("afterbegin", `<option value="${escapeHTML(book.category)}" selected>${escapeHTML(book.category)}</option>`);
    }
    $("#category-modal").showModal();
  }

  async function saveCategory(event) {
    event.preventDefault();
    const book = state.shelf.find(item => item.key === state.categoryKey);
    const category = $("#category-select").value;
    $("#category-modal").close();
    if (!book) return;
    book.category = category;
    try {
      await dbPutMeta(book);
      renderAll();
      refreshManageLists();
      toast(`已把《${book.title}》归到「${category}」`);
    } catch (error) {
      toast(error.message || "分类保存失败，可能是浏览器存储空间不足", "error");
    }
  }

  /* ---------- 登录 / 注册 ---------- */

  let authMode = "login";

  function showAuth() {
    state.user = null;
    $("#auth-screen").hidden = false;
    $("#app-shell").hidden = true;
    $("#reader").hidden = true;
    document.body.classList.remove("reader-open");
  }

  function setAuthMode(mode) {
    authMode = mode;
    $$("[data-auth-mode]").forEach(button => {
      const active = button.dataset.authMode === mode;
      button.classList.toggle("active", active);
      button.setAttribute("aria-selected", String(active));
    });
    const register = mode === "register";
    $$(".auth-only-register").forEach(element => element.hidden = !register);
    $("#auth-invite-row").hidden = !register || !state.inviteRequired;
    $("#auth-title").textContent = register ? "创建账号" : "欢迎回来";
    $("#auth-subtitle").textContent = register
      ? (state.inviteRequired ? "注册需要邀请码" : "第一位注册用户将成为管理员")
      : "登录后继续上次的阅读";
    $("#auth-submit span").textContent = register ? "注册" : "进入书房";
    $("#auth-password").setAttribute("autocomplete", register ? "new-password" : "current-password");
    $("#auth-note").textContent = register ? "注册成功后即可登录" : "";
    $("#auth-error").hidden = true;
    $("#auth-username").focus();
  }

  function authError(message) {
    $("#auth-error").textContent = message;
    $("#auth-error").hidden = false;
  }

  async function submitAuth(event) {
    event.preventDefault();
    const username = $("#auth-username").value.trim();
    const password = $("#auth-password").value;
    const button = $("#auth-submit");
    button.disabled = true;
    try {
      if (authMode === "register") {
        const confirm = $("#auth-confirm").value;
        const invite = $("#auth-invite").value.trim();
        const data = await api("/api/auth/register", {
          method: "POST",
          body: JSON.stringify({ username, password, confirm, invite })
        });
        toast(data.notice || "注册成功，请登录");
        $("#auth-password").value = "";
        setAuthMode("login");
      } else {
        const data = await api("/api/auth/login", {
          method: "POST",
          body: JSON.stringify({ username, password })
        });
        await enterApp(data.user);
        toast(`欢迎回来，${data.user.username}`);
      }
    } catch (e) {
      authError(e.message);
    } finally {
      button.disabled = false;
    }
  }

  async function enterApp(user) {
    state.user = user;
    $("#auth-screen").hidden = true;
    $("#app-shell").hidden = false;
    updateProfileUI();
    state.view = "library";
    state.filters = { library: "全部", shelf: "全部" };
    state.query = "";
    try {
      await loadServerProgress();
      await loadShelf();
      await loadLibrary();
    } catch (error) {
      toast(error.message || "书房数据加载失败", "error");
    }
    renderAll();
    window.scrollTo({ top: 0 });
  }

  async function logout() {
    try { await api("/api/auth/logout", { method: "POST" }); } catch { /* 忽略 */ }
    location.reload();
  }

  /* ---------- 管理员页面 ---------- */

  function categoryOptions(selected) {
    const list = CATEGORIES.includes(selected) ? CATEGORIES : [selected || "其他", ...CATEGORIES];
    return list.map(category => `<option value="${escapeHTML(category)}" ${category === selected ? "selected" : ""}>${escapeHTML(category)}</option>`).join("");
  }

  async function loadAdminStats() {
    if (!state.user || state.user.role !== "admin") return;
    try {
      const data = await api("/api/admin/stats");
      const pending = data.pending || [];
      const navPending = $("#nav-pending");
      navPending.hidden = pending.length === 0;
      navPending.textContent = pending.length;
      $("#admin-pending-count").textContent = pending.length ? `共 ${pending.length} 条待处理` : "暂无待审核申请";
      $("#admin-pending-table").innerHTML = pending.length
        ? `<thead><tr><th>书名</th><th>作者</th><th>提交人</th><th>格式 / 大小</th><th>提交时间</th><th>审核分类</th><th>操作</th></tr></thead><tbody>` +
          pending.map(book => `<tr data-pending-row="${escapeHTML(book.id)}">
            <td>${escapeHTML(book.title)}</td>
            <td>${escapeHTML(book.author || "未知作者")}</td>
            <td>${escapeHTML(book.uploaded_by)}</td>
            <td>${escapeHTML(book.format)} · ${formatBytes(book.size_bytes)}</td>
            <td>${formatDate(book.created_at)}</td>
            <td><select class="admin-select" data-pending-category>${categoryOptions(book.category || "其他")}</select></td>
            <td class="admin-actions">
              <button class="admin-approve" data-approve="${escapeHTML(book.id)}">通过</button>
              <button class="admin-reject" data-reject="${escapeHTML(book.id)}">拒绝</button>
            </td>
          </tr>`).join("") + "</tbody>"
        : `<tbody><tr><td class="admin-empty">没有等待审核的申请</td></tr></tbody>`;

      $("#admin-user-count").textContent = `共 ${data.users.length} 人`;
      $("#admin-users-table").innerHTML = `<thead><tr><th>用户名</th><th>角色</th><th>注册时间</th><th>进度记录</th><th>最近活跃</th></tr></thead><tbody>` +
        data.users.map(user => `<tr>
          <td>${escapeHTML(user.username)}</td>
          <td><span class="role-badge role-${user.role}">${user.role === "admin" ? "管理员" : "读者"}</span></td>
          <td>${formatDate(user.created_at)}</td>
          <td>${user.progress_rows}</td>
          <td>${user.last_active ? formatDate(user.last_active) : "—"}</td>
        </tr>`).join("") + "</tbody>";

      $("#admin-book-count").textContent = `共 ${data.books.length} 本`;
      $("#admin-books-table").innerHTML = `<thead><tr><th>书名</th><th>分类</th><th>上传者</th><th>阅读人数</th><th>平均进度</th><th></th></tr></thead><tbody>` +
        (data.books.length ? data.books.map(book => `<tr>
          <td>${escapeHTML(book.title)}${book.parts > 1 ? ` <span class="part-badge">${book.parts} 片</span>` : ""}</td>
          <td><select class="admin-select" data-book-category="${escapeHTML(book.id)}">${categoryOptions(book.category || "其他")}</select></td>
          <td>${escapeHTML(book.uploaded_by)}${book.source === "user" ? ` <span class="role-badge role-reader">读者投稿</span>` : ""}</td>
          <td>${book.readers || 0}</td>
          <td>${book.avg_progress || 0}%</td>
          <td class="admin-actions"><button class="admin-delete" data-edit-book="${escapeHTML(book.id)}" title="修改书名 / 作者"><svg><use href="#i-edit"/></svg></button><button class="admin-delete" data-delete-book="${escapeHTML(book.id)}" title="删除图书"><svg><use href="#i-trash"/></svg></button></td>
        </tr>`).join("") : `<tr><td colspan="6" class="admin-empty">图书馆还没有上架的图书</td></tr>`) + "</tbody>";

      renderAdminStorage(data.storage || {});
    } catch (e) {
      toast(e.message || "管理数据加载失败", "error");
    }
  }

  const storageAt = driver => (driver === "github" ? " GitHub 仓库" : "对象存储");

  function renderAdminStorage(storage) {
    const active = storage.active || "s3";
    const s3 = { count: storage.s3Count || 0, bytes: storage.s3Bytes || 0, ok: !!storage.s3Configured };
    const gh = { count: storage.githubCount || 0, bytes: storage.githubBytes || 0, ok: !!storage.githubConfigured };
    $("#admin-storage-block").hidden = false;
    $("#admin-storage-count").textContent = `当前新书存入${storageAt(active)}`;

    const notes = [];
    if (storage.savedDriver) notes.push("存储位置是在管理员页面里选定的，随时可以切换，已有的书不受影响。");
    else if (storage.envDriver) notes.push(`存储位置来自环境变量 STORAGE_DRIVER=${storage.envDriver}，也可以在下面直接切换。`);
    else notes.push("同时配置了两种存储时，新书默认存到对象存储；下面可以随时切换，已有的书不受影响。");
    if (active === "s3" && !s3.ok) notes.push("服务器未配置对象存储，暂时无法上传。");
    if (active === "github" && !gh.ok) notes.push("服务器未配置 GitHub 仓库，暂时无法上传。");
    $("#admin-storage-note").textContent = notes.join(" ");

    $("#admin-driver-list").innerHTML = [
      {
        id: "s3", title: "对象存储（S3 兼容）", state: s3,
        desc: "Filebase / Cloudflare R2 / Backblaze B2 / MinIO，单本上限 500MB，20MB 分片并行上传"
      },
      {
        id: "github", title: "GitHub 私有仓库", state: gh,
        desc: "存在私有仓库的 library/ 目录下，20MB 分片；受仓库体积和 API 限额影响"
      }
    ].map(item => {
      const isActive = active === item.id;
      const meta = item.state.ok
        ? `${item.state.count} 本 · ${formatBytes(item.state.bytes)}`
        : "未配置环境变量";
      return `<button type="button" class="storage-driver${isActive ? " active" : ""}" data-storage-driver="${item.id}"
        role="radio" aria-checked="${isActive}" ${item.state.ok ? "" : "disabled"}>
        <span class="storage-driver-head"><strong>${item.title}</strong><em>${isActive ? "当前使用" : "点击切换"}</em></span>
        <span class="storage-driver-meta">${meta}</span>
        <span class="storage-driver-desc">${item.desc}</span>
      </button>`;
    }).join("");

    const other = active === "s3" ? "github" : "s3";
    const otherState = other === "s3" ? s3 : gh;
    const activeState = active === "s3" ? s3 : gh;
    const migrateButton = $("#admin-migrate");
    migrateButton.hidden = otherState.count === 0;
    migrateButton.textContent = `把 ${otherState.count} 本书搬到${storageAt(active)}`;
    migrateButton.disabled = !activeState.ok || !otherState.ok;
    migrateButton.dataset.migrateTo = active;
  }

  async function switchStorageDriver(driver) {
    if (!["s3", "github"].includes(driver)) return;
    try {
      await api("/api/admin/storage/driver", { method: "POST", body: JSON.stringify({ driver }) });
      toast(`新书将存到${storageAt(driver)}`);
      await loadAdminStats();
    } catch (error) {
      toast(error.message || "切换失败，请稍后重试", "error");
    }
  }

  async function migrateLegacyStorage() {
    const button = $("#admin-migrate");
    const progress = $("#admin-migrate-progress");
    const target = button.dataset.migrateTo || "s3";
    button.disabled = true;
    let totalMoved = 0;
    try {
      for (let round = 0; round < 300; round++) {
        progress.textContent = totalMoved ? `已迁移 ${totalMoved} 本，继续搬运中…` : "正在搬运图书文件…";
        const data = await api("/api/admin/storage/migrate", { method: "POST", body: JSON.stringify({ to: target }) });
        totalMoved += data.migrated || 0;
        if (!data.remaining || !data.migrated) break;
      }
      progress.textContent = "";
      toast(totalMoved ? `已把 ${totalMoved} 本书迁移到${storageAt(target)}` : "没有需要迁移的书");
    } catch (error) {
      progress.textContent = "";
      toast(error.message || "迁移失败，请稍后重试", "error");
    } finally {
      button.disabled = false;
      await loadAdminStats();
    }
  }

  async function reviewSubmission(id, action) {
    try {
      if (action === "approve") {
        const row = $(`[data-pending-row="${CSS.escape(id)}"]`);
        const category = row?.querySelector("[data-pending-category]")?.value || "";
        await api("/api/admin/review", { method: "POST", body: JSON.stringify({ id, action, category }) });
        toast("已通过并上架到图书馆");
        await loadLibrary();
      } else {
        await api("/api/admin/review", { method: "POST", body: JSON.stringify({ id, action }) });
        toast("已拒绝该申请");
      }
      await loadAdminStats();
      renderAll();
    } catch (error) {
      toast(error.message || "操作失败", "error");
    }
  }

  async function deleteLibraryBook(id) {
    const book = state.library.find(item => item.id === id);
    if (!book) return;
    if (!window.confirm(`确定把《${book.title}》从图书馆删除吗？\n云端文件会被删除，已加入大家书架的本机副本不受影响。`)) return;
    try {
      await api("/api/books/delete", { method: "POST", body: JSON.stringify({ id }) });
      state.library = state.library.filter(item => item.id !== id);
      toast(`《${book.title}》已从图书馆移除`);
      await loadAdminStats();
      renderAll();
      refreshManageLists();
    } catch (error) {
      toast(error.message || "删除失败", "error");
    }
  }

  async function changeLibraryCategory(id, category) {
    try {
      await api("/api/library/category", { method: "POST", body: JSON.stringify({ id, category }) });
      const book = state.library.find(item => item.id === id);
      if (book) book.category = category;
      refreshManageLists();
      toast(`已把《${book?.title || "该书"}》归到「${category}」`);
    } catch (error) {
      toast(error.message || "分类修改失败", "error");
      loadAdminStats();
    }
  }

  /* ---------- 个人中心：账号 / 阅读设置 / 图书管理 ---------- */

function profileRoleLabel() { return state.user?.role === "admin" ? "ADMINISTRATOR" : "READER"; }

function updateProfileUI() {
  if (!state.user) return;
  const isAdmin = state.user.role === "admin";
  const initial = (state.user.username[0] || "Z").toUpperCase();
  $("#profile-name").textContent = state.user.username;
  $("#profile-role").textContent = profileRoleLabel();
  $("#profile-avatar").outerHTML = `<span class="avatar" id="profile-avatar">${escapeHTML(initial)}<span></span></span>`;
  const accountAvatar = $("#account-avatar");
  if (accountAvatar) accountAvatar.textContent = initial;
  const accountSub = $("#account-sub");
  if (accountSub) accountSub.textContent = `${isAdmin ? "管理员" : "读者"} · 用户名 ${state.user.username}`;
  $$(".admin-only").forEach(element => element.hidden = !isAdmin);
}

function setAccountTab(tab) {
  state.accountTab = tab;
  $$("[data-account-tab]").forEach(button => {
    const active = button.dataset.accountTab === tab;
    button.classList.toggle("active", active);
    button.setAttribute("aria-selected", String(active));
  });
  $$("[data-account-panel]").forEach(panel => panel.hidden = panel.dataset.accountPanel !== tab);
  if (tab === "books") refreshManageLists();
}

function openAccountModal(tab = "profile") {
  if (!state.user) return;
  closeContextMenu();
  closeSidebar();
  $("#account-username").value = state.user.username;
  $("#account-current-password").value = "";
  $("#account-new-password").value = "";
  $("#account-confirm-password").value = "";
  updateProfileUI();
  $("#manage-library-group").hidden = state.user.role !== "admin";
  refreshManageLists();
  setAccountTab(tab);
  if (!$("#account-modal").open) $("#account-modal").showModal();
}

async function submitUsername(event) {
  event.preventDefault();
  if (!state.user) return;
  const username = $("#account-username").value.trim();
  if (username === state.user.username) { toast("用户名没有变化"); return; }
  if (!/^[\w\u4e00-\u9fff-]{3,20}$/.test(username)) { toast("用户名需为 3-20 位（中英文、数字、下划线或短横线）", "error"); return; }
  const button = $("#username-save");
  button.disabled = true;
  try {
    const data = await api("/api/account/username", { method: "POST", body: JSON.stringify({ username }) });
    state.user = data.user;
    updateProfileUI();
    toast(`用户名已改为「${data.user.username}」`);
    await loadLibrary();
    renderAll();
    refreshManageLists();
    if (state.view === "admin") loadAdminStats();
  } catch (error) {
    toast(error.message || "用户名修改失败", "error");
  } finally { button.disabled = false; }
}

async function submitPassword(event) {
  event.preventDefault();
  const current = $("#account-current-password").value;
  const password = $("#account-new-password").value;
  const confirm = $("#account-confirm-password").value;
  if (password.length < 6) { toast("新密码至少 6 位", "error"); return; }
  if (password !== confirm) { toast("两次输入的新密码不一致", "error"); return; }
  const button = $("#password-save");
  button.disabled = true;
  try {
    await api("/api/account/password", { method: "POST", body: JSON.stringify({ current, password, confirm }) });
    ["account-current-password", "account-new-password", "account-confirm-password"].forEach(id => { $("#" + id).value = ""; });
    toast("密码已更新，其他设备需要重新登录");
  } catch (error) {
    toast(error.message || "密码修改失败", "error");
  } finally { button.disabled = false; }
}

async function deleteAccount() {
  if (!state.user) return;
  if (!window.confirm("确定注销账号吗？\n账号的阅读进度与书签会被永久删除，此操作无法恢复。")) return;
  const password = window.prompt("请输入当前密码，以确认注销账号：");
  if (password === null) return;
  try {
    await api("/api/account/delete", { method: "POST", body: JSON.stringify({ password }) });
    toast("账号已注销");
    setTimeout(() => location.reload(), 700);
  } catch (error) {
    toast(error.message || "注销失败", "error");
  }
}

function manageItemMarkup(scope, id, title, meta) {
  return `<div class="manage-item">
    <div class="manage-item-info"><strong>${escapeHTML(title)}</strong><span>${escapeHTML(meta)}</span></div>
    <div class="manage-item-actions">
      <button type="button" data-manage-rename="${scope}" data-id="${escapeHTML(id)}" aria-label="重命名《${escapeHTML(title)}》" title="重命名"><svg><use href="#i-edit"/></svg></button>
      <button type="button" class="danger" data-manage-delete="${scope}" data-id="${escapeHTML(id)}" aria-label="删除《${escapeHTML(title)}》" title="删除"><svg><use href="#i-trash"/></svg></button>
    </div>
  </div>`;
}

function manageMeta(book) {
  const bits = [authorLabel(book)];
  if (String(book.translator || "").trim()) bits.push(`译 ${book.translator}`);
  bits.push(book.category, book.format);
  if (String(book.series || "").trim()) bits.push(book.series);
  return bits.join(" · ");
}

function refreshManageLists() {
  if (!state.user) return;
  const shelfList = $("#manage-shelf-list");
  if (!shelfList) return;
  $("#manage-shelf-count").textContent = `${state.shelf.length} 本`;
  shelfList.innerHTML = state.shelf.length
    ? state.shelf.map(book => manageItemMarkup("shelf", book.bookId, book.title, manageMeta(book))).join("")
    : `<p class="manage-empty">书架还是空的，先去图书馆加几本书吧。</p>`;
  const libraryList = $("#manage-library-list");
  if (state.user.role === "admin" && libraryList) {
    $("#manage-library-count").textContent = `${state.library.length} 本`;
    libraryList.innerHTML = state.library.length
      ? state.library.map(book => manageItemMarkup("library", book.id, book.title, manageMeta(book))).join("")
      : `<p class="manage-empty">图书馆里还没有书。</p>`;
  }
}

function openBookEditModal(scope, id) {
  let book;
  if (scope === "shelf") book = findShelfBook(id);
  else book = state.library.find(item => item.id === id);
  if (!book) return;
  closeContextMenu();
  state.editingBook = { scope, id };
  $("#book-edit-kicker").textContent = scope === "library" ? "LIBRARY BOOK" : "SHELF BOOK";
  $("#book-edit-title").textContent = scope === "library" ? "修改图书馆图书信息" : "修改书架图书信息";
  $("#book-edit-note").textContent = scope === "library" ? "保存后会同步更新公共图书馆" : "只修改书架里这本书的显示信息";
  $("#book-edit-name").value = book.title || "";
  $("#book-edit-author").value = book.author && book.author !== "未知作者" ? book.author : "";
  $("#book-edit-nationality").value = book.authorNationality || "";
  $("#book-edit-translator").value = book.translator || "";
  $("#book-edit-series").value = book.series || "";
  $("#book-edit-modal").showModal();
  setTimeout(() => $("#book-edit-name").focus(), 30);
}

async function submitBookEdit(event) {
  event.preventDefault();
  const target = state.editingBook;
  if (!target) return;
  const title = $("#book-edit-name").value.trim();
  const author = $("#book-edit-author").value.trim();
  const authorNationality = $("#book-edit-nationality").value.trim();
  const translator = $("#book-edit-translator").value.trim();
  const series = $("#book-edit-series").value.trim();
  if (!title) { toast("书名不能为空", "error"); $("#book-edit-name").focus(); return; }
  if (!author) { toast("作者不能为空", "error"); $("#book-edit-author").focus(); return; }
  const button = $("#book-edit-save");
  button.disabled = true;
  const meta = { title, author, authorNationality, translator, series };
  try {
    if (target.scope === "shelf") {
      const book = findShelfBook(target.id);
      if (!book) throw new Error("这本书已不在书架里");
      Object.assign(book, meta);
      await dbPutMeta(book);
      if (readerState.book && readerState.book.bookId === target.id) Object.assign(readerState.book, meta);
    } else {
      await api("/api/library/update", {
        method: "POST",
        body: JSON.stringify({ id: target.id, title, author, authorNationality, translator, series })
      });
      const book = state.library.find(item => item.id === target.id);
      if (book) Object.assign(book, meta);
      // 已下载到本机书架的同一本书也同步更新显示信息
      for (const shelfBook of state.shelf.filter(item => item.bookId === target.id)) {
        Object.assign(shelfBook, meta);
        try { await dbPutMeta(shelfBook); } catch { /* 本机元数据同步失败不影响云端 */ }
        if (readerState.book && readerState.book.bookId === target.id) Object.assign(readerState.book, meta);
      }
    }
    $("#book-edit-modal").close();
    state.editingBook = null;
    renderAll();
    refreshManageLists();
    if (state.view === "admin") loadAdminStats();
    toast(target.scope === "library" ? `图书馆图书信息已更新为《${title}》` : `已更新为《${title}》`);
  } catch (error) {
    toast(error.message || "保存失败", "error");
  } finally { button.disabled = false; }
}

async function handleManageClick(event) {
  const renameButton = event.target.closest("[data-manage-rename]");
  if (renameButton) {
    event.preventDefault();
    openBookEditModal(renameButton.dataset.manageRename, renameButton.dataset.id);
    return;
  }
  const deleteButton = event.target.closest("[data-manage-delete]");
  if (!deleteButton) return;
  const scope = deleteButton.dataset.manageDelete;
  const id = deleteButton.dataset.id;
  if (scope === "shelf") await removeFromShelf(id);
  else { await deleteLibraryBook(id); refreshManageLists(); }
}

/* ---------- 上传弹窗（三种模式：上架 / 申请上架 / 本机上架） ---------- */

  const UPLOAD_COPY = {
    publish: {
      kicker: "ADD TO LIBRARY", title: "上传图书",
      note: "图书将直接上架到公共图书馆，文件存入云端仓库",
      button: "上传并上架", sizeSuffix: "将存入云端仓库"
    },
    submit: {
      kicker: "SUBMIT FOR REVIEW", title: "申请上架",
      note: "提交后需管理员审核，通过后才会出现在图书馆",
      button: "提交审核", sizeSuffix: "将提交到待审区"
    },
    local: {
      kicker: "ADD TO MY SHELF", title: "上传到书架",
      note: "只保存在当前设备的浏览器，别人看不到",
      button: "加入书架", sizeSuffix: "仅保存在本机"
    }
  };

  function uploadLabel() {
    const copy = UPLOAD_COPY[state.uploadMode] || UPLOAD_COPY.publish;
    return state.batchFiles.length ? `${copy.button}（${state.batchFiles.length} 本）` : copy.button;
  }

  function resetUpload() {
    const copy = UPLOAD_COPY[state.uploadMode] || UPLOAD_COPY.publish;
    state.selectedFile = null;
    state.batchFiles = [];
    $("#upload-form").reset();
    $("#book-file").value = "";
    $("#book-folder").value = "";
    $("#drop-zone").hidden = false;
    $("#selected-file").hidden = true;
    $("#batch-panel").hidden = true;
    $("#book-fields").hidden = true;
    $("#batch-fields").hidden = true;
    $("#upload-error").hidden = true;
    $("#confirm-upload").disabled = true;
    $("#upload-progress-block").hidden = true;
    $("#upload-kicker").textContent = copy.kicker;
    $("#upload-title").textContent = copy.title;
    $("#upload-note").textContent = copy.note;
    $("#confirm-upload span").textContent = copy.button;
    const options = CATEGORIES.map(category => `<option>${escapeHTML(category)}</option>`).join("");
    $("#upload-category").innerHTML = options;
    $("#batch-category").innerHTML = options;
    ["#batch-author", "#batch-nationality", "#batch-translator", "#batch-series"].forEach(selector => {
      const input = $(selector);
      if (input) input.value = "";
    });
  }

  function openUpload(mode) {
    state.uploadMode = mode;
    closeContextMenu();
    resetUpload();
    $("#upload-modal").showModal();
  }

  function closeUpload() { $("#upload-modal").close(); }

  function uploadError(message) {
    $("#upload-error").textContent = message;
    $("#upload-error").hidden = false;
  }

  function extensionOf(file) {
    const name = String(file.name || "").toLowerCase();
    const index = name.lastIndexOf(".");
    return index > 0 ? name.slice(index + 1) : "";
  }

  function uploadTitleFromName(name) {
    return String(name || "").replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
  }

  // 从一次选择里挑出可上传的图书：跳过隐藏文件、系统文件、空文件、超大文件和不支持的格式
  function pickBookFiles(fileList) {
    const picked = [];
    let skipped = 0;
    for (const file of [...fileList]) {
      const path = file.webkitRelativePath || file.name || "";
      if (/(^|\/)(__MACOSX\/|\.)/.test(path) || /Thumbs\.db$/i.test(file.name)) { skipped++; continue; }
      const extension = extensionOf(file);
      if (!EXT_FORMATS[extension] || !file.size || file.size > MAX_FILE_SIZE) { skipped++; continue; }
      picked.push({
        file, extension, format: EXT_FORMATS[extension],
        title: uploadTitleFromName(file.name) || "未命名图书",
        author: "", nationality: "", translator: "", series: "",
        category: $("#batch-category")?.value || CATEGORIES[0]
      });
    }
    return { picked, skipped };
  }

  function batchItemMeta(item) {
    const author = String(item.author || "").trim()
      ? authorLabel({ author: item.author, authorNationality: item.nationality })
      : "未填写作者";
    const bits = [author];
    if (String(item.translator || "").trim()) bits.push(`译 ${item.translator}`);
    if (String(item.series || "").trim()) bits.push(item.series);
    return bits.join(" · ");
  }

  function renderBatchPanel(skipped) {
    const items = state.batchFiles;
    const totalBytes = items.reduce((sum, item) => sum + item.file.size, 0);
    $("#batch-count").textContent = `已选择 ${items.length} 本图书`;
    $("#batch-size").textContent = `共 ${formatBytes(totalBytes)}${skipped ? ` · 已跳过 ${skipped} 个不支持的文件` : ""}`;
    $("#batch-list").innerHTML = items.map((item, index) => `
      <li class="batch-item" data-batch-index="${index}">
        <div class="batch-item-main">
          <span class="batch-format">${escapeHTML(item.format)}</span>
          <div class="batch-item-info">
            <strong data-batch-summary-title>${escapeHTML(item.title || "未命名图书")}</strong>
            <span data-batch-summary-meta>${escapeHTML(batchItemMeta(item))}</span>
          </div>
          <em>${formatBytes(item.file.size)}</em>
          <button type="button" class="batch-edit-toggle" data-batch-toggle="${index}" aria-expanded="false">编辑</button>
          <button type="button" class="batch-item-remove" data-batch-remove="${index}" aria-label="移除《${escapeHTML(item.title || "未命名图书")}》">×</button>
        </div>
        <div class="batch-item-editor" hidden>
          <div class="batch-editor-grid">
            <label class="field-wide">书名<span class="field-required">必填</span><input type="text" data-batch-field="title" data-index="${index}" maxlength="80" value="${escapeHTML(item.title)}" placeholder="输入书名"></label>
            <label>作者<span class="field-required">必填</span><input type="text" data-batch-field="author" data-index="${index}" maxlength="60" value="${escapeHTML(item.author)}" placeholder="输入作者"></label>
            <label>作者国籍<input type="text" data-batch-field="nationality" data-index="${index}" maxlength="40" value="${escapeHTML(item.nationality)}" placeholder="选填"></label>
            <label>译者<input type="text" data-batch-field="translator" data-index="${index}" maxlength="60" value="${escapeHTML(item.translator)}" placeholder="选填"></label>
            <label>所属系列<input type="text" data-batch-field="series" data-index="${index}" maxlength="80" value="${escapeHTML(item.series)}" placeholder="选填"></label>
            <label class="field-wide">分类<select data-batch-field="category" data-index="${index}">${categoryOptions(item.category || "其他")}</select></label>
          </div>
        </div>
      </li>`).join("");
  }

  function updateBatchSummary(index) {
    const item = state.batchFiles[index];
    const row = $(`.batch-item[data-batch-index="${index}"]`);
    if (!item || !row) return;
    const titleEl = $("[data-batch-summary-title]", row);
    const metaEl = $("[data-batch-summary-meta]", row);
    if (titleEl) titleEl.textContent = item.title || "未命名图书";
    if (metaEl) metaEl.textContent = batchItemMeta(item);
  }

  // 统一填写：把某个字段一次性应用到全部待上传图书
  function applyBatchField(field, value) {
    for (let index = 0; index < state.batchFiles.length; index++) {
      const item = state.batchFiles[index];
      item[field] = value;
      const input = $(`[data-batch-field="${field}"][data-index="${index}"]`);
      if (input) input.value = value;
      if (["title", "author", "nationality", "translator", "series"].includes(field)) updateBatchSummary(index);
    }
  }

  function focusBatchItem(index, field) {
    const row = $(`.batch-item[data-batch-index="${index}"]`);
    if (!row) return;
    const editor = $(".batch-item-editor", row);
    if (editor && editor.hidden) {
      editor.hidden = false;
      const toggle = $(".batch-edit-toggle", row);
      if (toggle) { toggle.textContent = "收起"; toggle.setAttribute("aria-expanded", "true"); }
    }
    row.scrollIntoView({ block: "nearest", behavior: "smooth" });
    const input = $(`[data-batch-field="${field}"][data-index="${index}"]`, row);
    if (input) setTimeout(() => input.focus(), 60);
  }

  async function selectFile(file) {
    $("#upload-error").hidden = true;
    if (!file) return;
    state.batchFiles = [];
    $("#batch-panel").hidden = true;
    $("#batch-fields").hidden = true;
    const extension = extensionOf(file);
    if (!EXT_FORMATS[extension]) {
      uploadError("暂不支持这种格式。支持 EPUB、PDF、TXT、Markdown、HTML、RTF、FB2、DOCX。");
      return;
    }
    if (file.size > MAX_FILE_SIZE) {
      uploadError("这本书超过 500 MB。请选择较小的文件后再试。");
      return;
    }
    if (!file.size) {
      uploadError("这个文件是空的，无法加入书架。");
      return;
    }
    state.selectedFile = file;
    const copy = UPLOAD_COPY[state.uploadMode] || UPLOAD_COPY.publish;
    $("#drop-zone").hidden = true;
    $("#selected-file").hidden = false;
    $("#book-fields").hidden = false;
    $("#file-extension").textContent = extension.toUpperCase();
    $("#file-name").textContent = file.name;
    $("#file-size").textContent = `${formatBytes(file.size)} · ${copy.sizeSuffix}`;
    $("#upload-book-title").value = uploadTitleFromName(file.name);
    $("#upload-author").value = "";
    $("#upload-nationality").value = "";
    $("#upload-translator").value = "";
    $("#upload-series").value = "";
    $("#confirm-upload").disabled = false;
    $("#confirm-upload span").textContent = copy.button;

    if (extension === "epub" && window.ePub) {
      try {
        const buffer = await file.arrayBuffer();
        if (state.selectedFile !== file) return;
        // 仅读取元数据的临时实例不主动销毁：epub.js 在加载未完成时销毁会产生未处理的内部 Promise 异常
        const preview = window.ePub(buffer);
        const metadata = await preview.loaded.metadata;
        if (state.selectedFile !== file) return;
        if (metadata.title) $("#upload-book-title").value = metadata.title;
        if (metadata.creator) $("#upload-author").value = metadata.creator;
      } catch {
        uploadError("已读取文件名。EPUB 元数据暂时无法解析，你仍可手动填写并尝试阅读。");
      }
    }
  }

  // 多选 / 文件夹 / 拖入多个文件 → 进入批量上传模式
  function selectFiles(fileList) {
    $("#upload-error").hidden = true;
    const files = [...(fileList || [])];
    if (!files.length) return;
    if (files.length === 1) { selectFile(files[0]); return; }
    const { picked, skipped } = pickBookFiles(files);
    if (!picked.length) {
      uploadError("这些文件里没有可用的图书（支持 EPUB、PDF、TXT、Markdown、HTML、RTF、FB2、DOCX，单本不超过 500 MB）。");
      return;
    }
    state.selectedFile = null;
    state.batchFiles = picked;
    const copy = UPLOAD_COPY[state.uploadMode] || UPLOAD_COPY.publish;
    renderBatchPanel(skipped);
    $("#drop-zone").hidden = true;
    $("#selected-file").hidden = true;
    $("#book-fields").hidden = true;
    $("#batch-panel").hidden = false;
    $("#batch-fields").hidden = false;
    $("#batch-category").innerHTML = CATEGORIES.map(category => `<option>${escapeHTML(category)}</option>`).join("");
    $("#confirm-upload").disabled = false;
    $("#confirm-upload span").textContent = `${copy.button}（${picked.length} 本）`;
    $("#upload-note").textContent = `${copy.note} · 共 ${picked.length} 本`;
  }

  // 拖入文件夹时递归读取目录中的文件
  async function filesFromDrop(dataTransfer) {
    const entries = [...(dataTransfer.items || [])].map(item => item.webkitGetAsEntry?.()).filter(Boolean);
    if (!entries.length) return [...(dataTransfer.files || [])];
    const collected = [];
    const walk = async (entry, depth) => {
      if (!entry || depth > 8) return;
      if (entry.isFile) {
        try { collected.push(await new Promise((resolve, reject) => entry.file(resolve, reject))); }
        catch { /* 跳过读取失败的单个文件 */ }
        return;
      }
      if (entry.isDirectory) {
        const reader = entry.createReader();
        for (;;) {
          const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject)).catch(() => []);
          if (!batch || !batch.length) break;
          for (const child of batch) await walk(child, depth + 1);
        }
      }
    };
    for (const entry of entries) await walk(entry, 0);
    return collected.length ? collected : [...(dataTransfer.files || [])];
  }

  function setUploadProgress(done, total, text) {
    const block = $("#upload-progress-block");
    if (!total) { block.hidden = true; return; }
    block.hidden = false;
    const percent = Math.round(done / total * 100);
    $("#upload-progress-bar").style.width = `${percent}%`;
    $("#upload-progress-percent").textContent = `${percent}%`;
    $("#upload-progress-text").textContent = text || `正在上传 ${formatBytes(done)} / ${formatBytes(total)}`;
  }

  async function uploadPart(id, index, blob) {
    for (let attempt = 1; attempt <= 4; attempt++) {
      try {
        const res = await fetch(`/api/books/part?id=${encodeURIComponent(id)}&index=${index}`, {
          method: "POST", credentials: "same-origin",
          headers: { "Content-Type": "application/octet-stream" }, body: blob
        });
        if (res.ok) return;
        if (attempt === 4) {
          const data = await res.json().catch(() => null);
          throw new Error(data?.error || `分片 ${index + 1} 上传失败 (${res.status})`);
        }
      } catch (error) {
        if (attempt === 4) throw error;
      }
      await new Promise(r => setTimeout(r, 600 * attempt));
    }
  }

  async function saveLocalBook(item, category) {
    const bookId = `local-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const record = {
      key: `${state.user.id}::${bookId}`,
      userId: state.user.id,
      bookId,
      title: item.title,
      author: item.author,
      authorNationality: item.authorNationality || "",
      translator: item.translator || "",
      series: item.series || "",
      category,
      format: item.format,
      cover: COVER_STYLES[Math.abs(hashString(item.title)) % COVER_STYLES.length],
      quote: "一本新放进书架的书，等待第一页被翻开。",
      sizeBytes: item.file.size,
      source: "local",
      addedAt: Date.now()
    };
    const saved = await dbPutBook(record, item.file);
    state.shelf.unshift(saved);
    return saved;
  }

  async function uploadCloudBook(item, category, onProgress) {
    const init = await api("/api/books/init", {
      method: "POST",
      body: JSON.stringify({ title: item.title, sizeBytes: item.file.size, format: item.format })
    });
    const chunkSize = init.partLimit;
    const totalParts = Math.max(1, Number(init.parts) || 1);
    // 分片并行上传：对象存储并发 4 片，GitHub 并发 2 片（避免写入冲突）
    const concurrency = Math.min(totalParts, init.driver === "github" ? 2 : 4);
    let nextIndex = 0;
    let completedBytes = 0;
    let completedParts = 0;
    let failure = null;
    const worker = async () => {
      while (!failure) {
        const index = nextIndex++;
        if (index >= totalParts) return;
        const slice = item.file.slice(index * chunkSize, Math.min(item.file.size, (index + 1) * chunkSize));
        try {
          await uploadPart(init.id, index, slice);
        } catch (error) {
          failure = failure || error;
          return;
        }
        completedParts++;
        completedBytes += slice.size;
        if (onProgress) {
          onProgress(completedBytes, item.file.size,
            totalParts > 1 ? `分片 ${completedParts}/${totalParts}` : undefined);
        }
      }
    };
    await Promise.all(Array.from({ length: concurrency }, worker));
    if (failure) throw failure;
    if (onProgress) onProgress(item.file.size, item.file.size, "正在写入图书信息…");
    return api("/api/books/finalize", {
      method: "POST",
      body: JSON.stringify({
        id: init.id, title: item.title, author: item.author,
        authorNationality: item.authorNationality || "", translator: item.translator || "", series: item.series || "",
        category, format: item.format,
        sizeBytes: item.file.size, parts: totalParts,
        cover: COVER_STYLES[Math.abs(hashString(item.title)) % COVER_STYLES.length],
        quote: "一本新放进书房的书，等待第一页被翻开。"
      })
    });
  }

  async function submitBatchUpload() {
    const items = state.batchFiles.slice();
    const mode = state.uploadMode;
    const fallbackCategory = $("#batch-category").value || "其他";
    $("#upload-error").hidden = true;
    // 逐本校验必填项：书名、作者
    const missingIndex = items.findIndex(item => !String(item.title || "").trim() || !String(item.author || "").trim());
    if (missingIndex >= 0) {
      const missingItem = items[missingIndex];
      const field = !String(missingItem.title || "").trim() ? "title" : "author";
      focusBatchItem(missingIndex, field);
      uploadError(field === "title"
        ? `第 ${missingIndex + 1} 本图书还没有填写书名，请补全后再上传。`
        : `第 ${missingIndex + 1} 本《${missingItem.title || "未命名图书"}》还没有填写作者，请补全后再上传。`);
      return;
    }
    const button = $("#confirm-upload");
    button.disabled = true;
    $("#confirm-upload span").textContent = mode === "local" ? "正在保存…" : "正在上传…";
    const totalBytes = Math.max(1, items.reduce((sum, item) => sum + item.file.size, 0));
    let finishedBytes = 0;
    let doneCount = 0;
    const failures = [];
    try {
      for (let index = 0; index < items.length; index++) {
        const item = items[index];
        const uploadItem = { ...item, authorNationality: item.nationality || "" };
        const category = item.category || fallbackCategory;
        const prefix = `第 ${index + 1}/${items.length} 本 · ${item.title}`;
        try {
          if (mode === "local") {
            setUploadProgress(index, items.length, `正在保存 ${prefix}`);
            await saveLocalBook(uploadItem, category);
            doneCount++;
            setUploadProgress(index + 1, items.length, `已保存 ${index + 1}/${items.length} 本`);
            await new Promise(resolve => setTimeout(resolve, 0));
          } else {
            await uploadCloudBook(uploadItem, category, (done, size, text) => {
              setUploadProgress(finishedBytes + done, totalBytes, `${prefix}${text ? ` · ${text}` : ""}`);
            });
            doneCount++;
          }
        } catch (error) {
          failures.push({ item, message: error.message || "上传失败" });
        }
        if (mode !== "local") finishedBytes += item.file.size;
      }
      if (mode === "local") {
        state.view = "shelf";
        state.filters.shelf = "全部";
        renderAll();
        refreshManageLists();
      } else {
        await loadLibrary();
        state.view = "library";
        state.filters.library = "全部";
        renderAll();
        if (state.user?.role === "admin") loadAdminStats().catch(() => {});
      }
      setUploadProgress(0, 0);
      if (failures.length) {
        state.batchFiles = failures.map(failure => failure.item);
        renderBatchPanel(0);
        $("#batch-count").textContent = `还有 ${failures.length} 本未成功`;
        $("#confirm-upload span").textContent = uploadLabel();
        uploadError(`已成功 ${doneCount} 本，失败 ${failures.length} 本：${failures.slice(0, 3).map(failure => `${failure.item.title}（${failure.message}）`).join("；")}${failures.length > 3 ? " 等" : ""}。可以直接再点上传重试失败的图书。`);
        if (doneCount > 0) toast(`已处理 ${doneCount} 本，${failures.length} 本失败`, "error");
        return;
      }
      closeUpload();
      const message = mode === "local"
        ? `已将 ${doneCount} 本书放进你的书架`
        : mode === "publish"
          ? `已上架 ${doneCount} 本图书`
          : `已提交 ${doneCount} 本，等待管理员审核`;
      toast(message);
    } catch (error) {
      uploadError(error.message || "批量上传失败，请稍后重试");
    } finally {
      button.disabled = false;
      $("#confirm-upload span").textContent = uploadLabel();
    }
  }

  async function submitUpload(event) {
    event.preventDefault();
    if (state.batchFiles.length) return submitBatchUpload();
    const file = state.selectedFile;
    if (!file) return;
    const title = $("#upload-book-title").value.trim();
    const author = $("#upload-author").value.trim();
    if (!title) { uploadError("请填写书名后再上传。"); $("#upload-book-title").focus(); return; }
    if (!author) { uploadError("请填写作者后再上传。"); $("#upload-author").focus(); return; }
    const authorNationality = $("#upload-nationality").value.trim();
    const translator = $("#upload-translator").value.trim();
    const series = $("#upload-series").value.trim();
    const mode = state.uploadMode;
    const extension = extensionOf(file);
    const format = EXT_FORMATS[extension] || "TXT";
    const category = $("#upload-category").value;
    const item = { file, title, author, authorNationality, translator, series, format };
    const button = $("#confirm-upload");
    button.disabled = true;
    $("#upload-error").hidden = true;
    $("#confirm-upload span").textContent = mode === "local" ? "正在保存…" : "正在上传…";
    try {
      if (mode === "local") {
        await saveLocalBook(item, category);
        closeUpload();
        state.view = "shelf";
        state.filters.shelf = "全部";
        renderAll();
        refreshManageLists();
        toast(`《${title}》已放进你的书架`);
        return;
      }
      const result = await uploadCloudBook(item, category,
        (done, total, text) => setUploadProgress(done, total, text));
      await loadLibrary();
      closeUpload();
      setUploadProgress(0, 0);
      state.view = "library";
      state.filters.library = "全部";
      renderAll();
      if (state.user?.role === "admin") loadAdminStats().catch(() => {});
      toast(mode === "publish" ? `《${title}》已上架到图书馆`
        : result.status === "published" ? `《${title}》已上架到图书馆` : `《${title}》已提交，等待管理员审核`);
    } catch (error) {
      uploadError(error.message || "上传失败，请稍后重试");
    } finally {
      button.disabled = false;
      $("#confirm-upload span").textContent = uploadLabel();
    }
  }

  /* ---------- 阅读器（TXT / MD / HTML / RTF / FB2 / DOCX / EPUB / PDF） ---------- */

function decodeTextBuffer(buffer) {
  const bytes = new Uint8Array(buffer);
  if (bytes.length >= 3 && bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) {
    return new TextDecoder("utf-8").decode(buffer).replace(/^\uFEFF/, "");
  }
  const utf8 = new TextDecoder("utf-8").decode(buffer);
  const bad = (utf8.match(/\uFFFD/g) || []).length;
  if (bad > 4 && bad / Math.max(1, utf8.length) > 0.002) {
    for (const encoding of ["gb18030", "gbk", "big5"]) {
      try {
        const text = new TextDecoder(encoding).decode(buffer);
        if (text && (text.match(/\uFFFD/g) || []).length < bad) return text;
      } catch { /* 浏览器不支持该编码 */ }
    }
  }
  return utf8;
}

function htmlToText(html) {
  const doc = new DOMParser().parseFromString(html, "text/html");
  doc.querySelectorAll("script,style,noscript,svg,head").forEach(element => element.remove());
  const root = doc.body || doc.documentElement;
  const out = [];
  const visit = node => {
    if (node.nodeType === Node.TEXT_NODE) { out.push(node.nodeValue.replace(/\s+/g, " ")); return; }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const tag = node.tagName.toLowerCase();
    if (tag === "br") { out.push("\n"); return; }
    if (/^h[1-6]$/.test(tag)) {
      const heading = node.textContent.replace(/\s+/g, " ").trim();
      if (heading) out.push(`\n\n# ${heading}\n\n`);
      return;
    }
    if (["p", "li", "blockquote", "div", "pre", "tr", "section", "article"].includes(tag)) {
      out.push("\n\n");
      node.childNodes.forEach(visit);
      out.push("\n\n");
      return;
    }
    node.childNodes.forEach(visit);
  };
  visit(root);
  return out.join("").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

function rtfToText(bytes) {
  let src = "";
  for (let i = 0; i < bytes.length; i++) src += String.fromCharCode(bytes[i]);
  const codePage = Number((src.match(/\\ansicpg(\d+)/) || [])[1] || 0);
  const encoding = { 936: "gbk", 950: "big5", 1252: "windows-1252", 65001: "utf-8", 0: "gbk" }[codePage] || "utf-8";
  let out = "";
  let byteBuffer = [];
  const flush = () => {
    if (!byteBuffer.length) return;
    try { out += new TextDecoder(encoding).decode(new Uint8Array(byteBuffer)); }
    catch { out += String.fromCharCode(...byteBuffer); }
    byteBuffer = [];
  };
  const skipDestinations = new Set(["fonttbl", "colortbl", "stylesheet", "info", "pict", "object", "header", "footer", "headerl", "headerr", "footerl", "footerr", "footnote", "field", "listtable", "listoverridetable", "themedata", "colorschememapping", "latentstyles", "datastore", "generator", "xmlnstbl", "rsidtbl"]);
  const stack = [];
  let skip = false;
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "{") { stack.push(skip); i++; continue; }
    if (ch === "}") { skip = stack.pop() || false; i++; continue; }
    if (ch === "\\") {
      const next = src[i + 1];
      if (next === "'") {
        const hex = parseInt(src.slice(i + 2, i + 4), 16);
        if (!skip && !Number.isNaN(hex)) byteBuffer.push(hex);
        i += 4; continue;
      }
      if (next === "*") { skip = true; i += 2; continue; }
      if (next === "~") { if (!skip) { flush(); out += " "; } i += 2; continue; }
      if (next === "\\" || next === "{" || next === "}") {
        if (!skip) byteBuffer.push(next.charCodeAt(0));
        i += 2; continue;
      }
      if (next === "\r" || next === "\n") { i += 2; continue; }
      let j = i + 1;
      let word = "";
      while (j < src.length && /[a-zA-Z]/.test(src[j])) word += src[j++];
      let num = "";
      if (src[j] === "-") { num += "-"; j++; }
      while (j < src.length && /[0-9]/.test(src[j])) num += src[j++];
      if (src[j] === " ") j++;
      i = j;
      if (skipDestinations.has(word)) { skip = true; continue; }
      if (skip) continue;
      if (word === "par" || word === "line" || word === "sect" || word === "page") { flush(); out += "\n"; }
      else if (word === "tab") { flush(); out += "\t"; }
      else if (word === "u") {
        flush();
        const code = Number(num);
        if (!Number.isNaN(code)) out += String.fromCharCode(code < 0 ? code + 65536 : code);
        if (src[i] === "?") i++;
      }
      continue;
    }
    if (ch === "\r" || ch === "\n") { i++; continue; }
    if (!skip) byteBuffer.push(ch.charCodeAt(0));
    i++;
  }
  flush();
  return out.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

function fb2ToText(text) {
  const doc = new DOMParser().parseFromString(text, "application/xml");
  if (doc.querySelector("parsererror")) throw new Error("FB2 文件解析失败，文件可能已损坏。");
  const lines = [];
  const bodies = [...doc.getElementsByTagName("body")];
  const walk = (element, isBody = false) => {
    for (const child of element.children) {
      const tag = child.tagName.toLowerCase();
      if (tag === "title") {
        if (isBody) continue;
        const value = child.textContent.replace(/\s+/g, " ").trim();
        if (value) lines.push(`# ${value}`);
      } else if (["p", "subtitle", "v", "text-author"].includes(tag)) {
        const value = child.textContent.replace(/\s+/g, " ").trim();
        if (value) lines.push(value);
      } else if (["section", "epigraph", "cite", "poem", "stanza", "annotation"].includes(tag)) {
        walk(child);
      }
    }
  };
  bodies.forEach(body => walk(body, true));
  if (!lines.length) throw new Error("没有在这份 FB2 里找到正文。");
  return lines.join("\n\n");
}

async function docxToText(buffer) {
  if (!window.JSZip) throw new Error("DOCX 解析组件未能加载，请检查网络后刷新页面。");
  let zip;
  try { zip = await window.JSZip.loadAsync(buffer); }
  catch { throw new Error("这份 DOCX 文件无法解压，文件可能已损坏。"); }
  const entry = zip.file("word/document.xml");
  if (!entry) throw new Error("这份 DOCX 缺少正文（word/document.xml）。");
  const xml = await entry.async("string");
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  if (doc.querySelector("parsererror")) throw new Error("DOCX 正文解析失败，文件可能已损坏。");
  const ns = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
  const lines = [];
  for (const paragraph of [...doc.getElementsByTagNameNS(ns, "p")]) {
    const styleNode = paragraph.getElementsByTagNameNS(ns, "pStyle")[0];
    const style = styleNode ? (styleNode.getAttributeNS(ns, "val") || styleNode.getAttribute("w:val") || "") : "";
    let text = "";
    for (const node of paragraph.getElementsByTagNameNS(ns, "t")) text += node.textContent;
    text = text.replace(/\s+/g, " ").trim();
    if (!text) continue;
    lines.push(/^(Heading[1-3]|Title)$/i.test(style) ? `# ${text}` : text);
  }
  if (!lines.length) throw new Error("这份 DOCX 里没有可阅读的文字。");
  return lines.join("\n\n");
}

async function parseToText(format, buffer) {
  if (format === "TXT" || format === "MD") return decodeTextBuffer(buffer);
  if (format === "HTML") return htmlToText(decodeTextBuffer(buffer));
  if (format === "RTF") return rtfToText(new Uint8Array(buffer));
  if (format === "FB2") return fb2ToText(decodeTextBuffer(buffer));
  if (format === "DOCX") return docxToText(buffer);
  return decodeTextBuffer(buffer);
}

function textToChapters(text, title) {
  const normalized = String(text || "").replace(/\r\n?/g, "\n").trim();
  if (!normalized) return [{ title: "空白书页", paragraphs: ["这个文件没有可显示的内容。"] }];
  const lines = normalized.split("\n");
  const headingPattern = /^(?:第[零〇一二三四五六七八九十百千万\d]+[章节卷部篇回集][^\n]{0,45}|(?:Chapter|CHAPTER)\s+\d+[^\n]{0,45}|#{1,3}\s+.+)$/;
  const sections = [];
  let current = { title: "前言", lines: [] };
  lines.forEach(line => {
    const trimmed = line.trim();
    if (headingPattern.test(trimmed)) {
      const title = trimmed.replace(/^#{1,3}\s+/, "");
      if (current.lines.join("").trim()) {
        sections.push(current);
        current = { title, lines: [] };
      } else {
        current.title = current.title === "前言" ? title : `${current.title} · ${title}`;
      }
    } else current.lines.push(line);
  });
  sections.push(current);
  const meaningful = sections.filter(section => section.lines.join("").trim());
  const source = meaningful.length > 1 || meaningful[0]?.title !== "前言" ? meaningful : [{ title, lines }];
  const chapters = source.map(section => ({
    title: section.title,
    paragraphs: section.lines.join("\n").trim().split(/\n{2,}/).map(part => part.trim()).filter(Boolean)
  }));
  return chapters.length ? chapters : [{ title, paragraphs: [normalized] }];
}

function setReaderMode(mode) {
  readerState.type = mode;
  readerState.ready = false;
  const reader = $("#reader");
  reader.dataset.readerType = mode;
  $("#static-reader").hidden = mode !== "static";
  $("#epub-reader").hidden = mode !== "epub";
  $("#pdf-reader").hidden = mode !== "pdf";
}

function showReaderLoading(show) { $("#reader-loading").hidden = !show; }

function showReaderError(message) {
  showReaderLoading(false);
  $("#reader-error-message").textContent = message;
  $("#reader-error").hidden = false;
}

function currentBookmarkKey() {
  const book = readerState.book;
  if (!book) return "";
  let location = readerState.page;
  if (readerState.type === "epub") location = readerState.cfi || 0;
  else if (readerState.type === "pdf") location = readerState.pdfPage || 1;
  else location = `${readerState.page}-${staticChapterForPage(readerState.page)}`;
  return `${book.bookId}::${location || 0}`;
}

function updateBookmarkButton() {
  const active = state.bookmarks.includes(currentBookmarkKey());
  const button = $("#reader-bookmark");
  button.setAttribute("aria-pressed", String(active));
  button.setAttribute("aria-label", active ? "移除当前页书签" : "添加当前页书签");
}

function toggleBookmark() {
  if (!readerState.book) return;
  const key = currentBookmarkKey();
  const exists = state.bookmarks.includes(key);
  state.bookmarks = exists ? state.bookmarks.filter(item => item !== key) : [...state.bookmarks, key];
  writeJSON(STORAGE.bookmarks, state.bookmarks);
  queueSync();
  updateBookmarkButton();
  toast(exists ? "已移除这一页的书签" : "已为这一页添加书签");
}

function saveCurrentBook(immediate = false) {
  const book = readerState.book;
  if (!book) return;
  clearTimeout(readerState.saveTimer);
  const saveState = $("#reader-save-state");
  saveState.classList.add("saving");
  saveState.innerHTML = "<i></i> 正在保存";
  const save = async () => {
    try {
      state.progress[book.bookId] = {
        ...(state.progress[book.bookId] || {}),
        progress: book.progress || 0,
        location: JSON.stringify(book.location || {}),
        favorite: 0
      };
      queueSync();
      saveState.classList.remove("saving");
      saveState.innerHTML = "<i></i> 进度已保存";
    } catch {
      saveState.innerHTML = "<i></i> 仅本次会话保存";
    }
  };
  if (immediate) save();
  else readerState.saveTimer = setTimeout(save, 450);
}

function updateReaderProgress(progress, locationLabel, countLabel) {
  const value = Math.max(0, Math.min(100, Math.round(progress || 0)));
  if (readerState.book) readerState.book.progress = value;
  $("#toc-progress-value").textContent = `${value}%`;
  $("#toc-progress-bar").style.width = `${value}%`;
  if (locationLabel !== undefined) $("#reader-location-label").textContent = locationLabel;
  if (countLabel !== undefined) $("#reader-page-count").textContent = countLabel;
  $("#reader-progress-range").value = value;
  updateBookmarkButton();
}

/* ----- 静态排版：按书页分栏，支持单页 / 双页 ----- */

function buildStaticFlow() {
  const flow = $("#static-flow");
  flow.innerHTML = readerState.chapters.map((chapter, index) => {
    const heading = `<h2 class="chapter-heading">${escapeHTML(chapter.title || readerState.book?.title || "")}</h2>`;
    const body = chapter.paragraphs.map(text => {
      if (text.startsWith("> ")) return `<blockquote>${escapeHTML(text.slice(2)).replace(/\n/g, "<br>")}</blockquote>`;
      return `<p>${escapeHTML(text).replace(/\n/g, "<br>")}</p>`;
    }).join("");
    return `<section class="chapter-section" data-chapter-index="${index}">${heading}${body}</section>`;
  }).join("") + `<p class="book-ending">· 全书完 ·</p>`;
  flow.style.transform = "translateX(0px)";
}

function buildStaticToc() {
  $("#toc-list").innerHTML = readerState.chapters.map((chapter, index) =>
    `<button type="button" data-chapter="${index}"><span>${String(index + 1).padStart(2, "0")}</span>${escapeHTML(chapter.title)}</button>`
  ).join("");
}

function staticChapterForPage(page) {
  let chapterIndex = 0;
  for (let i = 0; i < readerState.chapterStarts.length; i++) {
    if (readerState.chapterStarts[i] <= page) chapterIndex = i;
    else break;
  }
  return chapterIndex;
}

/* ----- 书页尺寸：固定 16:9，按舞台可用空间等比缩放 ----- */

function fitReaderPaper() {
  const reader = $("#reader");
  const stage = $("#reader-stage");
  const paper = $("#reader-paper");
  if (!reader || reader.hidden || !stage || !paper) return;
  const styles = getComputedStyle(stage);
  const padX = (parseFloat(styles.paddingLeft) || 0) + (parseFloat(styles.paddingRight) || 0);
  const padY = (parseFloat(styles.paddingTop) || 0) + (parseFloat(styles.paddingBottom) || 0);
  const availableWidth = Math.max(240, stage.clientWidth - padX);
  const availableHeight = Math.max(140, stage.clientHeight - padY);
  const width = Math.floor(Math.min(availableWidth, availableHeight * 16 / 9));
  const height = Math.max(120, Math.floor(width * 9 / 16));
  paper.style.width = `${width}px`;
  paper.style.height = `${height}px`;
  readerState.paperWidth = width;
  readerState.paperHeight = height;
}

function layoutStatic(positioning = "percent", savedLocation = null) {
  if (readerState.type !== "static" || !readerState.ready) return;
  const readerEl = $("#reader");
  const flow = $("#static-flow");
  const viewport = $("#static-viewport");
  if (!viewport || !viewport.clientWidth || !viewport.clientHeight) return;
  const oldPages = readerState.pages || 1;
  const oldPercent = oldPages > 1 ? (readerState.page - 1) / (oldPages - 1) : 0;

  const width = Math.max(120, viewport.clientWidth);
  const height = Math.max(120, viewport.clientHeight);
  const double = readerEl.classList.contains("spread-double");
  const fontSize = Number(state.settings.fontSize) || 14;
  // 单页 16:9 时按宽度自动排成 1-2 栏，双页时左右各一栏
  const idealColumn = Math.max(290, fontSize * 27);
  let cols = 1;
  let gap = 0;
  if (double) { cols = 2; gap = 46; }
  else if (width >= idealColumn * 2 + 40) { cols = 2; gap = 38; }
  const pageWidth = (width - gap * (cols - 1)) / cols;

  flow.style.transform = "none";
  flow.style.columnWidth = `${pageWidth}px`;
  flow.style.columnGap = `${gap}px`;
  flow.style.width = `${width}px`;
  flow.style.height = `${height}px`;
  flow.style.columnFill = "auto";

  // 读取布局尺寸以触发回流
  const scrollWidth = flow.scrollWidth;
  const totalCols = Math.max(1, Math.round((scrollWidth + gap) / (pageWidth + gap)));
  const pages = Math.max(1, Math.ceil(totalCols / cols));

  const flowRect = flow.getBoundingClientRect();
  const chapterStarts = [...flow.querySelectorAll(".chapter-section")].map(section => {
    const rect = section.getBoundingClientRect();
    const col = Math.max(0, Math.round((rect.left - flowRect.left) / (pageWidth + gap)));
    return Math.min(pages, Math.floor(col / cols) + 1);
  });

  Object.assign(readerState, { pages, pageWidth, colGap: gap, cols, totalCols, chapterStarts });

  let targetPage = 1;
  if (positioning === "saved" && savedLocation) {
    if (Number.isFinite(Number(savedLocation.percent))) targetPage = Math.round(Number(savedLocation.percent) * (pages - 1)) + 1;
    else if (Number.isFinite(Number(savedLocation.chapter))) targetPage = chapterStarts[Number(savedLocation.chapter)] || 1;
    else if (Number.isFinite(Number(savedLocation.page))) targetPage = Number(savedLocation.page);
  } else if (positioning === "percent") {
    targetPage = Math.round(oldPercent * (pages - 1)) + 1;
  }
  renderStaticSpread(targetPage, false);
}

function renderStaticSpread(page, shouldSave = true) {
  if (readerState.type !== "static" || !readerState.book) return;
  const pages = readerState.pages;
  const target = Math.max(1, Math.min(pages, page));
  readerState.page = target;

  const step = readerState.cols * (readerState.pageWidth + readerState.colGap);
  $("#static-flow").style.transform = `translateX(${-((target - 1) * step)}px)`;

  const chapterIndex = staticChapterForPage(target);
  const chapter = readerState.chapters[chapterIndex] || { title: readerState.book.title };
  const book = readerState.book;
  const spreadDouble = $("#reader").classList.contains("spread-double");
  const firstNum = spreadDouble ? (target - 1) * 2 + 1 : target;
  const secondNum = firstNum + 1;
  const progress = pages <= 1 ? 100 : (target - 1) / (pages - 1) * 100;

  $("#page-meta-left").textContent = book.title;
  $("#page-meta-right").textContent = chapter.title || "";
  $("#page-num-left").textContent = pages > 1 ? String(firstNum) : "";
  $("#page-num-right").textContent = spreadDouble && pages > 1 ? String(secondNum) : "";

  book.location = { page: target, percent: progress / 100, chapter: chapterIndex };
  $("#reader-prev").disabled = target <= 1;
  $("#reader-next").disabled = target >= pages;
  updateReaderProgress(progress, chapter.title || book.title, `${target} / ${pages}`);
  $$("[data-chapter]", $("#toc-list")).forEach((button, index) => button.classList.toggle("active", index === chapterIndex));
  if (shouldSave) saveCurrentBook();
  updateBookmarkButton();
}

/* ----- EPUB ----- */

function epubSpreadMode() {
  return state.settings.pageMode === "double" && window.innerWidth >= 720 ? "auto" : "none";
}

function buildEpubToc(navigation) {
  const toc = navigation?.toc || [];
  $("#toc-list").innerHTML = toc.length
    ? toc.map((item, index) => `<button type="button" data-epub-href="${escapeHTML(item.href)}" data-toc-index="${index}"><span>${String(index + 1).padStart(2, "0")}</span>${escapeHTML((item.label || "").trim())}</button>`).join("")
    : "<p class='settings-tip'>这本书没有提供目录，仍可使用底部按钮翻页。</p>";
}

function applyEpubTheme() {
  const rendition = readerState.rendition;
  if (!rendition) return;
  const colors = {
    paper: { bg: "#faf7ef", text: "#292e29" }, white: { bg: "#fffefb", text: "#252a26" },
    sepia: { bg: "#f0e3c9", text: "#433a2d" }, dark: { bg: "#202823", text: "#d8d9cf" }
  };
  const theme = colors[state.settings.theme] || colors.paper;
  rendition.themes.register("zbookshelf", {
    body: {
      background: `${theme.bg} !important`, color: `${theme.text} !important`, padding: "22px 30px !important",
      "font-family": '"Noto Serif SC", serif !important', "line-height": `${state.settings.lineHeight} !important`
    },
    p: { "font-size": `${state.settings.fontSize}px !important`, "line-height": `${state.settings.lineHeight} !important`, "letter-spacing": ".025em !important", "text-align": "justify !important" },
    a: { color: "inherit !important" }, img: { "max-width": "100% !important" }
  });
  rendition.themes.select("zbookshelf");
  rendition.themes.fontSize(`${state.settings.fontSize}px`);
}

function mountEpubRendition(cfi) {
  const epub = readerState.epubBook;
  if (!epub) return Promise.resolve();
  if (readerState.rendition) {
    try { readerState.rendition.destroy(); } catch { /* 旧渲染已销毁 */ }
    readerState.rendition = null;
  }
  $("#epub-reader").innerHTML = "";
  const session = readerState.session;
  const rendition = epub.renderTo("epub-reader", {
    width: "100%", height: "100%", flow: "paginated", layout: "reflowable", spread: epubSpreadMode()
  });
  readerState.rendition = rendition;
  applyEpubTheme();
  rendition.hooks.content.register(contents => {
    contents.document.addEventListener("keydown", event => {
      if (event.key === "ArrowRight") navigateReader(1);
      if (event.key === "ArrowLeft") navigateReader(-1);
    });
    // 双页模式下点击左半页 / 右半页翻页（iframe 可能比可视区域宽，需要换算成屏幕坐标）
    contents.document.addEventListener("click", event => {
      if ($("#reader").hidden || !$("#reader").classList.contains("spread-double")) return;
      if (event.target?.closest?.("a")) return;
      const selection = contents.window?.getSelection?.();
      if (selection && String(selection).trim()) return;
      let screenX = event.clientX;
      const frame = contents.window?.frameElement;
      const frameRect = frame?.getBoundingClientRect?.();
      if (frameRect) {
        const scale = frameRect.width / Math.max(1, contents.window.innerWidth || 1);
        screenX = frameRect.left + event.clientX * scale;
      }
      const stage = $("#reader-stage");
      const rect = stage.getBoundingClientRect();
      navigateReader(screenX < rect.left + rect.width / 2 ? -1 : 1);
    });
  });
  rendition.on("relocated", location => {
    if (session !== readerState.session || !readerState.book) return;
    readerState.cfi = location.start.cfi;
    const book = readerState.book;
    const currentEpub = readerState.epubBook;
    book.location = { cfi: readerState.cfi };
    let progress = 0;
    if (readerState.locationsReady) progress = currentEpub.locations.percentageFromCfi(readerState.cfi) * 100;
    else {
      const spineIndex = currentEpub.spine.spineItems.findIndex(item => item.href === location.start.href);
      const percentage = location.start.percentage || 0;
      progress = Math.max(0, (spineIndex + percentage) / Math.max(1, currentEpub.spine.spineItems.length) * 100);
    }
    const navItems = readerState.epubNav?.toc || [];
    const navIndex = navItems.findIndex(item => location.start.href.includes(item.href.split("#")[0]));
    const label = navIndex >= 0 ? (navItems[navIndex].label || "").trim() : (book.title || "自由阅读");
    $("#reader-prev").disabled = Boolean(location.atStart);
    $("#reader-next").disabled = Boolean(location.atEnd);
    updateReaderProgress(progress, label, `${Math.round(progress)}%`);
    $$("[data-toc-index]", $("#toc-list")).forEach(button => button.classList.toggle("active", Number(button.dataset.tocIndex) === navIndex));
    saveCurrentBook();
  });
  return rendition.display(cfi || undefined);
}

async function setupEpub(book, buffer, session) {
  if (!window.ePub) throw new Error("EPUB 阅读引擎未能加载，请检查网络后刷新页面。TXT 等其他格式不受影响。");
  setReaderMode("epub");
  if (session !== readerState.session) return;
  const epub = window.ePub(buffer);
  readerState.epubBook = epub;
  await epub.ready;
  if (session !== readerState.session) return;
  readerState.epubNav = await epub.loaded.navigation;
  buildEpubToc(readerState.epubNav);
  await mountEpubRendition(book.location?.cfi);
  if (session !== readerState.session) return;
  showReaderLoading(false);
  epub.locations.generate(900).then(() => {
    if (session !== readerState.session) return;
    readerState.locationsReady = true;
    if (readerState.cfi) {
      const progress = epub.locations.percentageFromCfi(readerState.cfi) * 100;
      book.progress = Math.round(progress);
      updateReaderProgress(progress, $("#reader-location-label").textContent, `${Math.round(progress)}%`);
    }
  }).catch(() => { /* 无法生成定位时保留章节级进度 */ });
}

/* ----- PDF ----- */

function buildPdfToc() {
  const total = readerState.pdfDoc.numPages;
  const groupSize = total > 100 ? 20 : total > 30 ? 10 : 1;
  const groups = [];
  for (let start = 1; start <= total; start += groupSize) groups.push({ start, end: Math.min(total, start + groupSize - 1) });
  readerState.pdfGroups = groups;
  $("#toc-list").innerHTML = groups.map(group =>
    `<button type="button" data-pdf-page="${group.start}"><span>${String(group.start).padStart(2, "0")}</span>${group.start === group.end ? `第 ${group.start} 页` : `第 ${group.start}–${group.end} 页`}</button>`
  ).join("");
}

async function renderPdfSpread(pageNumber, shouldSave = true) {
  const pdf = readerState.pdfDoc;
  if (!pdf || !readerState.book) return;
  const session = readerState.session;
  const target = Math.max(1, Math.min(pdf.numPages, pageNumber));
  if (readerState.renderTask?.cancel) readerState.renderTask.cancel();

  const double = $("#reader").classList.contains("spread-double");
  const pages = [target];
  if (double && target + 1 <= pdf.numPages) pages.push(target + 1);

  const wrap = $("#pdf-spread");
  const container = $("#pdf-reader");
  const availableWidth = Math.max(240, container.clientWidth - 48);
  const availableHeight = Math.max(260, container.clientHeight - 48);
  const gap = pages.length > 1 ? 18 : 0;
  const slotWidth = (availableWidth - gap * (pages.length - 1)) / pages.length;
  wrap.style.gap = `${gap}px`;
  wrap.innerHTML = pages.map(() => "<canvas></canvas>").join("");
  const canvases = [...wrap.children];
  const outputScale = Math.min(window.devicePixelRatio || 1, 2);

  try {
    for (let i = 0; i < pages.length; i++) {
      const page = await pdf.getPage(pages[i]);
      if (session !== readerState.session) return;
      const baseViewport = page.getViewport({ scale: 1 });
      const scale = Math.min(slotWidth / baseViewport.width, availableHeight / baseViewport.height, 2.6);
      const viewport = page.getViewport({ scale: scale * outputScale });
      const canvas = canvases[i];
      const context = canvas.getContext("2d", { alpha: false });
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      canvas.style.width = `${Math.floor(baseViewport.width * scale)}px`;
      canvas.style.height = `${Math.floor(baseViewport.height * scale)}px`;
      const task = page.render({ canvasContext: context, viewport });
      readerState.renderTask = task;
      try { await task.promise; }
      catch (error) { if (error?.name === "RenderingCancelledException") return; throw error; }
    }
  } catch (error) {
    if (error?.name === "RenderingCancelledException") return;
    throw error;
  }
  if (session !== readerState.session) return;

  readerState.pdfPage = target;
  readerState.book.location = { page: target };
  const progress = pdf.numPages <= 1 ? 100 : (target - 1) / (pdf.numPages - 1) * 100;
  const endPage = pages[pages.length - 1];
  $("#reader-prev").disabled = target <= 1;
  $("#reader-next").disabled = endPage >= pdf.numPages;
  updateReaderProgress(progress, `第 ${target} 页`, pages.length > 1 ? `${target}–${endPage} / ${pdf.numPages}` : `${target} / ${pdf.numPages}`);
  $$("[data-pdf-page]", $("#toc-list")).forEach(button => {
    const group = (readerState.pdfGroups || []).find(item => item.start === Number(button.dataset.pdfPage));
    button.classList.toggle("active", Boolean(group) && target >= group.start && target <= group.end);
  });
  showReaderLoading(false);
  if (shouldSave) saveCurrentBook();
}

async function setupPdf(book, buffer, session) {
  if (!window.pdfjsLib) throw new Error("PDF 阅读引擎未能加载，请检查网络后刷新页面。TXT 等其他格式不受影响。");
  setReaderMode("pdf");
  window.pdfjsLib.GlobalWorkerOptions.workerSrc = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
  if (session !== readerState.session) return;
  const pdf = await window.pdfjsLib.getDocument({ data: buffer }).promise;
  if (session !== readerState.session) { pdf.destroy(); return; }
  readerState.pdfDoc = pdf;
  readerState.pdfPage = Math.max(1, Math.min(pdf.numPages, book.location?.page || 1));
  buildPdfToc();
  await renderPdfSpread(readerState.pdfPage, false);
}

/* ----- 阅读设置（阅读器浮层与个人中心共用同一套控件） ----- */

function settingsMarkup(showClose) {
  const settings = state.settings;
  return `<div class="settings-heading"><h2>阅读设置</h2>${showClose ? `<button type="button" class="icon-button" data-settings-close aria-label="关闭设置"><svg><use href="#i-close"/></svg></button>` : ""}</div>
    <div class="setting-group"><label>版式</label><div class="segmented" role="group" aria-label="单页或双页">
      <button type="button" data-page-mode="single">单页</button><button type="button" data-page-mode="double">双页</button>
    </div></div>
    <div class="setting-group"><label>正文字号</label><div class="font-stepper">
      <button type="button" data-font-step="-1" aria-label="减小字号"><svg><use href="#i-minus"/></svg></button>
      <output data-font-value>${settings.fontSize}</output>
      <button type="button" data-font-step="1" aria-label="增大字号"><svg><use href="#i-plus"/></svg></button>
    </div></div>
    <div class="setting-group"><label>背景色</label><div class="theme-options">
      <button type="button" data-theme-choice="paper" class="theme-paper"><i></i>纸色</button>
      <button type="button" data-theme-choice="white" class="theme-white"><i></i>纯白</button>
      <button type="button" data-theme-choice="sepia" class="theme-sepia"><i></i>暖黄</button>
      <button type="button" data-theme-choice="dark" class="theme-dark"><i></i>夜间</button>
    </div></div>
    <div class="setting-group"><label>行距</label><select data-line-height>
      <option value="1.7">紧凑</option><option value="1.95">舒适</option><option value="2.2">宽松</option>
    </select></div>
    ${showClose ? `<p class="settings-tip">小提示：双页模式下可点击左半页 / 右半页翻页，键盘 ← → 也可以翻页，按 Esc 返回书房。</p>` : ""}`;
}

function setTocCollapsed(collapsed) {
  $("#reader-toc").classList.toggle("collapsed", collapsed);
  $("#toc-toggle").setAttribute("aria-pressed", String(!collapsed));
}

function refreshReaderAfterSettings(options = {}) {
  if (!readerState.book || $("#reader").hidden) return;
  fitReaderPaper();
  if (readerState.type === "static") {
    if (readerState.ready) layoutStatic("percent");
  } else if (readerState.type === "pdf" && readerState.pdfDoc) {
    renderPdfSpread(readerState.pdfPage, false).catch(error => showReaderError(error.message));
  } else if (readerState.type === "epub" && readerState.epubBook) {
    if (options.spreadChanged) mountEpubRendition(readerState.cfi).catch(() => {});
    else {
      applyEpubTheme();
      setTimeout(() => { try { readerState.rendition?.resize(); } catch { /* 忽略 */ } }, 40);
    }
  }
}

function applyReaderSettings(options = {}) {
  const settings = state.settings;
  settings.fontSize = Math.max(12, Math.min(30, Number(settings.fontSize) || 14));
  if (!["paper", "white", "sepia", "dark"].includes(settings.theme)) settings.theme = "paper";
  settings.lineHeight = String(settings.lineHeight || "1.95");
  if (!["single", "double"].includes(settings.pageMode)) settings.pageMode = "double";

  const reader = $("#reader");
  const wasDouble = reader.classList.contains("spread-double");
  const canDouble = settings.pageMode === "double" && window.innerWidth >= 720;
  reader.dataset.readerTheme = settings.theme;
  reader.style.setProperty("--reader-font-size", `${settings.fontSize}px`);
  reader.style.setProperty("--reader-line-height", settings.lineHeight);
  reader.classList.toggle("spread-double", canDouble);

  $$("[data-font-value]").forEach(element => element.textContent = settings.fontSize);
  $$("button[data-font-step='-1']").forEach(element => element.disabled = settings.fontSize <= 12);
  $$("button[data-font-step='1']").forEach(element => element.disabled = settings.fontSize >= 30);
  $$("button[data-theme-choice]").forEach(element => element.classList.toggle("active", element.dataset.themeChoice === settings.theme));
  $$("button[data-page-mode]").forEach(element => element.classList.toggle("active", element.dataset.pageMode === settings.pageMode));
  $$("[data-line-height]").forEach(element => element.value = settings.lineHeight);
  writeJSON(STORAGE.settings, settings);

  if (!options.silent) refreshReaderAfterSettings({ spreadChanged: wasDouble !== canDouble });
}

function toggleReaderSettings(force) {
  const panel = $("#reader-settings");
  panel.hidden = typeof force === "boolean" ? !force : !panel.hidden;
  $("#reader-settings-toggle").setAttribute("aria-pressed", String(!panel.hidden));
}

let readerFullscreenRequested = false;

function isReaderFullscreen() {
  return Boolean(document.fullscreenElement) || $("#reader").classList.contains("pseudo-fullscreen");
}

function updateFullscreenButton() {
  const button = $("#reader-fullscreen");
  if (!button) return;
  const active = isReaderFullscreen();
  const use = button.querySelector("use");
  if (use) use.setAttribute("href", active ? "#i-compress" : "#i-expand");
  const label = button.querySelector("span");
  if (label) label.textContent = active ? "退出全屏" : "全屏";
  button.setAttribute("aria-label", active ? "退出全屏" : "进入全屏");
  button.setAttribute("aria-pressed", String(active));
}

async function enterReaderFullscreen() {
  if (isReaderFullscreen()) { updateFullscreenButton(); return; }
  const target = document.documentElement;
  if (target.requestFullscreen) {
    try {
      await target.requestFullscreen({ navigationUI: "hide" });
      readerFullscreenRequested = true;
      updateFullscreenButton();
      return;
    } catch { /* Safari / iPad 不支持元素全屏时改用沉浸模式 */ }
  }
  $("#reader").classList.add("pseudo-fullscreen");
  updateFullscreenButton();
}

async function exitReaderFullscreen() {
  $("#reader").classList.remove("pseudo-fullscreen");
  if (document.fullscreenElement) {
    readerFullscreenRequested = false;
    try { await document.exitFullscreen(); } catch { /* 忽略 */ }
  }
  updateFullscreenButton();
}

function toggleReaderFullscreen() {
  if (isReaderFullscreen()) return exitReaderFullscreen();
  return enterReaderFullscreen();
}

async function openReader(id) {
  const book = findShelfBook(id);
  if (!book) { toast("这本书不在本机书架上，请先加入书架", "error"); return; }
  closeContextMenu();
  closeSidebar();
  cleanupReader();
  const session = ++readerState.session;
  readerState.book = book;
  state.lastRead[lastReadKey(book.bookId)] = Date.now();
  writeJSON(STORAGE.lastRead, state.lastRead);
  $("#reader").hidden = false;
  $("#reader-error").hidden = true;
  document.body.classList.add("reader-open");
  enterReaderFullscreen();
  $("#toc-cover").innerHTML = coverMarkup(book);
  toggleReaderSettings(false);
  // 默认沉浸式全屏阅读：目录收起，书页占满整个舞台
  setTocCollapsed(true);
  $("#toc-list").innerHTML = "";
  $("#page-meta-left").textContent = book.title;
  $("#page-meta-right").textContent = "";
  $("#page-num-left").textContent = "";
  $("#page-num-right").textContent = "";
  showReaderLoading(true);
  applyReaderSettings({ silent: true });
  fitReaderPaper();
  try {
    const buffer = await loadBookBuffer(book);
    if (session !== readerState.session) return;
    if (document.fonts?.ready) { try { await document.fonts.ready; } catch { /* 字体加载失败不阻塞阅读 */ } }
    if (session !== readerState.session) return;
    if (TEXT_FORMATS.includes(book.format)) {
      const text = await parseToText(book.format, buffer);
      if (session !== readerState.session) return;
      readerState.chapters = textToChapters(text, book.title);
      readerState.pages = 1;
      readerState.page = 1;
      setReaderMode("static");
      buildStaticFlow();
      buildStaticToc();
      readerState.ready = true;
      layoutStatic("saved", book.location || null);
      showReaderLoading(false);
    } else if (book.format === "EPUB") await setupEpub(book, buffer, session);
    else if (book.format === "PDF") await setupPdf(book, buffer, session);
    else throw new Error("暂不支持这种图书格式。");
    if (session !== readerState.session) return;
    saveCurrentBook();
    $("#reader-stage").focus({ preventScroll: true });
  } catch (error) {
    if (session === readerState.session) showReaderError(error.message || "文件可能已损坏，或格式不受支持。你可以尝试另一本书。");
  }
}

function cleanupReader() {
  clearTimeout(readerState.saveTimer);
  try { readerState.rendition?.destroy(); } catch { /* 阅读器已销毁 */ }
  try { readerState.epubBook?.destroy(); } catch { /* 书籍已关闭 */ }
  try { readerState.pdfDoc?.destroy(); } catch { /* PDF 已关闭 */ }
  readerState.rendition = null;
  readerState.epubBook = null;
  readerState.epubNav = null;
  readerState.pdfDoc = null;
  readerState.pdfGroups = null;
  readerState.renderTask = null;
  readerState.cfi = null;
  readerState.locationsReady = false;
  readerState.chapters = [];
  readerState.chapterStarts = [];
  readerState.ready = false;
  $("#epub-reader").innerHTML = "";
  $("#static-flow").innerHTML = "";
  $("#pdf-spread").innerHTML = "";
}

function closeReader() {
  if ($("#reader").hidden) return;
  saveCurrentBook(true);
  readerState.session++;
  cleanupReader();
  readerState.book = null;
  $("#reader").hidden = true;
  document.body.classList.remove("reader-open");
  exitReaderFullscreen();
  renderAll();
}

function navigateReader(direction) {
  if (!readerState.book || !$("#reader-error").hidden) return;
  if (readerState.type === "static") renderStaticSpread(readerState.page + direction);
  else if (readerState.type === "pdf") {
    const step = $("#reader").classList.contains("spread-double") ? 2 : 1;
    renderPdfSpread(readerState.pdfPage + direction * step).catch(error => showReaderError(error.message));
  } else if (readerState.rendition) {
    const action = direction > 0 ? readerState.rendition.next() : readerState.rendition.prev();
    action?.catch?.(() => {});
  }
}

function handleReaderPaperClick(event) {
  if ($("#reader").hidden || !readerState.book) return;
  if (!$("#reader-loading").hidden) return;
  if (!$("#reader").classList.contains("spread-double")) return;
  if (event.target.closest("a,button,input,select,textarea,label")) return;
  const selection = window.getSelection?.();
  if (selection && String(selection).trim()) return;
  const stage = $("#reader-stage");
  if (!stage) return;
  const rect = stage.getBoundingClientRect();
  if (!rect.width) return;
  const x = event.clientX - rect.left;
  navigateReader(x < rect.width / 2 ? -1 : 1);
}

function seekReader(value) {
  if (!readerState.book) return;
  const percent = Math.max(0, Math.min(100, Number(value) || 0));
  if (readerState.type === "static") {
    renderStaticSpread(Math.round(percent / 100 * (readerState.pages - 1)) + 1);
  } else if (readerState.type === "pdf" && readerState.pdfDoc) {
    const page = Math.round(percent / 100 * (readerState.pdfDoc.numPages - 1)) + 1;
    renderPdfSpread(page).catch(error => showReaderError(error.message));
  } else if (readerState.epubBook && readerState.locationsReady) {
    const cfi = readerState.epubBook.locations.cfiFromPercentage(percent / 100);
    if (cfi) readerState.rendition?.display(cfi);
  } else toast("EPUB 正在建立页码索引，请稍候");
}

/* ---------- 事件 ---------- */

  function bindEvents() {
    $("#sidebar .brand")?.addEventListener("click", event => { event.preventDefault(); setView("library"); });
    $$("[data-view]").forEach(button => button.addEventListener("click", () => setView(button.dataset.view)));

    $("#library-filters").addEventListener("click", event => {
      const button = event.target.closest("[data-filter]");
      if (!button) return;
      state.filters.library = button.dataset.filter;
      renderLibrary();
    });
    $("#shelf-filters").addEventListener("click", event => {
      const button = event.target.closest("[data-filter]");
      if (!button) return;
      state.filters.shelf = button.dataset.filter;
      renderShelf();
    });

    $("#sort-books").addEventListener("change", event => { state.sort.library = event.target.value; renderLibrary(); });
    $("#shelf-sort").addEventListener("change", event => { state.sort.shelf = event.target.value; renderShelf(); });

    $$("[data-layout]").forEach(button => button.addEventListener("click", () => {
      state.layout = button.dataset.layout;
      localStorage.setItem(STORAGE.layout, state.layout);
      renderAll();
    }));

    let searchTimer;
    $("#book-search").addEventListener("input", event => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        state.query = event.target.value.trim();
        renderAll();
      }, 120);
    });

    $("#my-submissions").addEventListener("click", event => {
      const button = event.target.closest("[data-dismiss]");
      if (!button) return;
      state.dismissed = [...new Set([...state.dismissed, button.dataset.dismiss])];
      writeJSON(STORAGE.dismissed, state.dismissed);
      renderSubmissions();
    });

    $("#library-grid").addEventListener("click", event => {
      const actionButton = event.target.closest("[data-action]");
      if (!actionButton) return;
      const card = actionButton.closest("[data-book-id]");
      if (!card) return;
      const id = card.dataset.bookId;
      if (actionButton.dataset.action === "add") {
        if (!inShelf(id)) downloadToShelf(id);
        return;
      }
      if (actionButton.dataset.action === "open") {
        if (inShelf(id)) openReader(id);
        else downloadToShelf(id);
      }
    });

    $("#shelf-grid").addEventListener("click", event => {
      const actionButton = event.target.closest("[data-action]");
      if (!actionButton) return;
      const card = actionButton.closest("[data-book-id]");
      if (!card) return;
      const id = card.dataset.bookId;
      if (actionButton.dataset.action === "read") openReader(id);
      if (actionButton.dataset.action === "menu") openContextMenu(id, actionButton);
    });

    $("#book-context-menu").addEventListener("click", event => {
      const button = event.target.closest("[data-action]");
      if (!button) return;
      const id = state.contextBookId;
      closeContextMenu();
      if (button.dataset.action === "read") openReader(id);
      if (button.dataset.action === "rename") openBookEditModal("shelf", id);
      if (button.dataset.action === "category") openCategoryModal(id);
      if (button.dataset.action === "remove") removeFromShelf(id);
    });
    document.addEventListener("click", event => {
      if (!event.target.closest("#book-context-menu") && !event.target.closest("[data-action='menu']")) closeContextMenu();
    });

    $("#mobile-menu").addEventListener("click", openSidebar);
    $("#sidebar-close").addEventListener("click", closeSidebar);
    $("#sidebar-scrim").addEventListener("click", closeSidebar);

    // 登录 / 注册
    $("#auth-form").addEventListener("submit", submitAuth);
    $$("[data-auth-mode]").forEach(button => button.addEventListener("click", () => setAuthMode(button.dataset.authMode)));

    // 个人中心
    $("#profile-card").addEventListener("click", () => openAccountModal("profile"));
    $("#account-close").addEventListener("click", () => $("#account-modal").close());
    $("#account-modal").addEventListener("click", event => { if (event.target === $("#account-modal")) $("#account-modal").close(); });
    $$("[data-account-tab]").forEach(button => button.addEventListener("click", () => setAccountTab(button.dataset.accountTab)));
    $("#username-form").addEventListener("submit", submitUsername);
    $("#password-form").addEventListener("submit", submitPassword);
    $("#account-logout").addEventListener("click", logout);
    $("#account-delete").addEventListener("click", deleteAccount);
    $("#account-modal").addEventListener("click", handleManageClick);

    // 修改图书信息弹窗
    $("#book-edit-form").addEventListener("submit", submitBookEdit);
    $("#book-edit-close").addEventListener("click", () => { $("#book-edit-modal").close(); state.editingBook = null; });
    $("#book-edit-modal").addEventListener("click", event => {
      if (event.target === $("#book-edit-modal")) { $("#book-edit-modal").close(); state.editingBook = null; }
    });

    // 主操作按钮（按视图/角色切换含义）
    $("#primary-upload").addEventListener("click", () => {
      if (state.view === "shelf") { openUpload("local"); return; }
      if (state.user?.role === "admin") openUpload("publish");
      else openUpload("submit");
    });
    $("#shelf-empty-upload").addEventListener("click", () => openUpload("local"));

    // 分类弹窗
    $("#category-form").addEventListener("submit", saveCategory);
    $("#category-close").addEventListener("click", () => $("#category-modal").close());
    $("#category-modal").addEventListener("click", event => { if (event.target === $("#category-modal")) $("#category-modal").close(); });

    // 上传弹窗
    $("#upload-close").addEventListener("click", closeUpload);
    $("#upload-modal").addEventListener("click", event => { if (event.target === $("#upload-modal")) closeUpload(); });
    $("#browse-file").addEventListener("click", () => $("#book-file").click());
    $("#browse-folder").addEventListener("click", () => $("#book-folder").click());
    $("#drop-zone").addEventListener("click", event => { if (!event.target.closest("button")) $("#book-file").click(); });
    $("#book-file").addEventListener("change", event => selectFiles(event.target.files));
    $("#book-folder").addEventListener("change", event => selectFiles(event.target.files));
    $("#batch-clear").addEventListener("click", resetUpload);
    $("#remove-file").addEventListener("click", resetUpload);
    $("#upload-form").addEventListener("submit", submitUpload);
    const syncBatchField = event => {
      const input = event.target.closest("[data-batch-field]");
      if (!input) return;
      const index = Number(input.dataset.index);
      const item = state.batchFiles[index];
      if (!item) return;
      item[input.dataset.batchField] = input.value;
      updateBatchSummary(index);
    };
    $("#batch-list").addEventListener("input", syncBatchField);
    $("#batch-list").addEventListener("change", syncBatchField);
    $("#batch-list").addEventListener("click", event => {
      const toggle = event.target.closest("[data-batch-toggle]");
      if (toggle) {
        const row = toggle.closest(".batch-item");
        const editor = row?.querySelector(".batch-item-editor");
        if (!row || !editor) return;
        editor.hidden = !editor.hidden;
        toggle.textContent = editor.hidden ? "编辑" : "收起";
        toggle.setAttribute("aria-expanded", String(!editor.hidden));
        return;
      }
      const remove = event.target.closest("[data-batch-remove]");
      if (remove) {
        state.batchFiles.splice(Number(remove.dataset.batchRemove), 1);
        if (!state.batchFiles.length) { resetUpload(); return; }
        renderBatchPanel(0);
        $("#confirm-upload span").textContent = uploadLabel();
      }
    });
    $("#batch-category").addEventListener("change", event => applyBatchField("category", event.target.value));
    $("#batch-author").addEventListener("input", event => applyBatchField("author", event.target.value));
    $("#batch-nationality").addEventListener("input", event => applyBatchField("nationality", event.target.value));
    $("#batch-translator").addEventListener("input", event => applyBatchField("translator", event.target.value));
    $("#batch-series").addEventListener("input", event => applyBatchField("series", event.target.value));
    ["dragenter", "dragover"].forEach(type => $("#drop-zone").addEventListener(type, event => {
      event.preventDefault();
      $("#drop-zone").classList.add("dragging");
    }));
    ["dragleave", "drop"].forEach(type => $("#drop-zone").addEventListener(type, event => {
      event.preventDefault();
      $("#drop-zone").classList.remove("dragging");
    }));
    $("#drop-zone").addEventListener("drop", async event => {
      const files = await filesFromDrop(event.dataTransfer);
      selectFiles(files);
    });

    // 管理面板
    $("#admin-refresh").addEventListener("click", loadAdminStats);
    $("#admin-migrate").addEventListener("click", migrateLegacyStorage);
    $("#admin-driver-list").addEventListener("click", event => {
      const card = event.target.closest("[data-storage-driver]");
      if (!card || card.disabled) return;
      if (card.classList.contains("active")) { toast("新书已经默认存入这里"); return; }
      switchStorageDriver(card.dataset.storageDriver);
    });
    $("#admin-pending-table").addEventListener("click", event => {
      const approve = event.target.closest("[data-approve]");
      const reject = event.target.closest("[data-reject]");
      if (approve) reviewSubmission(approve.dataset.approve, "approve");
      if (reject) {
        const row = reject.closest("tr");
        const title = row?.querySelector("td")?.textContent || "这本书";
        if (window.confirm(`确定拒绝《${title}》的申请吗？\n云端文件会被删除。`)) reviewSubmission(reject.dataset.reject, "reject");
      }
    });
    $("#admin-books-table").addEventListener("change", event => {
      const select = event.target.closest("[data-book-category]");
      if (select) changeLibraryCategory(select.dataset.bookCategory, select.value);
    });
    $("#admin-books-table").addEventListener("click", event => {
      const editButton = event.target.closest("[data-edit-book]");
      if (editButton) { openBookEditModal("library", editButton.dataset.editBook); return; }
      const deleteButton = event.target.closest("[data-delete-book]");
      if (deleteButton) deleteLibraryBook(deleteButton.dataset.deleteBook);
    });

    // 阅读器
    $("#reader-back").addEventListener("click", closeReader);
    $("#reader-error-back").addEventListener("click", closeReader);
    $("#reader-prev").addEventListener("click", () => navigateReader(-1));
    $("#reader-next").addEventListener("click", () => navigateReader(1));
    $("#reader-fullscreen").addEventListener("click", toggleReaderFullscreen);
    $("#reader-stage").addEventListener("click", handleReaderPaperClick);
    document.addEventListener("fullscreenchange", () => { if (!$("#reader").hidden) updateFullscreenButton(); });
    $("#reader-progress-range").addEventListener("change", event => seekReader(event.target.value));
    $("#toc-toggle").addEventListener("click", () => {
      setTocCollapsed(!$("#reader-toc").classList.contains("collapsed"));
    });
    $("#toc-list").addEventListener("click", event => {
      const staticButton = event.target.closest("[data-chapter]");
      const epubButton = event.target.closest("[data-epub-href]");
      const pdfButton = event.target.closest("[data-pdf-page]");
      if (staticButton) {
        const index = Number(staticButton.dataset.chapter);
        renderStaticSpread(readerState.chapterStarts[index] || 1);
      }
      if (epubButton && readerState.rendition) readerState.rendition.display(epubButton.dataset.epubHref);
      if (pdfButton) renderPdfSpread(Number(pdfButton.dataset.pdfPage)).catch(error => showReaderError(error.message));
      if ((staticButton || epubButton || pdfButton) && window.innerWidth <= 820) setTocCollapsed(true);
    });
    $("#reader-bookmark").addEventListener("click", toggleBookmark);
    $("#reader-settings-toggle").addEventListener("click", () => toggleReaderSettings());

    // 阅读设置控件（阅读器浮层与个人中心共用）
    document.addEventListener("click", event => {
      if (event.target.closest("[data-settings-close]")) { toggleReaderSettings(false); return; }
      const fontStep = event.target.closest("button[data-font-step]");
      if (fontStep) { state.settings.fontSize += Number(fontStep.dataset.fontStep); applyReaderSettings(); return; }
      const themeButton = event.target.closest("button[data-theme-choice]");
      if (themeButton) { state.settings.theme = themeButton.dataset.themeChoice; applyReaderSettings(); return; }
      const modeButton = event.target.closest("button[data-page-mode]");
      if (modeButton) { state.settings.pageMode = modeButton.dataset.pageMode; applyReaderSettings(); }
    });
    document.addEventListener("change", event => {
      const select = event.target.closest("[data-line-height]");
      if (select) { state.settings.lineHeight = select.value; applyReaderSettings(); }
    });

    document.addEventListener("keydown", event => {
      const typing = ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName);
      const dialogsOpen = ["#upload-modal", "#category-modal", "#account-modal", "#book-edit-modal"].some(selector => $(selector)?.open);
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        if (!$("#reader").hidden || dialogsOpen) return;
        $("#book-search").focus();
      }
      if (event.key === "/" && !typing && $("#reader").hidden && !dialogsOpen) {
        event.preventDefault();
        $("#book-search").focus();
      }
      if (event.key === "Escape") {
        closeContextMenu();
        closeSidebar();
        if (!$("#reader").hidden && !dialogsOpen) closeReader();
      }
      if (!$("#reader").hidden && !typing && $("#reader-settings").hidden && !dialogsOpen) {
        if (event.key === "ArrowRight") { event.preventDefault(); navigateReader(1); }
        if (event.key === "ArrowLeft") { event.preventDefault(); navigateReader(-1); }
      }
    });

    let resizeTimer;
    window.addEventListener("resize", () => {
      clearTimeout(resizeTimer);
      closeContextMenu();
      resizeTimer = setTimeout(() => applyReaderSettings(), 180);
    });

    // 目录展开 / 收起、旋转屏幕等导致舞台尺寸变化时重新计算 16:9 书页并重排
    if (window.ResizeObserver) {
      let observerTimer;
      new ResizeObserver(() => {
        clearTimeout(observerTimer);
        observerTimer = setTimeout(() => {
          if (!readerState.book || $("#reader").hidden) return;
          fitReaderPaper();
          if (readerState.type === "static" && readerState.ready) layoutStatic("percent");
          else if (readerState.type === "pdf" && readerState.pdfDoc) renderPdfSpread(readerState.pdfPage, false).catch(() => {});
          else if (readerState.type === "epub") { try { readerState.rendition?.resize(); } catch { /* 忽略 */ } }
        }, 180);
      }).observe($("#reader-stage"));
    }
  }

  async function init() {
    $("#reader-settings").innerHTML = settingsMarkup(true);
    $("#account-settings").innerHTML = settingsMarkup(false);
    applyReaderSettings({ silent: true });
    bindEvents();
    setAuthMode("login");
    try {
      const config = await fetch("/api/config", { credentials: "same-origin" }).then(r => r.json()).catch(() => ({ inviteRequired: false }));
      state.inviteRequired = Boolean(config.inviteRequired);
      setAuthMode("login");
    } catch { /* 配置拉取失败时按免邀请码处理 */ }
    try {
      const me = await api("/api/me");
      if (me.user) await enterApp(me.user);
      else showAuth();
    } catch {
      showAuth();
    }
  }

  init();
})();
