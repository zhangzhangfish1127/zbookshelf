(() => {
  "use strict";

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

  const CATEGORIES = ["文学小说", "诗歌散文", "历史人文", "社会科学", "科学技术", "艺术设计", "生活实用", "其他"];

  const STORAGE = {
    settings: "zbookshelf-reader-settings-v1",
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
    view: "library",
    filters: { library: "全部", shelf: "全部" },
    query: "",
    sort: { library: "added", shelf: "recent" },
    layout: localStorage.getItem(STORAGE.layout) || "grid",
    uploadMode: "publish",
    selectedFile: null,
    contextBookId: null,
    categoryKey: null,
    bookmarks: readJSON(STORAGE.bookmarks, []),
    settings: readJSON(STORAGE.settings, { fontSize: 19, theme: "paper", lineHeight: "1.95" })
  };

  const readerState = {
    book: null, type: "static", chapters: [], index: 0, page: 1, total: 1,
    epubBook: null, rendition: null, pdfDoc: null, cfi: null,
    locationsReady: false, session: 0, saveTimer: null, renderTask: null
  };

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

  /* ---------- 本机书架：IndexedDB ---------- */

  let dbPromise = null;

  function openDatabase() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      if (!window.indexedDB) return reject(new Error("当前浏览器不支持 IndexedDB，无法保存本机书架"));
      const request = indexedDB.open("zbookshelf-shelf", 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains("books")) request.result.createObjectStore("books", { keyPath: "key" });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error("无法打开本机书架"));
    });
    return dbPromise;
  }

  async function dbGetAll() {
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const request = db.transaction("books", "readonly").objectStore("books").getAll();
      request.onsuccess = () => resolve(request.result || []);
      request.onerror = () => reject(request.error);
    });
  }

  async function dbPut(record) {
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const request = db.transaction("books", "readwrite").objectStore("books").put(record);
      request.onsuccess = () => resolve(record);
      request.onerror = () => reject(request.error || new Error("写入本机书架失败"));
    });
  }

  async function dbDelete(key) {
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const request = db.transaction("books", "readwrite").objectStore("books").delete(key);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    });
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

  function coverMarkup(book) {
    const style = COVER_STYLES.includes(book.cover) ? book.cover : "upload";
    return `<div class="book-cover cover-${style}" aria-hidden="true">
      <span class="cover-kicker">ZBOOKSHELF · ${escapeHTML(book.format || "BOOK")}</span>
      <strong class="cover-title">${escapeHTML(book.title)}</strong>
      <i class="cover-art"></i>
      <span class="cover-author">${escapeHTML(book.author || "未知作者")}</span>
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
    const actionLabel = downloading ? "下载中…" : added ? "已在书架" : "加入书架";
    return `<article class="book-card" data-book-id="${escapeHTML(book.id)}" style="animation-delay:${Math.min(index * 45, 240)}ms">
      <button class="book-cover-button" data-action="open" aria-label="${added ? "阅读" : "下载"}《${escapeHTML(book.title)}》">
        ${coverMarkup(book)}${badge}
      </button>
      <div class="book-info">
        <h3 title="${escapeHTML(book.title)}">${escapeHTML(book.title)}</h3>
        <p>${escapeHTML(book.author)}</p>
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
        <p>${escapeHTML(book.author || "未知作者")}</p>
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
    renderLibrary();
    try {
      const res = await fetch(`/api/books/file?id=${encodeURIComponent(bookId)}`, { credentials: "same-origin" });
      if (!res.ok) {
        let message = `下载失败 (${res.status})`;
        try { const data = await res.json(); if (data?.error) message = data.error; } catch { /* 忽略 */ }
        throw new Error(message);
      }
      const blob = await res.blob();
      const record = {
        key: `${state.user.id}::${bookId}`,
        userId: state.user.id,
        bookId,
        title: book.title,
        author: book.author,
        category: book.category,
        format: book.format,
        cover: book.cover,
        quote: book.quote,
        sizeBytes: book.sizeBytes,
        source: "library",
        addedAt: Date.now(),
        file: blob
      };
      await dbPut(record);
      if (!inShelf(bookId)) state.shelf.unshift(record);
      applyProgress();
      toast(`《${book.title}》已加入书架`);
    } catch (error) {
      toast(error.message || "下载失败，请稍后重试", "error");
    } finally {
      state.downloading.delete(bookId);
      if (state.view === "library") renderLibrary();
      updateNav();
    }
  }

  async function removeFromShelf(bookId) {
    const book = findShelfBook(bookId);
    if (!book) return;
    if (!window.confirm(`确定把《${book.title}》移出书架吗？\n本机下载的文件会被删除，之后可在图书馆重新加入。`)) return;
    try {
      await dbDelete(book.key);
      state.shelf = state.shelf.filter(item => item.key !== book.key);
      renderAll();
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
      await dbPut(book);
      renderAll();
      toast(`已把《${book.title}》归到「${category}」`);
    } catch {
      toast("分类保存失败，可能是浏览器存储空间不足", "error");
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
    const isAdmin = user.role === "admin";
    $("#profile-name").textContent = user.username;
    $("#profile-role").textContent = isAdmin ? "ADMINISTRATOR" : "READER";
    $("#profile-avatar").textContent = (user.username[0] || "Z").toUpperCase();
    $$(".admin-only").forEach(element => element.hidden = !isAdmin);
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
          <td><button class="admin-delete" data-delete-book="${escapeHTML(book.id)}" title="删除图书"><svg><use href="#i-trash"/></svg></button></td>
        </tr>`).join("") : `<tr><td colspan="6" class="admin-empty">图书馆还没有上架的图书</td></tr>`) + "</tbody>";
    } catch (e) {
      toast(e.message || "管理数据加载失败", "error");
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
    } catch (error) {
      toast(error.message || "删除失败", "error");
    }
  }

  async function changeLibraryCategory(id, category) {
    try {
      await api("/api/library/category", { method: "POST", body: JSON.stringify({ id, category }) });
      const book = state.library.find(item => item.id === id);
      if (book) book.category = category;
      toast(`已把《${book?.title || "该书"}》归到「${category}」`);
    } catch (error) {
      toast(error.message || "分类修改失败", "error");
      loadAdminStats();
    }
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

  function resetUpload() {
    const copy = UPLOAD_COPY[state.uploadMode] || UPLOAD_COPY.publish;
    state.selectedFile = null;
    $("#upload-form").reset();
    $("#book-file").value = "";
    $("#drop-zone").hidden = false;
    $("#selected-file").hidden = true;
    $("#book-fields").hidden = true;
    $("#upload-error").hidden = true;
    $("#confirm-upload").disabled = true;
    $("#upload-progress-block").hidden = true;
    $("#upload-kicker").textContent = copy.kicker;
    $("#upload-title").textContent = copy.title;
    $("#upload-note").textContent = copy.note;
    $("#confirm-upload span").textContent = copy.button;
    $("#upload-category").innerHTML = CATEGORIES.map(category => `<option>${escapeHTML(category)}</option>`).join("");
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

  async function selectFile(file) {
    $("#upload-error").hidden = true;
    if (!file) return;
    const extension = file.name.split(".").pop().toLowerCase();
    if (!["epub", "pdf", "txt", "md"].includes(extension)) {
      uploadError("暂不支持这种格式。请选择 EPUB、PDF、TXT 或 Markdown 文件。");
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
    $("#upload-book-title").value = file.name.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ").trim();
    $("#upload-author").value = "";
    $("#confirm-upload").disabled = false;

    if (extension === "epub" && window.ePub) {
      let epub;
      try {
        const buffer = await file.arrayBuffer();
        if (state.selectedFile !== file) return;
        epub = window.ePub(buffer);
        const metadata = await epub.loaded.metadata;
        if (state.selectedFile !== file) return;
        if (metadata.title) $("#upload-book-title").value = metadata.title;
        if (metadata.creator) $("#upload-author").value = metadata.creator;
      } catch {
        uploadError("已读取文件名。EPUB 元数据暂时无法解析，你仍可手动填写并尝试阅读。");
      } finally { if (epub?.destroy) epub.destroy(); }
    }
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
    for (let attempt = 1; attempt <= 3; attempt++) {
      const res = await fetch(`/api/books/part?id=${encodeURIComponent(id)}&index=${index}`, {
        method: "POST", credentials: "same-origin",
        headers: { "Content-Type": "application/octet-stream" }, body: blob
      });
      if (res.ok) return;
      if (attempt === 3) {
        const data = await res.json().catch(() => null);
        throw new Error(data?.error || `分片 ${index + 1} 上传失败 (${res.status})`);
      }
      await new Promise(r => setTimeout(r, 800 * attempt));
    }
  }

  async function submitUpload(event) {
    event.preventDefault();
    const file = state.selectedFile;
    const title = $("#upload-book-title").value.trim();
    if (!file || !title) return;
    const mode = state.uploadMode;
    const extension = file.name.split(".").pop().toLowerCase();
    const format = extension === "md" ? "TXT" : extension.toUpperCase();
    const author = $("#upload-author").value.trim() || "未知作者";
    const category = $("#upload-category").value;
    const button = $("#confirm-upload");
    button.disabled = true;
    $("#upload-error").hidden = true;
    $("#confirm-upload span").textContent = mode === "local" ? "正在保存…" : "正在上传…";
    try {
      if (mode === "local") {
        const bookId = `local-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
        const record = {
          key: `${state.user.id}::${bookId}`,
          userId: state.user.id,
          bookId,
          title,
          author,
          category,
          format,
          cover: COVER_STYLES[Math.abs(hashString(title)) % COVER_STYLES.length],
          quote: "一本新放进书架的书，等待第一页被翻开。",
          sizeBytes: file.size,
          source: "local",
          addedAt: Date.now(),
          file
        };
        await dbPut(record);
        state.shelf.unshift(record);
        closeUpload();
        state.view = "shelf";
        state.filters.shelf = "全部";
        renderAll();
        toast(`《${title}》已放进你的书架`);
        return;
      }
      const init = await api("/api/books/init", {
        method: "POST",
        body: JSON.stringify({ title, sizeBytes: file.size, format })
      });
      const chunkSize = init.partLimit;
      for (let i = 0; i < init.parts; i++) {
        const slice = file.slice(i * chunkSize, Math.min(file.size, (i + 1) * chunkSize));
        await uploadPart(init.id, i, slice);
        setUploadProgress(Math.min(file.size, (i + 1) * chunkSize), file.size,
          init.parts > 1 ? `正在上传分片 ${i + 1}/${init.parts}` : undefined);
      }
      setUploadProgress(file.size, file.size, "正在写入图书信息…");
      const result = await api("/api/books/finalize", {
        method: "POST",
        body: JSON.stringify({
          id: init.id, title, author, category, format,
          sizeBytes: file.size, parts: init.parts,
          cover: COVER_STYLES[Math.abs(hashString(title)) % COVER_STYLES.length],
          quote: "一本新放进书房的书，等待第一页被翻开。"
        })
      });
      await loadLibrary();
      closeUpload();
      setUploadProgress(0, 0);
      if (mode === "publish") {
        state.view = "library";
        state.filters.library = "全部";
        renderAll();
        if (state.view === "admin") loadAdminStats();
        toast(`《${title}》已上架到图书馆`);
      } else {
        state.view = "library";
        state.filters.library = "全部";
        renderAll();
        toast(result.status === "published" ? `《${title}》已上架到图书馆` : `《${title}》已提交，等待管理员审核`);
      }
    } catch (error) {
      uploadError(error.message || "上传失败，请稍后重试");
    } finally {
      button.disabled = false;
      $("#confirm-upload span").textContent = (UPLOAD_COPY[state.uploadMode] || UPLOAD_COPY.publish).button;
    }
  }

  /* ---------- 阅读器（TXT / EPUB / PDF） ---------- */

  function splitLongText(text, size = 1800) {
    const chunks = [];
    let current = "";
    text.split(/\n{2,}/).forEach(paragraph => {
      if ((current + "\n\n" + paragraph).length > size && current) {
        chunks.push(current.trim());
        current = paragraph;
      } else current += `${current ? "\n\n" : ""}${paragraph}`;
      while (current.length > size * 2) {
        chunks.push(current.slice(0, size));
        current = current.slice(size);
      }
    });
    if (current.trim()) chunks.push(current.trim());
    return chunks.length ? chunks : [""];
  }

  function textToChapters(text, title) {
    const normalized = text.replace(/\r\n?/g, "\n").trim();
    if (!normalized) return [{ title: "空白书页", paragraphs: ["这个文本文件没有可显示的内容。"] }];
    const lines = normalized.split("\n");
    const headingPattern = /^(?:第[零〇一二三四五六七八九十百千万\d]+[章节卷部篇][^\n]{0,45}|(?:Chapter|CHAPTER)\s+\d+[^\n]{0,45}|#{1,3}\s+.+)$/;
    const sections = [];
    let current = { title: "前言", lines: [] };
    lines.forEach(line => {
      const trimmed = line.trim();
      if (headingPattern.test(trimmed) && (current.lines.length || current.title === "前言")) {
        if (current.lines.join("").trim()) sections.push(current);
        current = { title: trimmed.replace(/^#{1,3}\s+/, ""), lines: [] };
      } else current.lines.push(line);
    });
    sections.push(current);
    const meaningful = sections.filter(section => section.lines.join("").trim());
    const source = meaningful.length > 1 || meaningful[0]?.title !== "前言" ? meaningful : [{ title, lines }];
    const chapters = [];
    source.forEach(section => {
      const content = section.lines.join("\n").trim();
      splitLongText(content).forEach((chunk, index, chunks) => {
        chapters.push({
          title: chunks.length > 1 ? `${section.title} · ${index + 1}` : section.title,
          paragraphs: chunk.split(/\n{2,}/).map(part => part.trim()).filter(Boolean)
        });
      });
    });
    return chapters.length ? chapters : [{ title, paragraphs: [normalized] }];
  }

  function setReaderMode(mode) {
    readerState.type = mode;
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
    const location = readerState.type === "epub" ? readerState.cfi : readerState.type === "pdf" ? readerState.page : readerState.index;
    return `${book.bookId}::${location || 0}`;
  }

  function updateBookmarkButton() {
    const active = state.bookmarks.includes(currentBookmarkKey());
    $("#reader-bookmark").setAttribute("aria-pressed", String(active));
    $("#reader-bookmark").setAttribute("aria-label", active ? "移除当前页书签" : "添加当前页书签");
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
    $("#reader-save-state").classList.add("saving");
    $("#reader-save-state").innerHTML = "<i></i> 正在保存";
    const save = async () => {
      try {
        state.progress[book.bookId] = {
          ...(state.progress[book.bookId] || {}),
          progress: book.progress || 0,
          location: JSON.stringify(book.location || {}),
          favorite: 0
        };
        queueSync();
        $("#reader-save-state").classList.remove("saving");
        $("#reader-save-state").innerHTML = "<i></i> 进度已保存";
      } catch {
        $("#reader-save-state").innerHTML = "<i></i> 仅本次会话保存";
      }
    };
    if (immediate) save();
    else readerState.saveTimer = setTimeout(save, 450);
  }

  function updateReaderProgress(progress, locationLabel, countLabel) {
    const value = Math.max(0, Math.min(100, Math.round(progress || 0)));
    readerState.book.progress = value;
    $("#toc-progress-value").textContent = `${value}%`;
    $("#toc-progress-bar").style.width = `${value}%`;
    $("#reader-location-label").textContent = locationLabel;
    $("#reader-page-count").textContent = countLabel;
    updateBookmarkButton();
  }

  function buildStaticToc() {
    $("#toc-list").innerHTML = readerState.chapters.map((chapter, index) => `<button data-chapter="${index}" class="${index === readerState.index ? "active" : ""}"><span>${String(index + 1).padStart(2, "0")}</span>${escapeHTML(chapter.title)}</button>`).join("");
  }

  function renderStaticChapter(index, shouldSave = true) {
    if (!readerState.chapters.length) return;
    readerState.index = Math.max(0, Math.min(readerState.chapters.length - 1, index));
    const chapter = readerState.chapters[readerState.index];
    const paragraphs = chapter.paragraphs.map(text => text.startsWith("> ")
      ? `<blockquote>${escapeHTML(text.slice(2))}</blockquote>`
      : `<p>${escapeHTML(text).replace(/\n/g, "<br>")}</p>`).join("");
    $("#static-reader").innerHTML = `<div class="reader-chapter-kicker">CHAPTER ${String(readerState.index + 1).padStart(2, "0")} / ${escapeHTML(readerState.book.category)}</div><h1>${escapeHTML(chapter.title)}</h1>${paragraphs}<div class="reader-endmark">ZBOOKSHELF</div>`;
    $("#static-reader").scrollTop = 0;
    readerState.total = readerState.chapters.length;
    const progress = readerState.total <= 1 ? 100 : readerState.index / (readerState.total - 1) * 100;
    readerState.book.location = { index: readerState.index };
    $("#reader-progress-range").min = 0;
    $("#reader-progress-range").max = readerState.total - 1;
    $("#reader-progress-range").value = readerState.index;
    $("#reader-prev").disabled = readerState.index === 0;
    $("#reader-next").disabled = readerState.index === readerState.total - 1;
    updateReaderProgress(progress, chapter.title, `${readerState.index + 1} / ${readerState.total}`);
    $$("[data-chapter]", $("#toc-list")).forEach((button, buttonIndex) => button.classList.toggle("active", buttonIndex === readerState.index));
    if (shouldSave) saveCurrentBook();
  }

  function buildEpubToc(navigation) {
    const toc = navigation?.toc || [];
    $("#toc-list").innerHTML = toc.length ? toc.map((item, index) => `<button data-epub-href="${escapeHTML(item.href)}" data-toc-index="${index}"><span>${String(index + 1).padStart(2, "0")}</span>${escapeHTML(item.label.trim())}</button>`).join("") : "<p class='settings-tip'>这本书没有提供目录，仍可使用底部按钮翻页。</p>";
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
      "body": { "background": `${theme.bg} !important`, "color": `${theme.text} !important`, "padding": "24px !important", "font-family": '"Noto Serif SC", serif !important', "line-height": `${state.settings.lineHeight} !important` },
      "p": { "font-size": `${state.settings.fontSize}px !important`, "line-height": `${state.settings.lineHeight} !important`, "letter-spacing": ".035em !important" },
      "a": { "color": "inherit !important" }, "img": { "max-width": "100% !important" }
    });
    rendition.themes.select("zbookshelf");
    rendition.themes.fontSize(`${state.settings.fontSize}px`);
  }

  async function setupEpub(book, buffer, session) {
    if (!window.ePub) throw new Error("EPUB 阅读引擎未能加载，请检查网络后刷新页面。TXT 阅读不受影响。");
    setReaderMode("epub");
    if (session !== readerState.session) return;
    const epub = window.ePub(buffer);
    readerState.epubBook = epub;
    await epub.ready;
    if (session !== readerState.session) return;
    const rendition = epub.renderTo("epub-reader", { width: "100%", height: "100%", spread: "none", flow: "paginated" });
    readerState.rendition = rendition;
    applyEpubTheme();
    const navigation = await epub.loaded.navigation;
    buildEpubToc(navigation);
    rendition.hooks.content.register(contents => {
      contents.document.addEventListener("keydown", event => {
        if (event.key === "ArrowRight") navigateReader(1);
        if (event.key === "ArrowLeft") navigateReader(-1);
      });
    });
    rendition.on("relocated", location => {
      if (session !== readerState.session) return;
      readerState.cfi = location.start.cfi;
      book.location = { cfi: readerState.cfi };
      let progress = 0;
      if (readerState.locationsReady) progress = epub.locations.percentageFromCfi(readerState.cfi) * 100;
      else {
        const spineIndex = epub.spine.spineItems.findIndex(item => item.href === location.start.href);
        const percentage = location.start.percentage || 0;
        progress = Math.max(0, (spineIndex + percentage) / Math.max(1, epub.spine.spineItems.length) * 100);
      }
      const navItems = navigation?.toc || [];
      const navIndex = navItems.findIndex(item => location.start.href.includes(item.href.split("#")[0]));
      const label = navIndex >= 0 ? navItems[navIndex].label.trim() : "自由阅读";
      $("#reader-progress-range").value = Math.round(progress);
      $("#reader-prev").disabled = Boolean(location.atStart);
      $("#reader-next").disabled = Boolean(location.atEnd);
      updateReaderProgress(progress, label, `${Math.round(progress)}%`);
      $$("[data-toc-index]").forEach(button => button.classList.toggle("active", Number(button.dataset.tocIndex) === navIndex));
      saveCurrentBook();
    });
    $("#reader-progress-range").min = 0;
    $("#reader-progress-range").max = 100;
    await rendition.display(book.location?.cfi || undefined);
    if (session !== readerState.session) return;
    showReaderLoading(false);
    epub.locations.generate(900).then(() => {
      if (session !== readerState.session) return;
      readerState.locationsReady = true;
      if (readerState.cfi) {
        const progress = epub.locations.percentageFromCfi(readerState.cfi) * 100;
        book.progress = Math.round(progress);
        $("#reader-progress-range").value = Math.round(progress);
        updateReaderProgress(progress, $("#reader-location-label").textContent, `${Math.round(progress)}%`);
      }
    }).catch(() => { /* 无法生成定位时仍保留章节级进度 */ });
  }

  function buildPdfToc() {
    const total = readerState.total;
    const groupSize = total > 100 ? 20 : total > 30 ? 10 : 1;
    const groups = [];
    for (let start = 1; start <= total; start += groupSize) groups.push({ start, end: Math.min(total, start + groupSize - 1) });
    $("#toc-list").innerHTML = groups.map(group => `<button data-pdf-page="${group.start}"><span>${String(group.start).padStart(2, "0")}</span>${group.start === group.end ? `第 ${group.start} 页` : `第 ${group.start}–${group.end} 页`}</button>`).join("");
  }

  async function renderPdfPage(pageNumber, shouldSave = true) {
    const pdf = readerState.pdfDoc;
    if (!pdf) return;
    const target = Math.max(1, Math.min(pdf.numPages, pageNumber));
    const session = readerState.session;
    if (readerState.renderTask?.cancel) readerState.renderTask.cancel();
    const page = await pdf.getPage(target);
    if (session !== readerState.session) return;
    const container = $("#pdf-reader");
    const baseViewport = page.getViewport({ scale: 1 });
    const availableWidth = Math.max(220, container.clientWidth - 48);
    const availableHeight = Math.max(300, container.clientHeight - 48);
    const scale = Math.min(availableWidth / baseViewport.width, availableHeight / baseViewport.height, 1.8);
    const outputScale = Math.min(window.devicePixelRatio || 1, 2);
    const viewport = page.getViewport({ scale: scale * outputScale });
    const canvas = $("#pdf-canvas");
    const context = canvas.getContext("2d", { alpha: false });
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    canvas.style.width = `${Math.floor(baseViewport.width * scale)}px`;
    canvas.style.height = `${Math.floor(baseViewport.height * scale)}px`;
    readerState.renderTask = page.render({ canvasContext: context, viewport });
    try { await readerState.renderTask.promise; }
    catch (error) { if (error?.name === "RenderingCancelledException") return; throw error; }
    if (session !== readerState.session) return;
    readerState.page = target;
    readerState.book.location = { page: target };
    const progress = pdf.numPages <= 1 ? 100 : (target - 1) / (pdf.numPages - 1) * 100;
    $("#reader-progress-range").value = target;
    $("#reader-prev").disabled = target <= 1;
    $("#reader-next").disabled = target >= pdf.numPages;
    updateReaderProgress(progress, `第 ${target} 页`, `${target} / ${pdf.numPages}`);
    $$("[data-pdf-page]").forEach(button => {
      const start = Number(button.dataset.pdfPage);
      const nextButton = button.nextElementSibling;
      const end = nextButton ? Number(nextButton.dataset.pdfPage) - 1 : pdf.numPages;
      button.classList.toggle("active", target >= start && target <= end);
    });
    showReaderLoading(false);
    if (shouldSave) saveCurrentBook();
  }

  async function setupPdf(book, buffer, session) {
    if (!window.pdfjsLib) throw new Error("PDF 阅读引擎未能加载，请检查网络后刷新页面。TXT 阅读不受影响。");
    setReaderMode("pdf");
    window.pdfjsLib.GlobalWorkerOptions.workerSrc = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
    if (session !== readerState.session) return;
    const pdf = await window.pdfjsLib.getDocument({ data: buffer }).promise;
    if (session !== readerState.session) { pdf.destroy(); return; }
    readerState.pdfDoc = pdf;
    readerState.total = pdf.numPages;
    readerState.page = Math.max(1, Math.min(pdf.numPages, book.location?.page || 1));
    $("#reader-progress-range").min = 1;
    $("#reader-progress-range").max = pdf.numPages;
    buildPdfToc();
    await renderPdfPage(readerState.page, false);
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
    $("#reader-book-title").textContent = book.title;
    $("#reader-book-author").textContent = book.author || "";
    $("#toc-cover").innerHTML = coverMarkup(book);
    $("#reader-settings").hidden = true;
    $("#reader-settings-toggle").setAttribute("aria-pressed", "false");
    const tocCollapsed = window.innerWidth <= 820;
    $("#reader-toc").classList.toggle("collapsed", tocCollapsed);
    $("#toc-toggle").setAttribute("aria-pressed", String(!tocCollapsed));
    $("#toc-list").innerHTML = "";
    showReaderLoading(true);
    applyReaderSettings();
    try {
      const buffer = await book.file.arrayBuffer();
      if (session !== readerState.session) return;
      if (["TXT", "MD"].includes(book.format)) {
        setReaderMode("static");
        const text = new TextDecoder().decode(buffer);
        readerState.chapters = textToChapters(text, book.title);
        readerState.index = Math.max(0, Math.min(readerState.chapters.length - 1, book.location?.index || 0));
        buildStaticToc();
        renderStaticChapter(readerState.index, false);
        showReaderLoading(false);
      }
      else if (book.format === "EPUB") await setupEpub(book, buffer, session);
      else if (book.format === "PDF") await setupPdf(book, buffer, session);
      else throw new Error("暂不支持这种图书格式。");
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
    readerState.pdfDoc = null;
    readerState.renderTask = null;
    readerState.cfi = null;
    readerState.locationsReady = false;
    readerState.chapters = [];
    $("#epub-reader").innerHTML = "";
    $("#static-reader").innerHTML = "";
  }

  function closeReader() {
    if ($("#reader").hidden) return;
    saveCurrentBook(true);
    readerState.session++;
    cleanupReader();
    readerState.book = null;
    $("#reader").hidden = true;
    document.body.classList.remove("reader-open");
    renderAll();
  }

  function navigateReader(direction) {
    if (!readerState.book || !$("#reader-error").hidden) return;
    if (readerState.type === "static") renderStaticChapter(readerState.index + direction);
    else if (readerState.type === "pdf") renderPdfPage(readerState.page + direction).catch(error => showReaderError(error.message));
    else if (readerState.rendition) {
      const action = direction > 0 ? readerState.rendition.next() : readerState.rendition.prev();
      action?.catch?.(() => {});
    }
  }

  function seekReader(value) {
    if (!readerState.book) return;
    if (readerState.type === "static") renderStaticChapter(Number(value));
    else if (readerState.type === "pdf") renderPdfPage(Number(value)).catch(error => showReaderError(error.message));
    else if (readerState.epubBook && readerState.locationsReady) {
      const cfi = readerState.epubBook.locations.cfiFromPercentage(Number(value) / 100);
      if (cfi) readerState.rendition.display(cfi);
    } else toast("EPUB 正在建立页码索引，请稍候");
  }

  function applyReaderSettings() {
    state.settings.fontSize = Math.max(14, Math.min(28, Number(state.settings.fontSize) || 19));
    if (!["paper", "white", "sepia", "dark"].includes(state.settings.theme)) state.settings.theme = "paper";
    state.settings.lineHeight = String(state.settings.lineHeight || "1.95");
    const reader = $("#reader");
    reader.dataset.readerTheme = state.settings.theme;
    reader.style.setProperty("--reader-font-size", `${state.settings.fontSize}px`);
    reader.style.setProperty("--reader-line-height", state.settings.lineHeight);
    $("#font-size-value").textContent = state.settings.fontSize;
    $("#line-height-select").value = state.settings.lineHeight;
    $$("[data-reader-theme]").forEach(button => button.classList.toggle("active", button.dataset.readerTheme === state.settings.theme));
    $("#font-decrease").disabled = state.settings.fontSize <= 14;
    $("#font-increase").disabled = state.settings.fontSize >= 28;
    writeJSON(STORAGE.settings, state.settings);
    applyEpubTheme();
  }

  function toggleReaderSettings(force) {
    const panel = $("#reader-settings");
    panel.hidden = typeof force === "boolean" ? !force : !panel.hidden;
    $("#reader-settings-toggle").setAttribute("aria-pressed", String(!panel.hidden));
  }

  /* ---------- 事件 ---------- */

  function bindEvents() {
    $(".brand").addEventListener("click", event => { event.preventDefault(); setView("library"); });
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
      if (button.dataset.action === "category") openCategoryModal(id);
      if (button.dataset.action === "remove") removeFromShelf(id);
    });
    document.addEventListener("click", event => {
      if (!event.target.closest("#book-context-menu") && !event.target.closest("[data-action='menu']")) closeContextMenu();
    });

    $("#mobile-menu").addEventListener("click", openSidebar);
    $("#sidebar-close").addEventListener("click", closeSidebar);
    $("#sidebar-scrim").addEventListener("click", closeSidebar);

    // 账号
    $("#auth-form").addEventListener("submit", submitAuth);
    $$("[data-auth-mode]").forEach(button => button.addEventListener("click", () => setAuthMode(button.dataset.authMode)));
    $("#logout-button").addEventListener("click", logout);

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
    $("#drop-zone").addEventListener("click", event => { if (!event.target.closest("button")) $("#book-file").click(); });
    $("#book-file").addEventListener("change", event => selectFile(event.target.files[0]));
    $("#remove-file").addEventListener("click", resetUpload);
    $("#upload-form").addEventListener("submit", submitUpload);
    ["dragenter", "dragover"].forEach(type => $("#drop-zone").addEventListener(type, event => {
      event.preventDefault();
      $("#drop-zone").classList.add("dragging");
    }));
    ["dragleave", "drop"].forEach(type => $("#drop-zone").addEventListener(type, event => {
      event.preventDefault();
      $("#drop-zone").classList.remove("dragging");
    }));
    $("#drop-zone").addEventListener("drop", event => selectFile(event.dataTransfer.files[0]));

    // 管理面板
    $("#admin-refresh").addEventListener("click", loadAdminStats);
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
      const button = event.target.closest("[data-delete-book]");
      if (button) deleteLibraryBook(button.dataset.deleteBook);
    });

    // 阅读器
    $("#reader-back").addEventListener("click", closeReader);
    $("#reader-error-back").addEventListener("click", closeReader);
    $("#reader-prev").addEventListener("click", () => navigateReader(-1));
    $("#reader-next").addEventListener("click", () => navigateReader(1));
    $("#reader-progress-range").addEventListener("change", event => seekReader(event.target.value));
    $("#toc-toggle").addEventListener("click", () => {
      const collapsed = $("#reader-toc").classList.toggle("collapsed");
      $("#toc-toggle").setAttribute("aria-pressed", String(!collapsed));
    });
    $("#toc-list").addEventListener("click", event => {
      const staticButton = event.target.closest("[data-chapter]");
      const epubButton = event.target.closest("[data-epub-href]");
      const pdfButton = event.target.closest("[data-pdf-page]");
      if (staticButton) renderStaticChapter(Number(staticButton.dataset.chapter));
      if (epubButton && readerState.rendition) readerState.rendition.display(epubButton.dataset.epubHref);
      if (pdfButton) renderPdfPage(Number(pdfButton.dataset.pdfPage)).catch(error => showReaderError(error.message));
      if ((staticButton || epubButton || pdfButton) && window.innerWidth <= 820) {
        $("#reader-toc").classList.add("collapsed");
        $("#toc-toggle").setAttribute("aria-pressed", "false");
      }
    });
    $("#reader-bookmark").addEventListener("click", toggleBookmark);
    $("#reader-settings-toggle").addEventListener("click", () => toggleReaderSettings());
    $("#settings-close").addEventListener("click", () => toggleReaderSettings(false));
    $("#font-decrease").addEventListener("click", () => { state.settings.fontSize -= 1; applyReaderSettings(); });
    $("#font-increase").addEventListener("click", () => { state.settings.fontSize += 1; applyReaderSettings(); });
    $$("[data-reader-theme]").forEach(button => button.addEventListener("click", () => { state.settings.theme = button.dataset.readerTheme; applyReaderSettings(); }));
    $("#line-height-select").addEventListener("change", event => { state.settings.lineHeight = event.target.value; applyReaderSettings(); });

    document.addEventListener("keydown", event => {
      const typing = ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName);
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        if (!$("#reader").hidden) return;
        $("#book-search").focus();
      }
      if (event.key === "/" && !typing && $("#reader").hidden && !$("#upload-modal").open && !$("#category-modal").open) {
        event.preventDefault();
        $("#book-search").focus();
      }
      if (event.key === "Escape") {
        closeContextMenu();
        closeSidebar();
        if (!$("#reader").hidden && !$("#upload-modal").open && !$("#category-modal").open) closeReader();
      }
      if (!$("#reader").hidden && !typing && $("#reader-settings").hidden) {
        if (event.key === "ArrowRight") { event.preventDefault(); navigateReader(1); }
        if (event.key === "ArrowLeft") { event.preventDefault(); navigateReader(-1); }
      }
    });

    let resizeTimer;
    window.addEventListener("resize", () => {
      clearTimeout(resizeTimer);
      closeContextMenu();
      resizeTimer = setTimeout(() => {
        if (readerState.rendition && !$("#reader").hidden) readerState.rendition.resize();
        if (readerState.pdfDoc && !$("#reader").hidden) renderPdfPage(readerState.page, false).catch(() => {});
      }, 180);
    });
  }

  async function init() {
    applyReaderSettings();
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
