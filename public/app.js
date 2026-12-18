(() => {
  "use strict";

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
  const DAY = 86400000;
  const STORAGE = {
    samples: "zbookshelf-sample-state-v1",
    removed: "zbookshelf-removed-samples-v1",
    settings: "zbookshelf-reader-settings-v1",
    layout: "zbookshelf-layout-v1",
    bookmarks: "zbookshelf-bookmarks-v1"
  };
  const COVER_STYLES = ["upload", "night", "renjian", "ditan", "prince", "design", "goodbye"];
  const MAX_FILE_SIZE = 500 * 1024 * 1024; // 与后端上限一致，超过 50MB 自动分片

  const sampleBooks = [
    {
      id: "renjian-cihua", title: "人间词话", author: "王国维", category: "诗歌散文",
      cover: "renjian", format: "EPUB", pages: 64, progress: 68, favorite: true,
      lastRead: Date.now() - 3600000, addedAt: Date.now() - 32 * DAY, sample: true,
      quote: "“词以境界为最上。有境界则自成高格，自有名句。”"
    },
    {
      id: "west-with-night", title: "夜航西飞", author: "柏瑞尔·马卡姆", category: "文学小说",
      cover: "night", format: "EPUB", pages: 248, progress: 32, favorite: false,
      lastRead: Date.now() - DAY, addedAt: Date.now() - 26 * DAY, sample: true,
      quote: "关于飞行、非洲与孤独的一份阅读札记。"
    },
    {
      id: "my-temple", title: "我与地坛", author: "史铁生", category: "诗歌散文",
      cover: "ditan", format: "EPUB", pages: 186, progress: 15, favorite: true,
      lastRead: Date.now() - 2 * DAY, addedAt: Date.now() - 21 * DAY, sample: true,
      quote: "在寂静的园子里，重新理解时间与生命。"
    },
    {
      id: "little-prince", title: "小王子", author: "圣埃克苏佩里", category: "文学小说",
      cover: "prince", format: "PDF", pages: 96, progress: 0, favorite: false,
      lastRead: null, addedAt: Date.now() - 16 * DAY, sample: true,
      quote: "献给所有曾经是孩子的大人。"
    },
    {
      id: "design-of-design", title: "设计中的设计", author: "原研哉", category: "艺术设计",
      cover: "design", format: "PDF", pages: 212, progress: 0, favorite: false,
      lastRead: null, addedAt: Date.now() - 12 * DAY, sample: true,
      quote: "从日常之物出发，发现设计背后的思考。"
    },
    {
      id: "long-goodbye", title: "漫长的告别", author: "雷蒙德·钱德勒", category: "人文社科",
      cover: "goodbye", format: "EPUB", pages: 328, progress: 0, favorite: false,
      lastRead: null, addedAt: Date.now() - 7 * DAY, sample: true,
      quote: "一场关于真相、友情与告别的阅读练习。"
    }
  ];

  const renjianChapters = [
    {
      title: "词以境界为最上",
      paragraphs: [
        "词以境界为最上。有境界则自成高格，自有名句。五代北宋之词所以独绝者在此。",
        "有造境，有写境，此理想与写实二派之所由分。然二者颇难分别。因大诗人所造之境，必合乎自然，所写之境，亦必邻于理想故也。",
        "有有我之境，有无我之境。“泪眼问花花不语，乱红飞过秋千去”，“可堪孤馆闭春寒，杜鹃声里斜阳暮”，有我之境也。“采菊东篱下，悠然见南山”，“寒波澹澹起，白鸟悠悠下”，无我之境也。",
        "有我之境，以我观物，故物皆著我之色彩。无我之境，以物观物，故不知何者为我，何者为物。古人为词，写有我之境者为多，然未始不能写无我之境，此在豪杰之士能自树立耳。"
      ]
    },
    {
      title: "境界有大小",
      paragraphs: [
        "境界有大小，不以是而分优劣。“细雨鱼儿出，微风燕子斜”，何遽不若“落日照大旗，马鸣风萧萧”？“宝帘闲挂小银钩”，何遽不若“雾失楼台，月迷津渡”也？",
        "词至李后主而眼界始大，感慨遂深，遂变伶工之词而为士大夫之词。周介存置诸温、韦之下，可谓颠倒黑白矣。",
        "“自是人生长恨水长东”，“流水落花春去也，天上人间”，《金荃》《浣花》能有此气象耶？",
        "客观之诗人，不可不多阅世。阅世愈深，则材料愈丰富，愈变化，《水浒传》《红楼梦》之作者是也。主观之诗人，不必多阅世。阅世愈浅，则性情愈真，李后主是也。"
      ]
    },
    {
      title: "诗人对宇宙人生",
      paragraphs: [
        "诗人对宇宙人生，须入乎其内，又须出乎其外。入乎其内，故能写之。出乎其外，故能观之。入乎其内，故有生气。出乎其外，故有高致。",
        "美成能入而不出。白石以降，于此二事皆未梦见。",
        "诗人必有轻视外物之意，故能以奴仆命风月。又必有重视外物之意，故能与花鸟共忧乐。",
        "“昔为倡家女，今为荡子妇。荡子行不归，空床难独守”，何不策高足，先据要路津？无为守穷贱，轗轲长苦辛。可谓淫鄙之尤。然无视为淫词、鄙词者，以其真也。"
      ]
    },
    {
      title: "真情与真景",
      paragraphs: [
        "大家之作，其言情也必沁人心脾，其写景也必豁人耳目。其辞脱口而出，无矫揉妆束之态。以其所见者真，所知者深也。诗词皆然。持此以衡古今之作者，可无大误矣。",
        "人能于诗词中不为美刺投赠之篇，不使隶事之句，不用粉饰之字，则于此道已过半矣。",
        "以《长恨歌》之壮采，而所隶之事，只“小玉双成”四字，才有余也。梅村歌行，则非隶事不办。白、吴优劣，即于此见。不独作诗为然，填词家亦不可不知也。",
        "“红杏枝头春意闹”，著一“闹”字，而境界全出。“云破月来花弄影”，著一“弄”字，而境界全出矣。"
      ]
    },
    {
      title: "古今之成大事业者",
      paragraphs: [
        "古今之成大事业、大学问者，必经过三种之境界：“昨夜西风凋碧树。独上高楼，望尽天涯路。”此第一境也。",
        "“衣带渐宽终不悔，为伊消得人憔悴。”此第二境也。",
        "“众里寻他千百度，蓦然回首，那人却在，灯火阑珊处。”此第三境也。",
        "此等语皆非大词人不能道。然遽以此意解释诸词，恐为晏、欧诸公所不许也。",
        "> 阅读至此，不妨停下来。所谓境界，不只是诗中的风景，也是人看待世界的方式。"
      ]
    },
    {
      title: "词之雅郑在神不在貌",
      paragraphs: [
        "词之雅郑，在神不在貌。永叔、少游虽作艳语，终有品格。方之美成，便有淑女与倡伎之别。",
        "美成深远之致不及欧、秦。唯言情体物，穷极工巧，故不失为第一流之作者。但恨创调之才多，创意之才少耳。",
        "词忌用替代字。美成《解语花》之“桂华流瓦”，境界极妙。惜以“桂华”二字代“月”耳。",
        "梦窗以下，则用代字更多。其所以然者，非意不足，则语不妙也。盖意足则不暇代，语妙则不必代。此少游之“小楼连苑”“绣毂雕鞍”，所以为东坡所讥也。"
      ]
    }
  ];

  const sampleNotes = {
    "west-with-night": {
      intro: ["这是一份为数字书房编写的阅读导览。柏瑞尔·马卡姆把飞行、训练赛马与非洲生活写进同一片辽阔的风景，让冒险回到具体的风、燃油气味与寂静。", "阅读这本书时，可以留意作者如何略过传奇，把目光放在旅途本身。真正的远方不是地图上的终点，而是一个人独自面对未知时仍能保持的清醒。"],
      note: ["夜航意味着仪表盘微光之外的黑暗，也意味着对方向的信任。书中的孤独并不消极，它更像一种完整承担自己选择的能力。", "把喜欢的句子留在这里，也留一点时间给合上书后的沉默。好的旅行文学，最终会让人重新审视自己的日常。"]
    },
    "my-temple": {
      intro: ["这份试读导览从“地方”进入作品。地坛不只是故事发生的背景，它容纳了徘徊、等待和一个人与世界重新建立联系的过程。", "读这一类文字，不必追求速度。园中的草木、车辙与光线，常常和议论同样重要。它们让抽象的问题落回可触的生活。"],
      note: ["有些书适合在喧闹处读，有些书需要留到安静的时候。面对关于命运的追问，作者没有给出轻巧的答案，而是把思考写得诚实。", "可以在阅读时记下三个瞬间：一次停顿、一处不解、一句想留给未来的话。它们会比页数更接近阅读真正的收获。"]
    },
    "little-prince": {
      intro: ["这是一则写给孩子的寓言，也是一面留给成人的镜子。旅途中的每一颗星球，都用简短的故事照见某种熟悉的人类处境。", "这份数字书房样本不包含原书全文，而用阅读导览提示几条线索：驯养、责任、看得见的事物，以及只有用心才能理解的关系。"],
      note: ["重读童话的乐趣，在于同一句话会随着读者年龄改变重量。曾经觉得简单的道别，后来可能变成最重要的一课。", "读完不妨问自己：我正在照料什么？又有什么因为投入了时间，而变得独一无二？"]
    },
    "design-of-design": {
      intro: ["设计并不只发生在图纸上，它也发生在一只杯子、一张车票和人与物相遇的瞬间。这份导览把阅读视线从“造型”移向“问题”。", "观察日常用品时，可以暂时忽略风格，先看它如何被拿起、理解和使用。很多好的设计并不急于被注意，却准确地回应了需要。"],
      note: ["留白不是空缺，而是一种组织信息的方式。正如这间书房用边界、间距和纸张质感安排阅读，设计也在决定什么应该被看见。", "试着从身边选一件物品，写下它的一个优点和一个不便之处。设计思考往往就从这样具体的观察开始。"]
    },
    "long-goodbye": {
      intro: ["侦探小说之外，这也是一部关于城市、人物与道义选择的作品。阅读时可以同时追踪两条线：案件如何展开，人物关系又如何悄悄改变。", "这份导览不复述情节，把更多空间留给第一次阅读。留意对话中的停顿与回避，它们有时比直接陈述透露得更多。"],
      note: ["“告别”作为书名，提示了故事的情感方向。真相逐渐清晰，并不意味着一切都能回到原位。", "类型小说同样容纳细腻的文学观察。一个街景、一杯酒或一次没有说完的对话，都可能成为理解人物的入口。"]
    }
  };

  const state = {
    customBooks: [],        // 云端图书（从 API 加载）
    user: null,
    inviteRequired: false,
    serverProgress: {},     // book_id → {progress, location, favorite}
    fileCache: new Map(),   // 云端图书文件内存缓存
    view: "library",
    category: "全部",
    query: "",
    sort: "recent",
    layout: localStorage.getItem(STORAGE.layout) || "grid",
    selectedFile: null,
    contextBookId: null,
    bookmarks: readJSON(STORAGE.bookmarks, []),
    settings: readJSON(STORAGE.settings, { fontSize: 19, theme: "paper", lineHeight: "1.95" })
  };

  const readerState = {
    book: null, type: "static", chapters: [], index: 0, page: 1, total: 1,
    epubBook: null, rendition: null, pdfDoc: null, cfi: null,
    locationsReady: false, session: 0, saveTimer: null, renderTask: null
  };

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

  function applySampleState() {
    const saved = readJSON(STORAGE.samples, {});
    sampleBooks.forEach(book => {
      if (saved[book.id]) Object.assign(book, saved[book.id]);
    });
  }

  function persistSample(book) {
    const saved = readJSON(STORAGE.samples, {});
    saved[book.id] = {
      progress: book.progress, favorite: book.favorite, lastRead: book.lastRead,
      location: book.location || null
    };
    writeJSON(STORAGE.samples, saved);
  }

  function allBooks() {
    const removed = readJSON(STORAGE.removed, []);
    const cloud = state.customBooks.map(book => ({
      ...book, cloud: true, progress: 0, favorite: false, lastRead: null
    }));
    const books = [...sampleBooks.filter(book => !removed.includes(book.id)), ...cloud];
    // 用云端同步下来的数据覆盖本地状态
    for (const book of books) {
      const remote = state.serverProgress[book.id];
      if (remote) {
        book.progress = remote.progress;
        book.favorite = Boolean(remote.favorite);
        try { book.location = remote.location ? JSON.parse(remote.location) : null; } catch { book.location = null; }
      }
    }
    return books;
  }

  function findBook(id) { return allBooks().find(book => book.id === id); }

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

  async function loadCloudBooks() {
    const data = await api("/api/books/list");
    state.customBooks = (data.items || []).map(book => ({
      id: book.id, title: book.title, author: book.author, category: book.category,
      format: book.format, size: formatBytes(book.size_bytes), sizeBytes: book.size_bytes,
      parts: book.parts, cover: book.cover, quote: book.quote,
      uploadedBy: book.uploaded_by, addedAt: book.created_at, pages: null, sample: false
    }));
    state.fileCache.clear();
  }

  async function loadServerProgress() {
    try {
      const data = await api("/api/progress");
      state.serverProgress = {};
      for (const item of data.items || []) state.serverProgress[item.book_id] = item;
      const raw = state.serverProgress._bookmarks;
      if (raw && raw.location) {
        try {
          const list = JSON.parse(raw.location);
          if (Array.isArray(list)) state.bookmarks = [...new Set([...state.bookmarks, ...list])];
        } catch { /* 忽略损坏的书签数据 */ }
      }
    } catch { /* 进度拉取失败时保留本地状态 */ }
  }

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
    if (book) items.push({ bookId: book.id, progress: book.progress || 0, location: JSON.stringify(book.location || {}), favorite: Boolean(book.favorite) });
    items.push({ bookId: "_bookmarks", progress: 0, location: JSON.stringify(state.bookmarks), favorite: false });
    for (const sample of sampleBooks) {
      if (sample.lastRead && !items.some(item => item.bookId === sample.id)) {
        items.push({ bookId: sample.id, progress: sample.progress || 0, location: JSON.stringify(sample.location || {}), favorite: Boolean(sample.favorite) });
      }
    }
    try { await api("/api/progress/sync", { method: "POST", body: JSON.stringify({ items: items.slice(0, 200) }) }); }
    catch { /* 离线时静默，稍后再次同步 */ }
  }

  function coverMarkup(book) {
    const style = COVER_STYLES.includes(book.cover) ? book.cover : "upload";
    return `<div class="book-cover cover-${style}" aria-hidden="true">
      <span class="cover-kicker">ZBOOKSHELF · ${escapeHTML(book.format || "BOOK")}</span>
      <strong class="cover-title">${escapeHTML(book.title)}</strong>
      <i class="cover-art"></i>
      <span class="cover-author">${escapeHTML(book.author || "未知作者")}</span>
    </div>`;
  }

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

  function getFilteredBooks() {
    let books = allBooks();
    if (state.view === "recent") books = books.filter(book => book.lastRead);
    if (state.view === "favorites") books = books.filter(book => book.favorite);
    if (state.category !== "全部") books = books.filter(book => book.category === state.category);
    if (state.query) {
      const query = state.query.toLowerCase();
      books = books.filter(book => `${book.title} ${book.author} ${book.category}`.toLowerCase().includes(query));
    }
    return books.sort((a, b) => {
      if (state.sort === "title") return a.title.localeCompare(b.title, "zh-CN");
      if (state.sort === "added") return (b.addedAt || 0) - (a.addedAt || 0);
      if (state.sort === "progress") return (b.progress || 0) - (a.progress || 0);
      return (b.lastRead || b.addedAt || 0) - (a.lastRead || a.addedAt || 0);
    });
  }

  function bookCardMarkup(book, index) {
    const progress = Math.max(0, Math.min(100, Math.round(book.progress || 0)));
    const badge = progress > 0
      ? `<span class="book-progress-badge">已读 ${progress}%</span>`
      : (book.cloud && Date.now() - (book.addedAt || 0) < 7 * DAY ? `<span class="book-new-badge">NEW</span>` : "");
    return `<article class="book-card" data-book-id="${escapeHTML(book.id)}" style="animation-delay:${Math.min(index * 45, 240)}ms">
      <button class="book-cover-button" data-action="read" aria-label="阅读《${escapeHTML(book.title)}》">
        ${coverMarkup(book)}${badge}
      </button>
      <button class="book-favorite ${book.favorite ? "active" : ""}" data-action="favorite" aria-label="${book.favorite ? "取消收藏" : "收藏"}《${escapeHTML(book.title)}》" aria-pressed="${Boolean(book.favorite)}"><svg><use href="#i-heart"/></svg></button>
      <div class="book-info">
        <h3 title="${escapeHTML(book.title)}">${escapeHTML(book.title)}</h3>
        <p>${escapeHTML(book.author || "未知作者")}</p>
        <div class="book-info-meta"><span>${escapeHTML(book.category)}</span><i></i><span>${book.pages ? `${book.pages} 页` : "自藏书"}</span><span class="book-card-format">${escapeHTML(book.format)}</span></div>
        <button class="book-menu-trigger" data-action="menu" aria-label="《${escapeHTML(book.title)}》更多操作"><svg><use href="#i-more"/></svg></button>
      </div>
    </article>`;
  }

  function renderBooks() {
    const books = getFilteredBooks();
    const grid = $("#books-grid");
    grid.className = `books-grid ${state.layout === "list" ? "list-layout" : ""}`;
    grid.innerHTML = books.map(bookCardMarkup).join("");
    grid.hidden = books.length === 0;
    $("#empty-state").hidden = books.length !== 0;
    const viewTitle = state.view === "recent" ? "最近阅读" : state.view === "favorites" ? "我的收藏" : state.category !== "全部" ? state.category : "全部藏书";
    $("#library-title").innerHTML = `${viewTitle} <span id="library-count">${String(books.length).padStart(2, "0")}</span>`;
    $$("[data-layout]").forEach(button => {
      const active = button.dataset.layout === state.layout;
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", String(active));
    });
    $$("[data-filter]").forEach(button => button.classList.toggle("active", button.dataset.filter === state.category));
    $$("[data-category]").forEach(button => button.classList.toggle("active", button.dataset.category === state.category));
  }

  function updateNavigation() {
    const books = allBooks();
    $("#nav-total").textContent = books.length;
    $("#nav-recent").textContent = books.filter(book => book.lastRead).length;
    $("#nav-favorites").textContent = books.filter(book => book.favorite).length;
    $("#stat-books").textContent = String(books.length).padStart(2, "0");
    $("#storage-label").textContent = `本地书房 · ${books.length} 本藏书`;
    $$("[data-category-count]").forEach(element => {
      element.textContent = books.filter(book => book.category === element.dataset.categoryCount).length;
    });
    const bytes = state.customBooks.reduce((sum, book) => sum + (book.sizeBytes || 0), 0);
    $("#storage-bar").style.width = `${Math.max(6, Math.min(100, bytes / (500 * 1024 * 1024) * 100))}%`;
  }

  function getContinueBook() {
    return allBooks().filter(book => book.lastRead).sort((a, b) => b.lastRead - a.lastRead)[0] || allBooks()[0];
  }

  function updateContinue() {
    const book = getContinueBook();
    $("#continue-card").hidden = !book;
    if (!book) return;
    $("#continue-cover").innerHTML = coverMarkup(book);
    $("#continue-title").textContent = book.title;
    $("#continue-author").textContent = `${book.author} · ${book.category}`;
    $("#continue-quote").textContent = book.quote || `从上次停下的地方，继续读《${book.title}》。`;
    const progress = Math.round(book.progress || 0);
    $("#continue-percent").textContent = `${progress}%`;
    $("#continue-progress").style.width = `${progress}%`;
    $("#continue-reading").dataset.bookId = book.id;
    if (book.sample && book.id === "renjian-cihua") {
      const index = book.location?.index ?? 4;
      $("#continue-location").textContent = `卷上 · 第${["一", "二", "三", "四", "五", "六"][index] || "一"}节`;
    } else {
      $("#continue-location").textContent = book.location?.page ? `读到第 ${book.location.page} 页` : `${book.format} · 自动记住阅读位置`;
    }
  }

  function renderAll() {
    renderBooks();
    updateNavigation();
    updateContinue();
  }

  async function toggleFavorite(id) {
    const book = findBook(id);
    if (!book) return;
    book.favorite = !book.favorite;
    if (book.sample) persistSample(book);
    state.serverProgress[id] = { ...(state.serverProgress[id] || {}), favorite: book.favorite ? 1 : 0 };
    queueSync();
    renderAll();
    toast(book.favorite ? `已收藏《${book.title}》` : `已取消收藏《${book.title}》`);
  }

  async function deleteBook(id) {
    const book = findBook(id);
    if (!book) return;
    const message = book.sample
      ? "确定将这本内置试读书从你的书架隐藏吗？"
      : "确定删除这本云端图书吗？所有读者的阅读进度也会一并清除。";
    if (!window.confirm(`确定将《${book.title}》移出书架吗？\n${message}`)) return;
    try {
      if (book.sample) {
        const removed = readJSON(STORAGE.removed, []);
        writeJSON(STORAGE.removed, [...new Set([...removed, id])]);
      } else {
        await api("/api/books/delete", { method: "POST", body: JSON.stringify({ id }) });
        state.customBooks = state.customBooks.filter(item => item.id !== id);
        delete state.serverProgress[id];
      }
      renderAll();
      toast(`《${book.title}》已移出书架`);
    } catch (e) { toast(e.message || "暂时无法移除这本书", "error"); }
  }

  function openContextMenu(id, trigger) {
    state.contextBookId = id;
    const menu = $("#book-context-menu");
    const book = findBook(id);
    if (!book) return;
    $("#context-delete").hidden = false;
    $("#book-context-menu [data-action='favorite'] span").textContent = book.favorite ? "取消收藏" : "收藏图书";
    menu.hidden = false;
    const rect = trigger.getBoundingClientRect();
    const width = 155;
    const left = Math.min(window.innerWidth - width - 12, Math.max(12, rect.right - width));
    const top = Math.min(window.innerHeight - menu.offsetHeight - 12, rect.bottom + 4);
    menu.style.left = `${left}px`;
    menu.style.top = `${Math.max(12, top)}px`;
  }

  function closeContextMenu() { $("#book-context-menu").hidden = true; }

  function setView(view, category = null) {
    state.view = view;
    if (category !== null) state.category = category;
    else if (view === "library") state.category = "全部";
    $$("[data-view]").forEach(button => button.classList.toggle("active", button.dataset.view === view));
    const isAdminView = view === "admin";
    $("#admin-section").hidden = !isAdminView;
    $(".welcome").hidden = isAdminView;
    $("#library-section").hidden = isAdminView;
    if (isAdminView) loadAdminStats();
    else renderBooks();
    closeSidebar();
    if (isAdminView) $("#admin-section").scrollIntoView({ behavior: "smooth", block: "start" });
    else if (view !== "library" || category) $("#library-section").scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function openSidebar() {
    $("#sidebar").classList.add("open");
    $("#sidebar-scrim").classList.add("visible");
  }

  function closeSidebar() {
    $("#sidebar").classList.remove("open");
    $("#sidebar-scrim").classList.remove("visible");
  }

  /* ---------- 登录 / 注册 ---------- */

  let authMode = "login";

  function showAuth() {
    state.user = null;
    $("#auth-screen").hidden = false;
    $("#app-shell").hidden = true;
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
    $$(".upload-trigger").forEach(element => element.hidden = !isAdmin);
    await Promise.all([loadCloudBooks(), loadServerProgress()]);
    state.view = "library";
    state.category = "全部";
    renderAll();
    window.scrollTo({ top: 0 });
  }

  async function logout() {
    try { await api("/api/auth/logout", { method: "POST" }); } catch { /* 忽略 */ }
    location.reload();
  }

  /* ---------- 管理面板 ---------- */

  function formatDate(ts) {
    if (!ts) return "—";
    const d = new Date(ts);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  async function loadAdminStats() {
    if (!state.user || state.user.role !== "admin") return;
    try {
      const data = await api("/api/admin/stats");
      $("#admin-user-count").textContent = `共 ${data.users.length} 人`;
      $("#admin-book-count").textContent = `共 ${data.books.length} 本`;
      $("#admin-users-table").innerHTML = `<thead><tr><th>用户名</th><th>角色</th><th>注册时间</th><th>进度记录</th><th>最近活跃</th></tr></thead><tbody>` +
        data.users.map(user => `<tr>
          <td>${escapeHTML(user.username)}</td>
          <td><span class="role-badge ${user.role}">${user.role === "admin" ? "管理员" : "读者"}</span></td>
          <td>${formatDate(user.created_at)}</td>
          <td>${user.progress_rows}</td>
          <td>${user.last_active ? formatDate(user.last_active) : "—"}</td>
        </tr>`).join("") + "</tbody>";
      $("#admin-books-table").innerHTML = `<thead><tr><th>书名</th><th>格式</th><th>上传者</th><th>阅读人数</th><th>平均进度</th><th></th></tr></thead><tbody>` +
        (data.books.length ? data.books.map(book => `<tr>
          <td>${escapeHTML(book.title)}</td>
          <td>${escapeHTML(book.format)}${book.parts > 1 ? ` <span class="part-badge">${book.parts} 片</span>` : ""}</td>
          <td>${escapeHTML(book.uploaded_by)}</td>
          <td>${book.readers || 0}</td>
          <td>${book.avg_progress || 0}%</td>
          <td><button class="admin-delete" data-delete-book="${escapeHTML(book.id)}" title="删除图书"><svg><use href="#i-trash"/></svg></button></td>
        </tr>`).join("") : `<tr><td colspan="6" class="admin-empty">还没有云端图书</td></tr>`) + "</tbody>";
    } catch (e) {
      toast(e.message || "管理数据加载失败", "error");
    }
  }

  /* 上传与本地文件 */
  function resetUpload() {
    state.selectedFile = null;
    $("#upload-form").reset();
    $("#book-file").value = "";
    $("#drop-zone").hidden = false;
    $("#selected-file").hidden = true;
    $("#book-fields").hidden = true;
    $("#upload-error").hidden = true;
    $("#confirm-upload").disabled = true;
    $("#confirm-upload span").textContent = "加入书架";
    setUploadProgress(0, 0);
  }

  function openUpload() {
    resetUpload();
    closeContextMenu();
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
    $("#drop-zone").hidden = true;
    $("#selected-file").hidden = false;
    $("#book-fields").hidden = false;
    $("#file-extension").textContent = extension.toUpperCase();
    $("#file-name").textContent = file.name;
    $("#file-size").textContent = `${formatBytes(file.size)}${file.size > 50 * 1024 * 1024 ? " · 将自动分片上传" : " · 将存入云端书房"}`;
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
      }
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

  async function uploadPart(id, index, blob, sizeBytes) {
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

  async function uploadBook(event) {
    event.preventDefault();
    const file = state.selectedFile;
    const title = $("#upload-book-title").value.trim();
    if (!file || !title) return;
    if (!state.user || state.user.role !== "admin") { uploadError("只有管理员可以上传图书"); return; }
    const extension = file.name.split(".").pop().toLowerCase();
    const format = extension === "md" ? "TXT" : extension.toUpperCase();
    const button = $("#confirm-upload");
    button.disabled = true;
    $("#upload-error").hidden = true;
    $("#confirm-upload span").textContent = "正在上传…";
    try {
      const init = await api("/api/books/init", {
        method: "POST",
        body: JSON.stringify({ title, sizeBytes: file.size, format })
      });
      const chunkSize = init.partLimit;
      const sent = new Set();
      for (let i = 0; i < init.parts; i++) {
        const slice = file.slice(i * chunkSize, Math.min(file.size, (i + 1) * chunkSize));
        await uploadPart(init.id, i, slice, file.size);
        sent.add(i);
        setUploadProgress(Math.min(file.size, (i + 1) * chunkSize), file.size,
          init.parts > 1 ? `正在上传分片 ${i + 1}/${init.parts}` : undefined);
      }
      setUploadProgress(file.size, file.size, "正在写入书架信息…");
      await api("/api/books/finalize", {
        method: "POST",
        body: JSON.stringify({
          id: init.id, title,
          author: $("#upload-author").value.trim() || "未知作者",
          category: $("#upload-category").value, format,
          sizeBytes: file.size, parts: init.parts,
          cover: COVER_STYLES[Math.abs(hashString(title)) % COVER_STYLES.length],
          quote: "一本新放进书房的书，等待第一页被翻开。"
        })
      });
      await loadCloudBooks();
      closeUpload();
      setUploadProgress(0, 0);
      state.view = "library";
      state.category = "全部";
      state.query = "";
      $("#book-search").value = "";
      state.sort = "added";
      $("#sort-books").value = "added";
      renderAll();
      toast(`《${title}》已放进云端书房`);
    } catch (error) {
      uploadError(error.message || "上传失败，请稍后重试");
    } finally {
      button.disabled = false;
      $("#confirm-upload span").textContent = "加入书架";
    }
  }

  function getSampleChapters(book) {
    if (book.id === "renjian-cihua") return renjianChapters;
    const notes = sampleNotes[book.id] || sampleNotes["little-prince"];
    return [
      { title: "关于本书 · 阅读导览", paragraphs: notes.intro },
      { title: "慢读 · 字里行间的线索", paragraphs: notes.note },
      { title: "合上书之前", paragraphs: [
        `《${book.title}》的内置内容到这里暂告一段落。这份样本用于体验书架、目录、字号、纸张主题与阅读进度。`,
        "如果要阅读完整图书，请返回书架，上传你合法拥有的 EPUB、PDF 或 TXT 文件。ZBookshelf 会在当前浏览器中打开它，不会把文件发送到服务器。",
        "> 一本书的结束，也可以是另一次阅读的开始。"
      ] }
    ];
  }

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

  /* 阅读器 */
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
    return `${book.id}::${location || 0}`;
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
        if (book.sample) persistSample(book);
        state.serverProgress[book.id] = { ...(state.serverProgress[book.id] || {}), progress: book.progress || 0, location: JSON.stringify(book.location || {}), favorite: book.favorite ? 1 : 0 };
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
    const book = findBook(id);
    if (!book) return;
    closeContextMenu();
    closeSidebar();
    cleanupReader();
    const session = ++readerState.session;
    readerState.book = book;
    book.lastRead = Date.now();
    if (book.sample) persistSample(book);
    queueSync();
    $("#reader").hidden = false;
    $("#reader-error").hidden = true;
    document.body.classList.add("reader-open");
    $("#reader-book-title").textContent = book.title;
    $("#reader-book-author").textContent = book.author;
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
      if (book.sample) {
        setReaderMode("static");
        readerState.chapters = getSampleChapters(book);
        const fallbackIndex = book.id === "renjian-cihua" ? 4 : 0;
        readerState.index = Math.max(0, Math.min(readerState.chapters.length - 1, book.location?.index ?? fallbackIndex));
        buildStaticToc();
        renderStaticChapter(readerState.index, false);
        showReaderLoading(false);
      } else {
        // 云端图书：按需拉取文件（带内存缓存），TXT/EPUB/PDF 均基于 ArrayBuffer
        let buffer = state.fileCache.get(book.id);
        if (!buffer) {
          const res = await fetch(`/api/books/file?id=${encodeURIComponent(book.id)}`, { credentials: "same-origin" });
          if (!res.ok) throw new Error(`图书文件读取失败 (${res.status})`);
          buffer = await res.arrayBuffer();
          if (buffer.byteLength < 64 * 1024 * 1024) state.fileCache.set(book.id, buffer);
        }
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
      }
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

  function bindEvents() {
    $(".brand").addEventListener("click", event => { event.preventDefault(); setView("library", "全部"); window.scrollTo({ top: 0, behavior: "smooth" }); });
    $$("[data-view]").forEach(button => button.addEventListener("click", () => setView(button.dataset.view)));
    $$("[data-category]").forEach(button => button.addEventListener("click", () => setView("library", button.dataset.category)));
    $$("[data-filter]").forEach(button => button.addEventListener("click", () => {
      state.category = button.dataset.filter;
      renderBooks();
    }));
    $("#sort-books").addEventListener("change", event => { state.sort = event.target.value; renderBooks(); });
    $$("[data-layout]").forEach(button => button.addEventListener("click", () => {
      state.layout = button.dataset.layout;
      localStorage.setItem(STORAGE.layout, state.layout);
      renderBooks();
    }));
    let searchTimer;
    $("#book-search").addEventListener("input", event => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => { state.query = event.target.value.trim(); renderBooks(); }, 120);
    });
    $("#books-grid").addEventListener("click", event => {
      const actionButton = event.target.closest("[data-action]");
      if (!actionButton) return;
      const card = actionButton.closest("[data-book-id]");
      if (!card) return;
      const id = card.dataset.bookId;
      if (actionButton.dataset.action === "read") openReader(id);
      if (actionButton.dataset.action === "favorite") toggleFavorite(id);
      if (actionButton.dataset.action === "menu") openContextMenu(id, actionButton);
    });
    $("#continue-reading").addEventListener("click", event => openReader(event.currentTarget.dataset.bookId || getContinueBook()?.id));
    $("#book-context-menu").addEventListener("click", event => {
      const button = event.target.closest("[data-action]");
      if (!button) return;
      const id = state.contextBookId;
      closeContextMenu();
      if (button.dataset.action === "read") openReader(id);
      if (button.dataset.action === "favorite") toggleFavorite(id);
      if (button.dataset.action === "delete") deleteBook(id);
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

    // 管理面板
    $("#admin-refresh").addEventListener("click", loadAdminStats);
    $("#admin-books-table").addEventListener("click", event => {
      const button = event.target.closest("[data-delete-book]");
      if (button) deleteBook(button.dataset.deleteBook);
    });

    $$(".upload-trigger").forEach(button => button.addEventListener("click", () => {
      if (state.user?.role !== "admin") { toast("只有管理员可以上传图书", "error"); return; }
      openUpload();
    }));
    $("#upload-close").addEventListener("click", closeUpload);
    $("#upload-modal").addEventListener("click", event => {
      if (event.target === $("#upload-modal")) closeUpload();
    });
    $("#browse-file").addEventListener("click", () => $("#book-file").click());
    $("#drop-zone").addEventListener("click", event => { if (!event.target.closest("button")) $("#book-file").click(); });
    $("#book-file").addEventListener("change", event => selectFile(event.target.files[0]));
    $("#remove-file").addEventListener("click", resetUpload);
    $("#upload-form").addEventListener("submit", uploadBook);
    ["dragenter", "dragover"].forEach(type => $("#drop-zone").addEventListener(type, event => {
      event.preventDefault();
      $("#drop-zone").classList.add("dragging");
    }));
    ["dragleave", "drop"].forEach(type => $("#drop-zone").addEventListener(type, event => {
      event.preventDefault();
      $("#drop-zone").classList.remove("dragging");
    }));
    $("#drop-zone").addEventListener("drop", event => selectFile(event.dataTransfer.files[0]));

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
      if (event.key === "/" && !typing && $("#reader").hidden && !$("#upload-modal").open) {
        event.preventDefault();
        $("#book-search").focus();
      }
      if (event.key === "Escape") {
        closeContextMenu();
        closeSidebar();
        if (!$("#reader").hidden && !$("#upload-modal").open) closeReader();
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
    applySampleState();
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
