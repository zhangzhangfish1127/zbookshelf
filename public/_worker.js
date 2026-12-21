/**
 * ZBookshelf · Worker 后端（单文件）
 *
 * 存储设计：
 * - 结构化数据（用户、会话、图书元数据、阅读进度、存储设置）→ Cloudflare D1
 * - 图书文件 → 两种后端任选其一，可同时配置、按需切换：
 *     · s3：任意 S3 兼容对象存储（Filebase / Cloudflare R2 / Backblaze B2 / 自建 MinIO 等）
 *     · github：GitHub 私有仓库的 library/<bookId>/part-000…
 *   每本书的 books.storage 记录它实际放在哪边，读取时按记录走对应后端，因此两边可以长期混用。
 *   管理员在「管理员页面 → 存储设置」里选择新书存到哪边，也可以一键把书从一边迁到另一边。
 *
 * 图书状态（books.status）：
 * - published  已上架，所有登录用户都能在「图书馆」看到、加入自己的书架阅读
 * - pending    普通用户提交的申请，等待管理员审核，仅提交者和管理员可见
 * - rejected   管理员未通过，保留记录让提交者看到结果，文件已删除
 *
 * 环境变量：
 * - YAOQINGMA      邀请码；值为 FLASE/FALSE/false 或为空时免邀请码
 * - STORAGE_DRIVER 新书默认存到哪边：s3 或 github（可选；管理员页面选择后以页面选择为准）
 * - S3_ENDPOINT    对象存储地址，如 https://s3.filebase.io 或 https://<账号ID>.r2.cloudflarestorage.com
 * - S3_BUCKET      存储桶名称
 * - S3_ACCESS_KEY_ID / S3_SECRET_ACCESS_KEY  访问密钥（Filebase 控制台 → Access Keys 获取）
 * - S3_REGION      区域，Filebase / R2 填 auto（默认 auto），B2 填 bucket 所在区域
 * - S3_SIGN_PAYLOAD 设为 true 时对上传内容做真实 SHA-256 签名（默认不哈希，个别服务要求时再开启）
 * - GITHUB_TOKEN / GITHUB_REPO / GITHUB_BRANCH  GitHub 图书仓库（选 github 后端时必须配置）
 */

const PART_LIMIT = 20 * 1024 * 1024; // 对象存储分片 20MB（更小的分片便于浏览器并行上传、细粒度进度）
const GITHUB_PART_LIMIT = 20 * 1024 * 1024; // GitHub 单文件建议小于 50MB，且 contents API 需 base64，20MB 更稳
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
      author_nationality TEXT NOT NULL DEFAULT '', translator TEXT NOT NULL DEFAULT '',
      series TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT '其他', format TEXT NOT NULL,
      size_bytes INTEGER NOT NULL DEFAULT 0, parts INTEGER NOT NULL DEFAULT 1,
      cover TEXT NOT NULL DEFAULT 'upload', quote TEXT NOT NULL DEFAULT '',
      uploaded_by TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'published', source TEXT NOT NULL DEFAULT 'admin',
      reviewed_by TEXT NOT NULL DEFAULT '', reviewed_at INTEGER,
      storage TEXT NOT NULL DEFAULT 'github')`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS progress (
      user_id TEXT NOT NULL, book_id TEXT NOT NULL,
      progress REAL NOT NULL DEFAULT 0, location TEXT NOT NULL DEFAULT '',
      favorite INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, book_id))`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY, value TEXT NOT NULL)`),
    // 上传任务：记住这次上传选定的存储后端，避免中途管理员切换后分片写串
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS uploads (
      id TEXT PRIMARY KEY, driver TEXT NOT NULL, uploaded_by TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL)`)
  ]);
  // 旧库补列：已存在的 books 表缺少审核相关字段时逐条补上（重复执行会报 duplicate column，忽略即可）
  for (const sql of [
    "ALTER TABLE books ADD COLUMN status TEXT NOT NULL DEFAULT 'published'",
    "ALTER TABLE books ADD COLUMN source TEXT NOT NULL DEFAULT 'admin'",
    "ALTER TABLE books ADD COLUMN reviewed_by TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE books ADD COLUMN reviewed_at INTEGER",
    // 旧数据默认仍在 GitHub；迁移到另一边后改为 's3'；新上传的书写入时显式指定实际后端
    "ALTER TABLE books ADD COLUMN storage TEXT NOT NULL DEFAULT 'github'",
    // 图书信息扩展：作者国籍、译者、所属系列（均可选）
    "ALTER TABLE books ADD COLUMN author_nationality TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE books ADD COLUMN translator TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE books ADD COLUMN series TEXT NOT NULL DEFAULT ''"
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

/* ---------- 存储后端一：GitHub 私有仓库 ---------- */

function ghConfigured(env) {
  return Boolean((env.GITHUB_REPO || "").trim() && (env.GITHUB_TOKEN || "").trim());
}

function ghConfig(env) {
  const repo = (env.GITHUB_REPO || "").trim();
  const token = (env.GITHUB_TOKEN || "").trim();
  if (!repo || !token) throw Object.assign(new Error("服务器未配置 GitHub 图书仓库：需要 GITHUB_REPO、GITHUB_TOKEN"), { status: 500 });
  return {
    repo, token,
    branch: (env.GITHUB_BRANCH || "main").trim(),
    // 可选：GitHub Enterprise 或本地测试用的自定义地址
    apiBase: (env.GITHUB_API_BASE || "https://api.github.com").trim().replace(/\/+$/, ""),
    rawBase: (env.GITHUB_RAW_BASE || "https://raw.githubusercontent.com").trim().replace(/\/+$/, "")
  };
}

async function ghFetch(env, path, init = {}) {
  const { repo, token, apiBase } = ghConfig(env);
  const res = await fetch(`${apiBase}/repos/${repo}${path}`, {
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

async function ghDeleteFile(env, path) {
  const sha = await ghGetFileSha(env, path);
  if (!sha) return;
  const res = await ghFetch(env, `/contents/${encodeURI(path)}`, {
    method: "DELETE",
    body: JSON.stringify({ message: `zbookshelf: remove ${path}`, sha, branch: ghConfig(env).branch })
  });
  if (!res.ok && res.status !== 404) throw new Error(`GitHub 删除失败 (${res.status})`);
}

function githubErrorText(status, text) {
  let message = "";
  try { message = JSON.parse(text).message || ""; } catch { message = (text || "").slice(0, 160); }
  if (status === 401 || status === 403) return `Token 无权限或配额用尽${message ? ` · ${message}` : ""}`;
  if (status === 404) return `仓库或分支不存在${message ? ` · ${message}` : ""}`;
  if (status === 422) return `文件冲突或过大${message ? ` · ${message}` : ""}`;
  return message || `HTTP ${status}`;
}

/** 写入（或覆盖）仓库里的一个文件，内容用 base64 传入 */
async function ghPutFile(env, path, contentB64, message) {
  const { branch } = ghConfig(env);
  const sha = await ghGetFileSha(env, path);
  const body = { message, content: contentB64, branch };
  if (sha) body.sha = sha;
  const res = await ghFetch(env, `/contents/${encodeURI(path)}`, { method: "PUT", body: JSON.stringify(body) });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`GitHub 写入失败 (${res.status})：${githubErrorText(res.status, text)}`);
  }
}

async function ghFileExists(env, path) {
  const res = await ghFetch(env, `/contents/${encodeURI(path)}?ref=${encodeURIComponent(ghConfig(env).branch)}`);
  return res.ok;
}

async function ghRawStream(env, path) {
  const { repo, token, branch, rawBase } = ghConfig(env);
  const url = `${rawBase}/${repo}/${branch}/${path.split("/").map(encodeURIComponent).join("/")}`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, "User-Agent": "zbookshelf" } });
  if (!res.ok || !res.body) throw new Error(`图书文件读取失败 (${res.status})`);
  return res.body;
}

function partPath(bookId, index) { return `library/${bookId}/part-${String(index).padStart(3, "0")}`; }

/* ---------- S3 兼容对象存储客户端（AWS Signature V4） ---------- */

const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

function s3Configured(env) {
  return Boolean((env.S3_ENDPOINT || "").trim() && (env.S3_BUCKET || "").trim()
    && (env.S3_ACCESS_KEY_ID || env.S3_ACCESS_KEY || "").trim()
    && (env.S3_SECRET_ACCESS_KEY || env.S3_SECRET_KEY || "").trim());
}

function s3Config(env) {
  const endpoint = (env.S3_ENDPOINT || "").trim().replace(/\/+$/, "");
  const bucket = (env.S3_BUCKET || "").trim();
  const accessKey = (env.S3_ACCESS_KEY_ID || env.S3_ACCESS_KEY || "").trim();
  const secretKey = (env.S3_SECRET_ACCESS_KEY || env.S3_SECRET_KEY || "").trim();
  const region = (env.S3_REGION || "auto").trim() || "auto";
  if (!endpoint || !bucket || !accessKey || !secretKey) {
    throw Object.assign(new Error(
      "服务器未配置对象存储：需要 S3_ENDPOINT、S3_BUCKET、S3_ACCESS_KEY_ID、S3_SECRET_ACCESS_KEY"), { status: 500 });
  }
  return { endpoint, bucket, accessKey, secretKey, region };
}

function hexOf(buffer) {
  return [...new Uint8Array(buffer)].map(b => b.toString(16).padStart(2, "0")).join("");
}

async function hmacSha256(keyBytes, data) {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const payload = typeof data === "string" ? enc.encode(data) : data;
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, payload));
}

/**
 * 给 S3 请求做 SigV4 签名并发出。路径风格（endpoint/bucket/key），兼容 Filebase、R2、B2、MinIO。
 * 无 body 的请求用空串哈希；PUT 默认用 UNSIGNED-PAYLOAD（免去对 50MB 分片做哈希的 CPU 开销）。
 */
async function s3Request(env, method, key, options = {}) {
  const config = s3Config(env);
  const safeKey = String(key).split("/").map(encodeURIComponent).join("/");
  const url = new URL(`${config.endpoint}/${encodeURIComponent(config.bucket)}/${safeKey}`);
  const body = options.body;
  const payloadHash = options.payloadHash || (body ? "UNSIGNED-PAYLOAD" : EMPTY_SHA256);
  const now = new Date();
  const amzDate = now.toISOString().replace(/\.\d{3}Z$/, "Z").replace(/[-:]/g, "");
  const dateStamp = amzDate.slice(0, 8);

  const signedHeaderNames = ["host", "x-amz-content-sha256", "x-amz-date"];
  if (options.contentType) signedHeaderNames.push("content-type");
  signedHeaderNames.sort();
  const headerValues = {
    host: url.host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
    "content-type": options.contentType || ""
  };
  const canonicalHeaders = signedHeaderNames.map(name => `${name}:${headerValues[name]}\n`).join("");
  const signedHeaders = signedHeaderNames.join(";");
  const canonicalRequest = [method, url.pathname, "", canonicalHeaders, signedHeaders, payloadHash].join("\n");

  const scope = `${dateStamp}/${config.region}/s3/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope,
    hexOf(await crypto.subtle.digest("SHA-256", enc.encode(canonicalRequest)))].join("\n");
  const kDate = await hmacSha256(enc.encode(`AWS4${config.secretKey}`), dateStamp);
  const kRegion = await hmacSha256(kDate, config.region);
  const kService = await hmacSha256(kRegion, "s3");
  const kSigning = await hmacSha256(kService, "aws4_request");
  const signature = hexOf(await hmacSha256(kSigning, stringToSign));

  const headers = {
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
    Authorization: `AWS4-HMAC-SHA256 Credential=${config.accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
  };
  if (options.contentType) headers["Content-Type"] = options.contentType;
  return fetch(url.toString(), { method, headers, body });
}

function s3ErrorText(status, text) {
  const code = /<Code>([^<]+)<\/Code>/.exec(text || "");
  const message = /<Message>([^<]+)<\/Message>/.exec(text || "");
  if (code || message) return `${code ? code[1] : status}${message ? ` · ${message[1]}` : ""}`;
  const plain = (text || "").replace(/<[^>]+>/g, " ").trim();
  return plain ? plain.slice(0, 160) : `HTTP ${status}`;
}

async function s3PutObject(env, key, data, contentType = "application/octet-stream") {
  let res = await s3Request(env, "PUT", key, { body: data, contentType });
  if (!res.ok && (res.status === 400 || res.status === 403) && String(env.S3_SIGN_PAYLOAD || "").toLowerCase() !== "true") {
    // 个别服务要求校验内容哈希：拿到真实 SHA-256 后再试一次
    const bytes = data instanceof ArrayBuffer ? data : (data.buffer ? data.buffer : data);
    const digest = hexOf(await crypto.subtle.digest("SHA-256", bytes));
    res = await s3Request(env, "PUT", key, { body: data, contentType, payloadHash: digest });
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`对象存储写入失败 (${res.status})：${s3ErrorText(res.status, text)}`);
  }
}

async function s3GetStream(env, key) {
  const res = await s3Request(env, "GET", key);
  if (res.status === 404) throw Object.assign(new Error("书本分片在对象存储里不存在"), { status: 404 });
  if (!res.ok || !res.body) throw new Error(`对象存储读取失败 (${res.status})`);
  return res.body;
}

async function s3HeadObject(env, key) {
  const res = await s3Request(env, "HEAD", key);
  return res.ok;
}

async function s3DeleteObject(env, key) {
  const res = await s3Request(env, "DELETE", key);
  if (!res.ok && res.status !== 404) throw new Error(`对象存储删除失败 (${res.status})`);
}

async function s3GetBuffer(env, key) {
  const res = await s3Request(env, "GET", key);
  if (res.status === 404) throw Object.assign(new Error("书本分片在对象存储里不存在"), { status: 404 });
  if (!res.ok) throw new Error(`对象存储读取失败 (${res.status})`);
  return await res.arrayBuffer();
}

/* ---------- 存储后端选择（s3 / github 可同时配置、随时切换） ---------- */

function normalizeDriver(value) {
  const v = String(value || "").trim().toLowerCase();
  return v === "github" || v === "s3" ? v : "";
}

function driverConfigured(env, driver) {
  return driver === "github" ? ghConfigured(env) : s3Configured(env);
}

function driverLabel(driver) {
  return driver === "github" ? "GitHub 仓库" : "对象存储";
}

function driverMissingMessage(driver) {
  return driver === "github"
    ? "服务器未配置 GitHub 图书仓库：需要 GITHUB_REPO、GITHUB_TOKEN"
    : "服务器未配置对象存储：需要 S3_ENDPOINT、S3_BUCKET、S3_ACCESS_KEY_ID、S3_SECRET_ACCESS_KEY";
}

function partLimitFor(driver) {
  return driver === "github" ? GITHUB_PART_LIMIT : PART_LIMIT;
}

async function getSetting(env, key) {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first().catch(() => null);
  return row ? row.value : "";
}

async function setSetting(env, key, value) {
  await env.DB.prepare(`INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(key, value).run();
}

/**
 * 当前新书用哪个后端：管理员页面保存的选择 > 环境变量 STORAGE_DRIVER > 自动（配了 S3 就 S3，否则 GitHub）。
 * 选中的后端必须已配置，否则自动退回另一个可用的。
 */
async function activeDriver(env) {
  const saved = normalizeDriver(await getSetting(env, "storage_driver"));
  if (saved && driverConfigured(env, saved)) return saved;
  const fromEnv = normalizeDriver(env.STORAGE_DRIVER);
  if (fromEnv && driverConfigured(env, fromEnv)) return fromEnv;
  if (s3Configured(env)) return "s3";
  if (ghConfigured(env)) return "github";
  throw Object.assign(new Error("服务器未配置图书存储：请配置 S3_*（Filebase / R2 等对象存储）或 GITHUB_REPO + GITHUB_TOKEN（GitHub 仓库）"), { status: 500 });
}

async function uploadDriver(env, id) {
  const job = await env.DB.prepare("SELECT driver FROM uploads WHERE id = ?").bind(id).first();
  return job ? normalizeDriver(job.driver) : "";
}

/** 把分片写到指定后端 */
async function writePart(env, driver, bookId, index, buffer) {
  const key = partPath(bookId, index);
  if (driver === "github") {
    await ghPutFile(env, key, bytesToB64(new Uint8Array(buffer)), `zbookshelf: upload ${bookId} part ${index}`);
  } else {
    await s3PutObject(env, key, buffer);
  }
}

async function partExists(env, driver, bookId, index) {
  const key = partPath(bookId, index);
  return driver === "github" ? ghFileExists(env, key) : s3HeadObject(env, key);
}

async function downloadPart(env, driver, bookId, index) {
  const key = partPath(bookId, index);
  if (driver === "github") {
    const { repo, token, branch, rawBase } = ghConfig(env);
    const res = await fetch(`${rawBase}/${repo}/${branch}/${key}`,
      { headers: { Authorization: `Bearer ${token}`, "User-Agent": "zbookshelf" } });
    if (res.status === 404) throw new Error("GitHub 仓库里缺少分片");
    if (!res.ok) throw new Error(`读取 GitHub 仓库失败 (${res.status})`);
    return await res.arrayBuffer();
  }
  return await s3GetBuffer(env, key);
}

async function deletePart(env, driver, bookId, index) {
  const key = partPath(bookId, index);
  if (driver === "github") await ghDeleteFile(env, key);
  else await s3DeleteObject(env, key);
}

/** 删除某本书的全部对象：按记录里的存储位置删，顺带清理另一边的残留（忽略失败） */
async function removeBookFiles(env, book) {
  const parts = Math.max(0, Number(book.parts) || 0);
  const legacy = normalizeDriver(book.storage) === "github";
  for (let i = 0; i < parts; i++) {
    const key = partPath(book.id, i);
    if (legacy) {
      await ghDeleteFile(env, key);
      if (s3Configured(env)) { try { await s3DeleteObject(env, key); } catch { /* 忽略 */ } }
    } else {
      await s3DeleteObject(env, key);
      if (ghConfigured(env)) { try { await ghDeleteFile(env, key); } catch { /* 忽略 */ } }
    }
  }
  if (ghConfigured(env)) { try { await ghDeleteFile(env, `library/${book.id}/meta.json`); } catch { /* 旧版遗留元数据 */ } }
}

async function readBody(request) {
  try { return await request.json(); } catch { return {}; }
}

/** 统一的图书信息字段清洗：书名、作者必填；国籍 / 译者 / 系列选填 */
function cleanBookMeta(b = {}) {
  return {
    title: String(b.title || "").trim().slice(0, 80),
    author: String(b.author || "").trim().slice(0, 60),
    nationality: String(b.authorNationality ?? b.nationality ?? "").trim().slice(0, 40),
    translator: String(b.translator || "").trim().slice(0, 60),
    series: String(b.series || "").trim().slice(0, 80)
  };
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
      `SELECT id, title, author, author_nationality, translator, series, category, format, size_bytes, parts, cover, quote, source, uploaded_by, created_at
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
    if (!id) return err("缺少图书编号");
    const meta = cleanBookMeta(b);
    if (!meta.title) return err("书名不能为空");
    if (!meta.author) return err("作者不能为空");
    const book = await env.DB.prepare("SELECT id FROM books WHERE id = ?").bind(id).first();
    if (!book) return err("图书不存在", 404);
    await env.DB.prepare(`UPDATE books SET title = ?, author = ?, author_nationality = ?, translator = ?, series = ? WHERE id = ?`)
      .bind(meta.title, meta.author, meta.nationality, meta.translator, meta.series, id).run();
    return json({ ok: true, id, ...meta });
  }

  /* ----- 上传流程：管理员直接上架，普通用户进入待审 ----- */
  if (path === "/api/books/init" && method === "POST") {
    const user = await requireAuth(request, env);
    const b = await readBody(request);
    const size = Math.max(0, Number(b.sizeBytes) || 0);
    const format = String(b.format || "").toUpperCase();
    if (!["EPUB", "PDF", "TXT", "MD", "HTML", "RTF", "FB2", "DOCX"].includes(format)) return err("不支持的图书格式");
    if (!size || size > MAX_BOOK_SIZE) return err(`文件大小需在 1B 到 ${MAX_BOOK_SIZE / 1024 / 1024}MB 之间`);
    const driver = await activeDriver(env);
    if (!driverConfigured(env, driver)) throw Object.assign(new Error(driverMissingMessage(driver)), { status: 500 });
    const partLimit = partLimitFor(driver);
    const parts = Math.max(1, Math.ceil(size / partLimit));
    if (parts > 99) return err("文件分片过多，请压缩或拆分后再上传");
    const id = randomId("b");
    // 记住本次上传用哪个后端，并顺手清掉一天前的残留上传记录
    await env.DB.batch([
      env.DB.prepare("DELETE FROM uploads WHERE created_at < ?").bind(Date.now() - 86400000),
      env.DB.prepare("INSERT INTO uploads (id, driver, uploaded_by, created_at) VALUES (?,?,?,?)")
        .bind(id, driver, user.username, Date.now())
    ]);
    return json({ id, parts, partLimit, driver });
  }

  if (path === "/api/books/part" && method === "POST") {
    const user = await requireAuth(request, env);
    const id = url.searchParams.get("id") || "";
    const index = Number(url.searchParams.get("index"));
    if (!/^b-[\w-]+$/.test(id)) return err("无效的上传 ID");
    if (!Number.isInteger(index) || index < 0 || index > 99) return err("无效的分片序号");
    const existing = await env.DB.prepare("SELECT uploaded_by, status, storage FROM books WHERE id = ?").bind(id).first();
    if (existing) {
      if (existing.status === "published") return err("这本书已上架，不能覆盖文件", 409);
      if (existing.uploaded_by !== user.username && user.role !== "admin") return err("无权修改这本书", 403);
    }
    const driver = await uploadDriver(env, id)
      || normalizeDriver(existing && existing.storage)
      || await activeDriver(env);
    if (!driverConfigured(env, driver)) throw Object.assign(new Error(driverMissingMessage(driver)), { status: 500 });
    const buf = await request.arrayBuffer();
    if (!buf.byteLength) return err("分片内容为空");
    if (buf.byteLength > partLimitFor(driver) * 1.4) return err("分片超过大小限制");
    await writePart(env, driver, id, index, buf);
    if (existing && existing.storage !== driver) {
      await env.DB.prepare("UPDATE books SET storage = ? WHERE id = ?").bind(driver, id).run();
    }
    return json({ ok: true, index, driver });
  }

  if (path === "/api/books/finalize" && method === "POST") {
    const user = await requireAuth(request, env);
    const b = await readBody(request);
    const id = String(b.id || "");
    const meta = cleanBookMeta(b);
    if (!/^b-[\w-]+$/.test(id)) return err("无效的上传信息");
    if (!meta.title) return err("书名不能为空");
    if (!meta.author) return err("作者不能为空");
    const parts = Math.max(1, Math.min(99, Number(b.parts) || 1));
    const format = String(b.format || "TXT").toUpperCase();
    const isAdmin = user.role === "admin";
    const status = isAdmin ? "published" : "pending";
    const source = isAdmin ? "admin" : "user";
    const existing = await env.DB.prepare("SELECT id, uploaded_by, storage FROM books WHERE id = ?").bind(id).first();
    const driver = await uploadDriver(env, id)
      || normalizeDriver(existing && existing.storage)
      || await activeDriver(env);
    if (!driverConfigured(env, driver)) throw Object.assign(new Error(driverMissingMessage(driver)), { status: 500 });
    // 分片齐全才允许写入图书信息，避免把缺文件的书上架
    for (let i = 0; i < parts; i++) {
      if (!(await partExists(env, driver, id, i))) {
        return err(`第 ${i + 1} 个分片没有上传成功，请重新上传这本书`);
      }
    }
    if (existing) {
      if (existing.uploaded_by !== user.username && !isAdmin) return err("无权修改这本书", 403);
      await env.DB.prepare(`UPDATE books SET title = ?, author = ?, author_nationality = ?, translator = ?, series = ?,
        category = ?, format = ?, size_bytes = ?, parts = ?, cover = ?, quote = ?, status = ?, source = ?, storage = ?
        WHERE id = ?`)
        .bind(meta.title, meta.author, meta.nationality, meta.translator, meta.series,
          String(b.category || "其他").trim().slice(0, 20), format,
          Number(b.sizeBytes) || 0, parts, String(b.cover || "upload").slice(0, 20),
          String(b.quote || "").slice(0, 120), status, source, driver, id).run();
    } else {
      await env.DB.prepare(`INSERT INTO books (id, title, author, author_nationality, translator, series,
        category, format, size_bytes, parts, cover, quote, uploaded_by, created_at, status, source, storage)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .bind(id, meta.title, meta.author, meta.nationality, meta.translator, meta.series,
          String(b.category || "其他").trim().slice(0, 20), format,
          Number(b.sizeBytes) || 0, parts, String(b.cover || "upload").slice(0, 20),
          String(b.quote || "").slice(0, 120), user.username, Date.now(), status, source, driver).run();
    }
    await env.DB.prepare("DELETE FROM uploads WHERE id = ?").bind(id).run();
    return json({ ok: true, id, status, driver });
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
    const legacy = normalizeDriver(book.storage) === "github";
    if (legacy && !ghConfigured(env)) {
      return err("这本书存放在 GitHub 仓库，但服务器未配置 GITHUB_REPO / GITHUB_TOKEN，暂时无法读取", 409);
    }
    if (!legacy && !s3Configured(env)) {
      return err("这本书存放在对象存储，但服务器未配置 S3_* 变量，暂时无法读取", 409);
    }
    let delay = 300;
    const openPart = async index => {
      let lastError = null;
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          return legacy ? await ghRawStream(env, partPath(id, index)) : await s3GetStream(env, partPath(id, index));
        } catch (e) {
          lastError = e;
          if (attempt < 3) { await new Promise(r => setTimeout(r, delay)); delay *= 2; }
        }
      }
      throw lastError;
    };
    const headers = {
      "Content-Type": ctype,
      "Content-Length": String(book.size_bytes),
      "Cache-Control": "private, no-store",
      "X-Book-Title": encodeURIComponent(book.title)
    };
    const totalParts = Math.max(1, Number(book.parts) || 1);
    if (totalParts <= 1) {
      // 单片图书直接把上游响应流交给浏览器，少一次中转，下载更快
      const body = await openPart(0);
      return new Response(body, { headers });
    }
    // 多片图书：读取当前片时预取下一片，掩盖逐片请求的首字节延迟
    let pending = openPart(0);
    pending.catch(() => {});
    const stream = new ReadableStream({
      async start(controller) {
        try {
          for (let i = 0; i < totalParts; i++) {
            const body = await pending;
            if (i + 1 < totalParts) {
              pending = openPart(i + 1);
              pending.catch(() => {});
            }
            const reader = body.getReader();
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              controller.enqueue(value);
            }
          }
          controller.close();
        } catch (e) {
          controller.error(e);
        }
      }
    });
    return new Response(stream, { headers });
  }

  if (path === "/api/books/delete" && method === "POST") {
    await requireAdmin(request, env);
    const b = await readBody(request);
    const id = String(b.id || "");
    const book = await env.DB.prepare("SELECT id, parts, status, storage FROM books WHERE id = ?").bind(id).first();
    if (!book) return err("图书不存在", 404);
    if (book.status !== "rejected") {
      await removeBookFiles(env, book);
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
    const book = await env.DB.prepare("SELECT id, parts, status, storage FROM books WHERE id = ?").bind(id).first();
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
      try { await removeBookFiles(env, book); } catch { /* 文件删除失败不阻塞拒绝 */ }
      await env.DB.prepare("UPDATE books SET status = 'rejected', reviewed_by = ?, reviewed_at = ? WHERE id = ?")
        .bind(admin.username, now, id).run();
      return json({ ok: true, status: "rejected" });
    }
    return err("未知操作");
  }

  /* ----- 管理：存储迁移（在两种后端之间互相搬运） ----- */
  if (path === "/api/admin/storage/migrate" && method === "POST") {
    await requireAdmin(request, env);
    const b = await readBody(request);
    const target = normalizeDriver(b.to) || await activeDriver(env);
    const source = target === "s3" ? "github" : "s3";
    if (!driverConfigured(env, target)) return err(driverMissingMessage(target), 400);
    if (!driverConfigured(env, source)) return err(`没有配置${driverLabel(source)}，无法从${driverLabel(source)}复制文件`, 400);
    // 被拒绝的书文件早已删除，直接改标记，不必复制
    await env.DB.prepare("UPDATE books SET storage = ? WHERE storage = ? AND status = 'rejected'").bind(target, source).run();
    const { results } = await env.DB.prepare(
      "SELECT id, parts FROM books WHERE storage = ? ORDER BY created_at ASC").bind(source).all();
    if (!results.length) return json({ ok: true, migrated: 0, remaining: 0, target });
    let budget = 40; // 每次调用限制子请求数（免费套餐每个请求 50 次）
    let migrated = 0, lastError = null;
    for (const book of results) {
      const parts = Math.max(1, Number(book.parts) || 1);
      // 每片：复制 2 次子请求 + 清理源端约 2 次
      if (budget < parts * 4 + 3) { lastError = `《${book.id}》分片过多（${parts} 片），请重试或改用其他方式迁移`; break; }
      try {
        for (let i = 0; i < parts; i++) {
          const buf = await downloadPart(env, source, book.id, i);
          await writePart(env, target, book.id, i, buf);
          budget -= 2;
        }
        await env.DB.prepare("UPDATE books SET storage = ? WHERE id = ?").bind(target, book.id).run();
        migrated++;
        budget -= 1;
        // 已切换到目标后端，顺手删掉源端副本释放空间（删除失败不影响阅读）
        for (let i = 0; i < parts; i++) {
          try { await deletePart(env, source, book.id, i); } catch { /* 忽略残留 */ }
          budget -= 2;
        }
        if (source === "github") {
          try { await ghDeleteFile(env, `library/${book.id}/meta.json`); } catch { /* 旧版遗留 */ }
          budget -= 2;
        }
      } catch (e) {
        lastError = e.message || "迁移失败";
        break;
      }
    }
    if (!migrated && lastError) return err(`迁移失败：${lastError}`, 502);
    return json({ ok: true, migrated, remaining: results.length - migrated, target, error: lastError || undefined });
  }

  /* ----- 管理：选择新书存储后端（s3 / github） ----- */
  if (path === "/api/admin/storage/driver" && method === "POST") {
    await requireAdmin(request, env);
    const b = await readBody(request);
    const driver = normalizeDriver(b.driver);
    if (!driver) return err("存储类型只能是 github 或 s3");
    if (!driverConfigured(env, driver)) return err(driverMissingMessage(driver), 400);
    await setSetting(env, "storage_driver", driver);
    return json({ ok: true, driver });
  }

  if (path === "/api/admin/stats" && method === "GET") {
    await requireAdmin(request, env);
    const { results: users } = await env.DB.prepare(`
      SELECT u.id, u.username, u.role, u.created_at,
        (SELECT COUNT(*) FROM progress p WHERE p.user_id = u.id) AS progress_rows,
        (SELECT MAX(p.updated_at) FROM progress p WHERE p.user_id = u.id) AS last_active
      FROM users u ORDER BY u.created_at ASC`).all();
    const { results: books } = await env.DB.prepare(`
      SELECT b.id, b.title, b.author, b.author_nationality, b.translator, b.series, b.category, b.format, b.parts, b.source, b.uploaded_by, b.created_at,
        (SELECT COUNT(*) FROM progress p WHERE p.book_id = b.id AND p.progress > 0) AS readers,
        (SELECT ROUND(AVG(p.progress)) FROM progress p WHERE p.book_id = b.id) AS avg_progress
      FROM books b WHERE b.status = 'published' ORDER BY b.created_at DESC`).all();
    const { results: pending } = await env.DB.prepare(`
      SELECT id, title, author, author_nationality, translator, series, category, format, size_bytes, parts, cover, quote, uploaded_by, created_at
      FROM books WHERE status = 'pending' ORDER BY created_at ASC`).all();
    const { results: storageRows } = await env.DB.prepare(
      "SELECT storage, COUNT(*) AS n, COALESCE(SUM(size_bytes), 0) AS bytes FROM books WHERE status != 'rejected' GROUP BY storage").all();
    const storage = {
      active: await activeDriver(env).catch(() => ""),
      savedDriver: normalizeDriver(await getSetting(env, "storage_driver")),
      envDriver: normalizeDriver(env.STORAGE_DRIVER),
      s3Configured: s3Configured(env), githubConfigured: ghConfigured(env),
      s3Count: 0, s3Bytes: 0, githubCount: 0, githubBytes: 0
    };
    for (const row of storageRows) {
      if (row.storage === "github") { storage.githubCount = row.n; storage.githubBytes = row.bytes; }
      else { storage.s3Count += row.n; storage.s3Bytes += row.bytes; }
    }
    return json({ users, books, pending, storage });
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
