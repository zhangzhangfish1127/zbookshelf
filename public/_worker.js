/**
 * ZBookshelf · Worker 后端（单文件）
 *
 * 存储设计：
 * - 结构化数据（用户、会话、图书元数据、阅读进度）→ Cloudflare D1
 * - 图书文件 → GitHub 仓库 library/<bookId>/part-000...（>50MB 自动分片）
 *
 * 图书状态（books.status）：
 * - published  已上架，所有登录用户都能在「图书馆」看到、加入自己的书架阅读
 * - pending    普通用户提交的申请，等待管理员审核，仅提交者和管理员可见
 * - rejected   管理员未通过，保留记录让提交者看到结果，文件已删除
 *
 * 环境变量：
 * - YAOQINGMA   邀请码；值为 FLASE/FALSE/false 或为空时免邀请码
 * - GITHUB_TOKEN  GitHub PAT（repo 内容读写权限）
 * - GITHUB_REPO   owner/repo
 * - GITHUB_BRANCH 分支，默认 main
 */

const PART_LIMIT = 50 * 1024 * 1024; // 50MB，超过自动分片
const MAX_BOOK_SIZE = 500 * 1024 * 1024; // 单本上限 500MB
const SESSION_DAYS = 30;
const enc = new TextEncoder();

let schemaReady = false;

/* ---------- 基础工具 ---------- */

function bytesToB64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", enc.encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
}
function randomId(prefix) {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return `${prefix}-${Date.now().toString(36)}-${[...bytes].map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 16)}`;
}
function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8" } });
}
function err(message, status = 400) { return json({ error: message }, status); }

async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE,
      pass_hash TEXT NOT NULL, salt TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'reader', created_at INTEGER NOT NULL)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS books (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, author TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT '其他', format TEXT NOT NULL,
      size_bytes INTEGER NOT NULL DEFAULT 0, parts INTEGER NOT NULL DEFAULT 1,
      cover TEXT NOT NULL DEFAULT 'upload', quote TEXT NOT NULL DEFAULT '',
      uploaded_by TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'published', source TEXT NOT NULL DEFAULT 'admin',
      reviewed_by TEXT NOT NULL DEFAULT '', reviewed_at INTEGER)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS progress (
      user_id TEXT NOT NULL, book_id TEXT NOT NULL,
      progress REAL NOT NULL DEFAULT 0, location TEXT NOT NULL DEFAULT '',
      favorite INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, book_id))`)
  ]);
  // 旧库补列：已存在的 books 表缺少审核相关字段时逐条补上（重复执行会报 duplicate column，忽略即可）
  for (const sql of [
    "ALTER TABLE books ADD COLUMN status TEXT NOT NULL DEFAULT 'published'",
    "ALTER TABLE books ADD COLUMN source TEXT NOT NULL DEFAULT 'admin'",
    "ALTER TABLE books ADD COLUMN reviewed_by TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE books ADD COLUMN reviewed_at INTEGER"
  ]) {
    try { await env.DB.prepare(sql).run(); } catch { /* 列已存在 */ }
  }
  schemaReady = true;
}

/* ---------- 密码（PBKDF2-SHA256） ---------- */

async function hashPassword(password, saltB64) {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: b64ToBytes(saltB64), iterations: 60000 }, key, 256);
  return bytesToB64(new Uint8Array(bits));
}

/* ---------- 会话 ---------- */

function readCookie(request, name) {
  const raw = request.headers.get("Cookie") || "";
  for (const part of raw.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return null;
}

function sessionCookie(token, secure, maxAge = SESSION_DAYS * 86400) {
  const attrs = [`zb_session=${encodeURIComponent(token)}`, "Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${maxAge}`];
  if (secure) attrs.push("Secure");
  return attrs.join("; ");
}

async function currentUser(request, env) {
  const token = readCookie(request, "zb_session");
  if (!token) return null;
  const row = await env.DB.prepare(
    `SELECT u.id, u.username, u.role, s.expires_at FROM sessions s
     JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?`).bind(await sha256Hex(token)).first();
  if (!row) return null;
  if (row.expires_at < Date.now()) {
    await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256Hex(token)).run();
    return null;
  }
  return { id: row.id, username: row.username, role: row.role };
}

async function requireAuth(request, env) {
  const user = await currentUser(request, env);
  if (!user) throw Object.assign(new Error("请先登录"), { status: 401 });
  return user;
}
async function requireAdmin(request, env) {
  const user = await requireAuth(request, env);
  if (user.role !== "admin") throw Object.assign(new Error("需要管理员权限"), { status: 403 });
  return user;
}

/* ---------- GitHub 仓库客户端 ---------- */

function ghConfig(env) {
  const repo = (env.GITHUB_REPO || "").trim();
  const token = (env.GITHUB_TOKEN || "").trim();
  if (!repo || !token) throw Object.assign(new Error("服务器未配置 GITHUB_REPO / GITHUB_TOKEN"), { status: 500 });
  return { repo, token, branch: (env.GITHUB_BRANCH || "main").trim() };
}

async function ghFetch(env, path, init = {}) {
  const { repo, token } = ghConfig(env);
  const res = await fetch(`https://api.github.com/repos/${repo}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
      "User-Agent": "zbookshelf",
      ...(init.headers || {})
    }
  });
  return res;
}

async function ghGetFileSha(env, path) {
  const res = await ghFetch(env, `/contents/${encodeURI(path)}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GitHub 读取失败 (${res.status})`);
  const data = await res.json();
  return data.sha || null;
}

async function ghPutFile(env, path, contentB64, message) {
  const sha = await ghGetFileSha(env, path);
  const body = { message, content: contentB64, branch: ghConfig(env).branch };
  if (sha) body.sha = sha;
  const res = await ghFetch(env, `/contents/${encodeURI(path)}`, { method: "PUT", body: JSON.stringify(body) });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`GitHub 写入失败 (${res.status}): ${text.slice(0, 200)}`);
  }
}

async function ghDeleteFile(env, path) {
  const sha = await ghGetFileSha(env, path);
  if (!sha) return;
  const res = await ghFetch(env, `/contents/${encodeURI(path)}`, {
    method: "DELETE",
    body: JSON.stringify({ message: `zbookshelf: remove ${path}`, sha, branch: ghConfig(env).branch })
  });
  if (!res.ok && res.status !== 404) throw new Error(`GitHub 删除失败 (${res.status})`);
}

async function ghRawStream(env, path) {
  const { repo, token, branch } = ghConfig(env);
  const url = `https://raw.githubusercontent.com/${repo}/${branch}/${path.split("/").map(encodeURIComponent).join("/")}`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, "User-Agent": "zbookshelf" } });
  if (!res.ok || !res.body) throw new Error(`图书文件读取失败 (${res.status})`);
  return res.body;
}

function partPath(bookId, index) { return `library/${bookId}/part-${String(index).padStart(3, "0")}`; }

async function readBody(request) {
  try { return await request.json(); } catch { return {}; }
}

/* ---------- 路由处理 ---------- */

async function handle(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;

  if (path === "/api/config" && method === "GET") {
    const v = (env.YAOQINGMA || "").trim();
    return json({ inviteRequired: v !== "" && !["FLASE", "FALSE", "false"].includes(v), appName: "zbookshelf" });
  }

  /* ----- 注册 / 登录 / 登出 ----- */
  if (path === "/api/auth/register" && method === "POST") {
    const b = await readBody(request);
    const username = String(b.username || "").trim();
    const password = String(b.password || "");
    const confirm = String(b.confirm || "");
    const invite = String(b.invite || "").trim();
    if (!/^[\w\u4e00-\u9fff-]{3,20}$/.test(username)) return err("用户名需为 3-20 位（中英文、数字、下划线或短横线）");
    if (password.length < 6) return err("密码至少 6 位");
    if (password !== confirm) return err("两次输入的密码不一致");
    const inviteVar = (env.YAOQINGMA || "").trim();
    const inviteNeeded = inviteVar !== "" && !["FLASE", "FALSE", "false"].includes(inviteVar);
    if (inviteNeeded && invite !== inviteVar) return err("邀请码不正确", 403);

    const exists = await env.DB.prepare("SELECT id FROM users WHERE username = ?").bind(username).first();
    if (exists) return err("这个用户名已被注册", 409);

    const count = (await env.DB.prepare("SELECT COUNT(*) AS n FROM users").first()).n;
    const role = count === 0 ? "admin" : "reader";
    const id = randomId("u");
    const salt = bytesToB64(crypto.getRandomValues(new Uint8Array(16)));
    const passHash = await hashPassword(password, salt);
    await env.DB.prepare("INSERT INTO users (id, username, pass_hash, salt, role, created_at) VALUES (?,?,?,?,?,?)")
      .bind(id, username, passHash, salt, role, Date.now()).run();
    return json({ ok: true, role, notice: role === "admin" ? "你是第一位注册用户，已成为管理员" : "注册成功，请登录" });
  }

  if (path === "/api/auth/login" && method === "POST") {
    const b = await readBody(request);
    const username = String(b.username || "").trim();
    const password = String(b.password || "");
    const user = await env.DB.prepare("SELECT * FROM users WHERE username = ?").bind(username).first();
    if (!user) return err("用户名或密码不正确", 401);
    const hash = await hashPassword(password, user.salt);
    if (hash !== user.pass_hash) return err("用户名或密码不正确", 401);
    const token = bytesToB64(crypto.getRandomValues(new Uint8Array(32)));
    const now = Date.now();
    await env.DB.prepare("INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?,?,?,?)")
      .bind(await sha256Hex(token), user.id, now, now + SESSION_DAYS * 86400000).run();
    const res = json({ ok: true, user: { id: user.id, username: user.username, role: user.role } });
    res.headers.append("Set-Cookie", sessionCookie(token, url.protocol === "https:"));
    return res;
  }

  if (path === "/api/auth/logout" && method === "POST") {
    const token = readCookie(request, "zb_session");
    if (token) await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256Hex(token)).run();
    const res = json({ ok: true });
    res.headers.append("Set-Cookie", sessionCookie("", url.protocol === "https:", 0));
    return res;
  }

  if (path === "/api/me" && method === "GET") {
    const user = await currentUser(request, env);
    return user ? json({ user }) : json({ user: null }, 401);
  }

  /* ----- 账号：改用户名 / 改密码 / 注销 ----- */
  if (path === "/api/account/username" && method === "POST") {
    const user = await requireAuth(request, env);
    const b = await readBody(request);
    const username = String(b.username || "").trim();
    if (!/^[\w\u4e00-\u9fff-]{3,20}$/.test(username)) return err("用户名需为 3-20 位（中英文、数字、下划线或短横线）");
    if (username === user.username) return err("新用户名与当前用户名相同");
    const exists = await env.DB.prepare("SELECT id FROM users WHERE username = ?").bind(username).first();
    if (exists) return err("这个用户名已被占用", 409);
    await env.DB.batch([
      env.DB.prepare("UPDATE users SET username = ? WHERE id = ?").bind(username, user.id),
      env.DB.prepare("UPDATE books SET uploaded_by = ? WHERE uploaded_by = ?").bind(username, user.username)
    ]);
    return json({ ok: true, user: { id: user.id, username, role: user.role } });
  }

  if (path === "/api/account/password" && method === "POST") {
    const user = await requireAuth(request, env);
    const b = await readBody(request);
    const current = String(b.current || "");
    const next = String(b.password || "");
    const confirm = String(b.confirm || "");
    if (next.length < 6) return err("新密码至少 6 位");
    if (next !== confirm) return err("两次输入的新密码不一致");
    const row = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(user.id).first();
    if (!row) return err("账号不存在", 404);
    if (await hashPassword(current, row.salt) !== row.pass_hash) return err("当前密码不正确", 403);
    const salt = bytesToB64(crypto.getRandomValues(new Uint8Array(16)));
    const passHash = await hashPassword(next, salt);
    const token = readCookie(request, "zb_session") || "";
    const currentHash = token ? await sha256Hex(token) : "";
    // 换密码后让其他设备的会话失效，只保留当前这次登录
    await env.DB.prepare("DELETE FROM sessions WHERE user_id = ? AND token_hash != ?").bind(user.id, currentHash).run();
    await env.DB.prepare("UPDATE users SET pass_hash = ?, salt = ? WHERE id = ?").bind(passHash, salt, user.id).run();
    return json({ ok: true });
  }

  if (path === "/api/account/delete" && method === "POST") {
    const user = await requireAuth(request, env);
    const b = await readBody(request);
    const password = String(b.password || "");
    const row = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(user.id).first();
    if (!row) return err("账号不存在", 404);
    if (await hashPassword(password, row.salt) !== row.pass_hash) return err("密码不正确", 403);
    if (row.role === "admin") {
      const admins = (await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").first()).n;
      if (admins <= 1) return err("这是唯一的管理员账号，不能注销。", 409);
    }
    await env.DB.batch([
      env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(user.id),
      env.DB.prepare("DELETE FROM progress WHERE user_id = ?").bind(user.id),
      env.DB.prepare("DELETE FROM users WHERE id = ?").bind(user.id)
    ]);
    const res = json({ ok: true });
    res.headers.append("Set-Cookie", sessionCookie("", url.protocol === "https:", 0));
    return res;
  }

  /* ----- 图书馆（云端公共目录） ----- */
  if (path === "/api/library" && method === "GET") {
    const user = await requireAuth(request, env);
    const { results: items } = await env.DB.prepare(
      `SELECT id, title, author, category, format, size_bytes, parts, cover, quote, source, uploaded_by, created_at
       FROM books WHERE status = 'published' ORDER BY created_at DESC`).all();
    const { results: mine } = await env.DB.prepare(
      `SELECT id, title, author, category, format, size_bytes, created_at, status
       FROM books WHERE uploaded_by = ? AND status IN ('pending','rejected') ORDER BY created_at DESC`)
      .bind(user.username).all();
    return json({ items, mine });
  }

  if (path === "/api/library/category" && method === "POST") {
    await requireAdmin(request, env);
    const b = await readBody(request);
    const id = String(b.id || "");
    const category = String(b.category || "").trim().slice(0, 20);
    if (!id || !category) return err("缺少图书或分类");
    await env.DB.prepare("UPDATE books SET category = ? WHERE id = ?").bind(category, id).run();
    return json({ ok: true });
  }

  if (path === "/api/library/update" && method === "POST") {
    await requireAdmin(request, env);
    const b = await readBody(request);
    const id = String(b.id || "");
    const title = String(b.title || "").trim().slice(0, 80);
    const author = String(b.author || "未知作者").trim().slice(0, 50) || "未知作者";
    if (!id || !title) return err("书名不能为空");
    const book = await env.DB.prepare("SELECT id FROM books WHERE id = ?").bind(id).first();
    if (!book) return err("图书不存在", 404);
    await env.DB.prepare("UPDATE books SET title = ?, author = ? WHERE id = ?").bind(title, author, id).run();
    return json({ ok: true, id, title, author });
  }

  /* ----- 上传流程：管理员直接上架，普通用户进入待审 ----- */
  if (path === "/api/books/init" && method === "POST") {
    await requireAuth(request, env);
    const b = await readBody(request);
    const size = Math.max(0, Number(b.sizeBytes) || 0);
    const format = String(b.format || "").toUpperCase();
    if (!["EPUB", "PDF", "TXT", "MD", "HTML", "RTF", "FB2", "DOCX"].includes(format)) return err("不支持的图书格式");
    if (!size || size > MAX_BOOK_SIZE) return err(`文件大小需在 1B 到 ${MAX_BOOK_SIZE / 1024 / 1024}MB 之间`);
    const parts = Math.max(1, Math.ceil(size / PART_LIMIT));
    const id = randomId("b");
    return json({ id, parts, partLimit: PART_LIMIT });
  }

  if (path === "/api/books/part" && method === "POST") {
    const user = await requireAuth(request, env);
    const id = url.searchParams.get("id") || "";
    const index = Number(url.searchParams.get("index"));
    if (!/^b-[\w-]+$/.test(id)) return err("无效的上传 ID");
    if (!Number.isInteger(index) || index < 0 || index > 99) return err("无效的分片序号");
    const existing = await env.DB.prepare("SELECT uploaded_by, status FROM books WHERE id = ?").bind(id).first();
    if (existing) {
      if (existing.status === "published") return err("这本书已上架，不能覆盖文件", 409);
      if (existing.uploaded_by !== user.username && user.role !== "admin") return err("无权修改这本书", 403);
    }
    const buf = await request.arrayBuffer();
    if (!buf.byteLength) return err("分片内容为空");
    if (buf.byteLength > PART_LIMIT * 1.4) return err("分片超过大小限制");
    await ghPutFile(env, partPath(id, index), bytesToB64(new Uint8Array(buf)),
      `zbookshelf: upload ${id} part ${index}`);
    return json({ ok: true, index });
  }

  if (path === "/api/books/finalize" && method === "POST") {
    const user = await requireAuth(request, env);
    const b = await readBody(request);
    const id = String(b.id || "");
    const title = String(b.title || "").trim().slice(0, 80);
    if (!/^b-[\w-]+$/.test(id) || !title) return err("无效的上传信息");
    const parts = Math.max(1, Math.min(99, Number(b.parts) || 1));
    const format = String(b.format || "TXT").toUpperCase();
    const isAdmin = user.role === "admin";
    const status = isAdmin ? "published" : "pending";
    const source = isAdmin ? "admin" : "user";
    const existing = await env.DB.prepare("SELECT id, uploaded_by FROM books WHERE id = ?").bind(id).first();
    if (existing) {
      if (existing.uploaded_by !== user.username && !isAdmin) return err("无权修改这本书", 403);
      await env.DB.prepare(`UPDATE books SET title = ?, author = ?, category = ?, format = ?,
        size_bytes = ?, parts = ?, cover = ?, quote = ?, status = ?, source = ?
        WHERE id = ?`)
        .bind(title, String(b.author || "未知作者").trim().slice(0, 50),
          String(b.category || "其他").trim().slice(0, 20), format,
          Number(b.sizeBytes) || 0, parts, String(b.cover || "upload").slice(0, 20),
          String(b.quote || "").slice(0, 120), status, source, id).run();
    } else {
      await env.DB.prepare(`INSERT INTO books (id, title, author, category, format, size_bytes, parts, cover, quote, uploaded_by, created_at, status, source)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .bind(id, title, String(b.author || "未知作者").trim().slice(0, 50),
          String(b.category || "其他").trim().slice(0, 20), format,
          Number(b.sizeBytes) || 0, parts, String(b.cover || "upload").slice(0, 20),
          String(b.quote || "").slice(0, 120), user.username, Date.now(), status, source).run();
    }
    return json({ ok: true, id, status });
  }

  if (path === "/api/books/file" && method === "GET") {
    const user = await requireAuth(request, env);
    const id = url.searchParams.get("id") || "";
    const book = await env.DB.prepare("SELECT * FROM books WHERE id = ?").bind(id).first();
    if (!book) return err("图书不存在", 404);
    const visible = book.status === "published" || user.role === "admin" || book.uploaded_by === user.username;
    if (!visible) return err("这本书尚未上架", 403);
    const ctype = {
      EPUB: "application/epub+zip", PDF: "application/pdf",
      TXT: "text/plain; charset=utf-8", MD: "text/plain; charset=utf-8",
      HTML: "text/html; charset=utf-8", RTF: "application/rtf",
      FB2: "application/xml; charset=utf-8",
      DOCX: "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    }[book.format] || "application/octet-stream";
    let delay = 300;
    const stream = new ReadableStream({
      async start(controller) {
        try {
          for (let i = 0; i < book.parts; i++) {
            let lastError = null;
            for (let attempt = 0; attempt < 4; attempt++) {
              try {
                const body = await ghRawStream(env, partPath(id, i));
                const reader = body.getReader();
                for (;;) {
                  const { done, value } = await reader.read();
                  if (done) break;
                  controller.enqueue(value);
                }
                lastError = null;
                break;
              } catch (e) {
                lastError = e;
                await new Promise(r => setTimeout(r, delay));
                delay *= 2;
              }
            }
            if (lastError) throw lastError;
          }
          controller.close();
        } catch (e) {
          controller.error(e);
        }
      }
    });
    return new Response(stream, {
      headers: {
        "Content-Type": ctype,
        "Content-Length": String(book.size_bytes),
        "Cache-Control": "private, no-store",
        "X-Book-Title": encodeURIComponent(book.title)
      }
    });
  }

  if (path === "/api/books/delete" && method === "POST") {
    await requireAdmin(request, env);
    const b = await readBody(request);
    const id = String(b.id || "");
    const book = await env.DB.prepare("SELECT parts, status FROM books WHERE id = ?").bind(id).first();
    if (!book) return err("图书不存在", 404);
    if (book.status !== "rejected") {
      for (let i = 0; i < book.parts; i++) await ghDeleteFile(env, partPath(id, i));
      await ghDeleteFile(env, `library/${id}/meta.json`);
    }
    await env.DB.prepare("DELETE FROM books WHERE id = ?").bind(id).run();
    await env.DB.prepare("DELETE FROM progress WHERE book_id = ?").bind(id).run();
    return json({ ok: true });
  }

  /* ----- 管理：审核申请 / 统计 ----- */
  if (path === "/api/admin/review" && method === "POST") {
    const admin = await requireAdmin(request, env);
    const b = await readBody(request);
    const id = String(b.id || "");
    const action = String(b.action || "");
    const book = await env.DB.prepare("SELECT id, parts, status FROM books WHERE id = ?").bind(id).first();
    if (!book || book.status !== "pending") return err("这条申请不存在或已处理", 404);
    const now = Date.now();
    if (action === "approve") {
      const category = String(b.category || "").trim().slice(0, 20);
      await env.DB.prepare(`UPDATE books SET status = 'published',
        category = CASE WHEN ? = '' THEN category ELSE ? END,
        reviewed_by = ?, reviewed_at = ? WHERE id = ?`)
        .bind(category, category, admin.username, now, id).run();
      return json({ ok: true, status: "published" });
    }
    if (action === "reject") {
      for (let i = 0; i < book.parts; i++) {
        try { await ghDeleteFile(env, partPath(id, i)); } catch { /* 文件删除失败不阻塞拒绝 */ }
      }
      try { await ghDeleteFile(env, `library/${id}/meta.json`); } catch { /* 忽略 */ }
      await env.DB.prepare("UPDATE books SET status = 'rejected', reviewed_by = ?, reviewed_at = ? WHERE id = ?")
        .bind(admin.username, now, id).run();
      return json({ ok: true, status: "rejected" });
    }
    return err("未知操作");
  }

  if (path === "/api/admin/stats" && method === "GET") {
    await requireAdmin(request, env);
    const { results: users } = await env.DB.prepare(`
      SELECT u.id, u.username, u.role, u.created_at,
        (SELECT COUNT(*) FROM progress p WHERE p.user_id = u.id) AS progress_rows,
        (SELECT MAX(p.updated_at) FROM progress p WHERE p.user_id = u.id) AS last_active
      FROM users u ORDER BY u.created_at ASC`).all();
    const { results: books } = await env.DB.prepare(`
      SELECT b.id, b.title, b.author, b.category, b.format, b.parts, b.source, b.uploaded_by, b.created_at,
        (SELECT COUNT(*) FROM progress p WHERE p.book_id = b.id AND p.progress > 0) AS readers,
        (SELECT ROUND(AVG(p.progress)) FROM progress p WHERE p.book_id = b.id) AS avg_progress
      FROM books b WHERE b.status = 'published' ORDER BY b.created_at DESC`).all();
    const { results: pending } = await env.DB.prepare(`
      SELECT id, title, author, category, format, size_bytes, parts, cover, quote, uploaded_by, created_at
      FROM books WHERE status = 'pending' ORDER BY created_at ASC`).all();
    return json({ users, books, pending });
  }

  /* ----- 阅读进度同步 ----- */
  if (path === "/api/progress" && method === "GET") {
    const user = await requireAuth(request, env);
    const { results } = await env.DB.prepare(
      "SELECT book_id, progress, location, favorite, updated_at FROM progress WHERE user_id = ?").bind(user.id).all();
    return json({ items: results });
  }

  if (path === "/api/progress/sync" && method === "POST") {
    const user = await requireAuth(request, env);
    const b = await readBody(request);
    const items = Array.isArray(b.items) ? b.items.slice(0, 200) : [];
    const now = Date.now();
    for (const item of items) {
      const bookId = String(item.bookId || "").slice(0, 80);
      if (!bookId) continue;
      const progress = Math.max(0, Math.min(100, Number(item.progress) || 0));
      const favorite = item.favorite ? 1 : 0;
      const location = typeof item.location === "string" ? item.location.slice(0, 2000) : JSON.stringify(item.location ?? "").slice(0, 2000);
      await env.DB.prepare(`INSERT INTO progress (user_id, book_id, progress, location, favorite, updated_at)
        VALUES (?,?,?,?,?,?)
        ON CONFLICT(user_id, book_id) DO UPDATE SET progress=excluded.progress, location=excluded.location,
          favorite=excluded.favorite, updated_at=excluded.updated_at`)
        .bind(user.id, bookId, progress, location, favorite, now).run();
    }
    return json({ ok: true, synced: items.length });
  }

  return err("接口不存在", 404);
}

/* ---------- 入口 ---------- */

export default {
  async fetch(request, env) {
    await ensureSchema(env);
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      try {
        const res = await handle(request, env);
        res.headers.set("X-Content-Type-Options", "nosniff");
        return res;
      } catch (e) {
        return json({ error: e.message || "服务器错误" }, e.status || 500);
      }
    }
    return env.ASSETS.fetch(request);
  }
};
