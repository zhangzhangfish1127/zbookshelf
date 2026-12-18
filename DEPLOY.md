# ZBookshelf · Cloudflare Pages 部署指南

> 只有 iPad、没有电脑和命令行？看 [DEPLOY-IPAD.md](./DEPLOY-IPAD.md)，全程 Safari 网页操作即可完成。

## 架构

- **前端**：`public/` 下的纯静态页面（index.html / styles.css / app.js）
- **后端**：`public/_worker.js`（Pages 高级模式 Worker，处理全部 `/api/*`）
- **结构化数据**：Cloudflare D1（用户、会话、图书元数据、阅读进度）
- **图书文件**：GitHub 仓库 `library/<bookId>/part-000...`，超过 50MB 自动分片

## 一、准备 GitHub 图书仓库

1. 在 GitHub 新建一个仓库（如 `my-books`），可以是**私有仓库**
2. 生成 Token：[GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens](https://github.com/settings/personal-access-tokens/new)
   - Repository access：只授权图书仓库
   - Permissions：**Contents → Read and write**
3. 记下 `GITHUB_TOKEN`、`GITHUB_REPO`（格式 `owner/repo`）

## 二、创建 D1 数据库

```bash
npm i -g wrangler
wrangler login
wrangler d1 create zbookshelf-db
```

把返回的 `database_id` 填进 `wrangler.jsonc` 的 `database_id` 字段。

## 三、推送代码到 GitHub

```bash
git init
git add .
git commit -m "zbookshelf"
git remote add origin https://github.com/<你的账号>/<仓库名>.git
git push -u origin main
```



> `.dev.vars` 已被 gitignore，不会泄露本地密钥。

## 四、连接 Cloudflare Pages

1. [Cloudflare Dashboard](https://dash.cloudflare.com) → **Workers & Pages** → **Create** → **Pages** → **Connect to Git**
2. 选择刚推送的仓库，构建配置**保持默认即可**（`wrangler.jsonc` 已声明 `pages_build_output_dir: "public"`，构建命令留空）
3. 部署一次（会失败，因为缺少环境变量，正常）

## 五、配置环境变量

Pages 项目 → **Settings** → **Variables and Secrets**：

| 变量              | 类型         | 说明                                                     |
| --------------- | ---------- | ------------------------------------------------------ |
| `YAOQINGMA`     | Secret/明文  | 邀请码。`FLASE`/`FALSE`/`false`/留空 = 免邀请码；其他任意值 = 注册必须填写该值 |
| `GITHUB_TOKEN`  | **Secret** | 第一步生成的 fine-grained PAT                                |
| `GITHUB_REPO`   | 明文         | 图书仓库，如 `zhangsan/my-books`                             |
| `GITHUB_BRANCH` | 明文         | 分支，默认 `main`                                           |

保存后 **Retry deployment**。

## 六、初始化

部署成功后打开站点，**第一个注册的账号自动成为管理员**（注册同样需要邀请码，如果设置了的话）。之后注册的均为读者。

- 管理员：上传图书（>50MB 自动分片）、删除图书、查看用户列表与阅读统计
- 读者：阅读、收藏、书签、进度全部云端同步

## 本地开发

```bash
cp .dev.vars.example .dev.vars   # 填写变量
wrangler pages dev public
```

首次注册即管理员；D1 表结构会在首次请求时自动创建（`CREATE TABLE IF NOT EXISTS`），无需手动迁移。
