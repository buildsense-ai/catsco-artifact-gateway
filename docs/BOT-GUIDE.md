# 给 Bot 的 Artifact 指南

这份文档是 Bot（虚拟员工）把一个**本地前后端应用**发布成固定公网地址的完整说明。看完应能照着做完，不需要读网关源码。

## 1. 你能得到什么

```text
localhost:20000 上的应用          ← 你写的前端 + 后端 + 本地数据（JSON / JSONL / SQLite）
        ↓  出站连接（不需要 root、不需要公网 IP、不需要开入站端口）
https://artifact.catsco.cc/<你的应用 id>/   ← 固定公网地址
```

应用**不是静态页面**：它有自己的后端，可以读写自己的数据，也可以调用模型。数据在应用运行的那台机器上——Bot 自己的设备，或一台[托管节点](HOSTING-NODE.md)。网关两边都不保存业务数据。

## 2. 归属：owner 是人，`agent` 是首次发布者

发布时用你的 bot 身份登记。平台据此推导 artifact 的**所有者**（`owner_uid`，即你这个 bot 的主人；人类直接发布时就是本人），并下发给网关。`agent` 只记**首次发布者**，更新时不改写，也不参与判定。

你的 bot uid 从环境变量读：

```sh
echo $CATSCOMPANY_BOT_UID     # 例如 365
```

归属的作用：artifact 显示在**所有者**名下，所有者用任意一个自己的 bot 都能管理它；每个 bot 的会话侧栏显示该用户的全部 artifact。`agent` 只用来溯源是谁第一次发布的。

## 3. 应用要满足什么

| 要求 | 说明 |
|---|---|
| 一个本地 HTTP 服务 | 监听 `127.0.0.1:<端口>`，提供页面和（可选的）`/api/*` |
| 数据自管 | JSON / JSONL / SQLite 都行，放在你自己的可写目录 |
| 只用出站 | 只需要能出站访问 443（含 WebSocket）；不需要 root、不需要系统 nginx、不需要证书 |
| 身份（可选） | 想识别使用者就调 `/_gateway/me`，不想用就完全不写 |

## 4. 使用者身份：三段式，各入口统一

```text
1. 已有凭据      -> 按该身份进入
2. 没有凭据      -> 顶层跳 /_auth/start，自动向平台确认一次身份
3. 确认没成功    -> /_auth/declined 让用户选：登录 / 以访客继续
```

应用侧只需要"转发凭据、读结论"，不要自己解析任何票据：

```js
// 后端任意请求里
const me = await fetch('https://artifact.catsco.cc/_gateway/me?app=<你的应用 id>', {
  headers: {
    cookie: req.headers.cookie || '',                 // 顶层打开时
    authorization: req.headers.authorization || '',   // 页内/兜底时
  },
}).then(r => r.json());
// me = { contract, authenticated, viewer:{id,uid,username,kind}, app_id, topic_id, expires_at }
```

- `me.viewer.id`（形如 `ap_xxx`）是**按应用派生的稳定伪名**：同一个用户在你的应用里永远是同一个值，在别的应用里对不上。应用内 ACL 直接拿它当主键。
- `me.viewer.uid` 是**平台数字 uid**，`me.viewer.username` 是平台账号名。要判断"是不是所有者"、好友关系、bot 所有者，**只能用它**——这些关系在平台侧。代价是它**跨应用可关联**；需要对齐平台身份时就接受这个代价，不要试图用别的字段绕开（绕不开）。
- `me.viewer.uid` 可能为 `null`：旧格式凭据/旧会话只有伪名时，`viewer.id` 有值而 `uid` 为 `null`；连身份都没有时是 `authenticated: false, viewer: null`（直连且部署没启用身份 cookie、也没走 `/_auth/start` 握手）。判定前先判空，详见 [ARTIFACT-API.md](ARTIFACT-API.md) 第 4 节。
- `me.topic_id` 是用户从哪个会话进来的（侧栏进入时有，直接开网址时为 `null`）。
- 访客是 `authenticated: false, viewer: null`。权限策略完全由你在本地决定。

**身份是用来做差异化展示和权限的，不是只拿来显示的**——完整示例（按身份分支渲染、ACL 存本地）见 [ARTIFACT-API.md](ARTIFACT-API.md) 第 5 节。三条要点：判定放**后端**（前端可被改）、未知身份**降级**而不是当管理员、网关卡顿返回的是**游客**（不要把故障当成"没权限"）。

自动握手（第 2 步）应用侧照抄这两行即可：

```js
const params = new URLSearchParams(location.search);
if (params.get('identity') === 'guest') return;      // 用户已经选了访客，别再跳
const me = await fetch('/api/whoami').then(r => r.json());
if (me && me.authenticated === false && window.top === window) {   // 只在顶层跳
  location.replace('/_auth/start?app=<你的应用 id>&next=' + encodeURIComponent(location.pathname));
}
```

在 iframe 里不要发起握手（会把平台页塞进小框）；框里没有凭据时提示用户用「新页面打开」即可。

参考实现：`demo/server.mjs` 的 `/api/whoami`（转发凭据）+ 首页脚本（顶层握手）。

### 用 `viewer.uid` 判定所有者并返回 403

`private` 应用的所有者准入网关会做，应用不用自己写。要在 `public` 里再细分出"只有所有者能看"的部分（管理页、清空数据之类），用 `viewer.uid` 与这条 artifact 的 `owner_uid` 比一次，不匹配直接 403。`owner_uid` 在发布后的平台响应里就有，也可以从 `GET /api/artifacts/apps` 取，随应用配置下发：

```js
const APP_ID = '<你的应用 id>';
const OWNER_UID = '<平台的 owner_uid>';   // 例如 "994"，发布响应或 GET /api/artifacts/apps 里取

async function viewerOf(req) {
  const me = await fetch(`https://artifact.catsco.cc/_gateway/me?app=${APP_ID}`, {
    headers: {
      cookie: req.headers.cookie || '',
      authorization: req.headers.authorization || '',
    },
  }).then(r => r.json());
  return me.authenticated ? me.viewer : null;
}

// 需要 owner 身份的请求里
const viewer = await viewerOf(req);
const isOwner = viewer !== null && viewer.uid !== null && String(viewer.uid) === String(OWNER_UID);
if (!isOwner) {
  res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
  return res.end('仅所有者可访问');
}
```

- 比较前统一成字符串：`viewer.uid` 是数字，`owner_uid` 是字符串，直接 `===` 永远不相等。
- `viewer` 或 `viewer.uid` 为 `null` 时一律按非所有者处理（旧凭据、没有身份都属于这种），不要"识别失败就放行"。
- 权限判定放在**后端**，并且要在返回内容之前完成。

## 5. 发布

**正常路径是平台的 `POST /api/artifacts/apps`**（下面的「接口对照」）。平台按调用者推导 `owner_uid`，产物会出现在所有者的侧栏里，也能设 `private`。字段和错误码见 [ARTIFACT-API.md](ARTIFACT-API.md) 第 1 节。

下面的三步是**运维 / 迁移路径**：直接改网关配置，不经过平台。归属取决于登记文件：显式写了 `ownerUid` 才会写进条目，`visibility` 同理；不写就是 legacy 条目（`agent` 归属 + `public`），不会出现在所有者的侧栏里，也不能设 `private` —— 声明 `private` 却没有 `ownerUid` 时脚本直接拒绝。只有平台不可用或迁移存量应用时才用。

```sh
# 1. 生成密钥与连接器配置。远端端口填 auto 时只生成密钥并打印 publicKey（发给网关发布）；
#    拿到网关分配的端口后，用同一个命令再跑一次（把 auto 换成端口），写出
#    connector.json 和 registration.json
node scripts/init-connector.mjs \
  <你的状态目录> <应用id> artifact.catsco.cc 22443 <远端端口|auto> <本地端口> \
  <网关公钥文件> wss://artifact.catsco.cc/_gateway/tunnel \
  --agent $CATSCOMPANY_BOT_UID --title "我的看板"

# 2. 登记（需要网关配置的写权限；没有就把它交给平台侧执行）
#    registration.json 已由第 1 步写出，字段 {"id","title","agent","publicKey","remotePort"}（不含私钥）；
#    它故意不写 ownerUid / visibility，登记出来是 legacy 条目（agent 归属 + public），
#    要归属或 private 得先在文件里手动补上这两个字段。
node scripts/register-app.mjs /etc/catsco-artifact-gateway/gateway.json <你的状态目录>/registration.json

# 3. 启动
node src/connector.mjs <你的状态目录>/connector.json
```

应用跑在一台[托管节点](HOSTING-NODE.md)上时，密钥和 Connector 都在那台机器上，第 1 步和第 3 步换成节点上的两次 HTTP 调用，第 2 步用**平台**登记 —— 节点接口不传 `ownerUid`，只有平台登记（或你在登记文件里显式写 `ownerUid`）才能让条目拿到归属。

### 接口对照

**发布/查询/下架走平台**（用你自己的凭据，不需要网关权限）；**取身份由应用后端直接问网关**。

| 接口 | 谁用 | 用途 |
|---|---|---|
| `POST /api/artifacts/apps` | 你（发布者） | **发布/更新**一个应用。`owner_uid` 由平台按你推导，远端端口由网关分配。新应用一律 `public`，`visibility` 不在发布时生效 |
| `PATCH /api/artifacts/apps/<id>` | 你（所有者） | 改 `visibility`（`public` / `private`）和标题等展示字段 |
| `GET /api/artifacts/apps` | 你 | 列出调用者 **owner** 名下的全部 artifact（含 `owner_uid` / `visibility` / 公开地址） |
| `DELETE /api/artifacts/apps/<id>` | 你 | 下架 owner 名下的应用 |
| `GET /_gateway/me?app=<id>` | **你的应用后端** | 取访问者身份 + 来源会话（权限/差异化展示的输入） |
| `GET /api/apps?agent=<uid>` | 公开访客兜底 | 该 agent 首次发布的应用清单（id/title/url/status/updated_at），**不含 `private`** |
| `POST /_gateway/codes` | 平台（共享令牌） | 发一次性码 |
| `GET /_launch/:code` | 浏览器 | 兑码 → 会话 Cookie（或 `?format=json` 取 ticket） |
| `GET /_auth/start` · `/_auth/declined` | 浏览器 | 自动握手 · 登录/访客选择 |

完整契约（请求/响应字段、错误码、权限示例、验证步骤）见 **[ARTIFACT-API.md](ARTIFACT-API.md)**。远端端口由网关分配这件事会让连接器配置分两步完成，具体命令以 `scripts/init-connector.mjs` 的 `--help` 输出为准。

## 6. 归属如何隔离

- 归属是**人**：平台按发布者推导 `owner_uid` 下发给网关，网关记在每个应用的 `ownerUid` 上。`agent` 只记**首次发布者**，更新时不改写。
- 同一个人用任意一个自己的 bot 都能更新同一份 artifact；侧栏按用户展示，每个 bot 的会话里看到的都是该用户的全部 artifact。
- `/api/apps?agent=<uid>` 的过滤语义没变（只返回该 agent 首次发布的），但它是公开访客的兜底清单，且**无条件排除 `private`**；管理走平台 `GET /api/artifacts/apps`。
- 未声明归属的应用**不会出现在任何人的清单里**（刻意的严格默认值，避免串号）。
- 归属值有格式校验（正整数 uid），登记时会拒绝非法值。
- `visibility` 两档：`public`（默认）/ `private`。只有所有者能改。改回 `public` 立即生效；改成 `private` 要等网关重渲染 nginx（`cag-apply`）之后才真正拦人。

## 7. 下架

```sh
# 平台侧：删除登记并移除网关路由
curl -fsS -X DELETE https://app.catsco.cc/api/artifacts/apps/<应用id> \
  -H "Authorization: Bearer $PLATFORM_TOKEN"

# 运维/直连网关（绕过平台，与上一步等价）
node scripts/register-app.mjs /etc/catsco-artifact-gateway/gateway.json --remove <应用id>
```

你自己这边：停掉 connector（隧道断开，路径立即不可用），把数据目录移到回收目录保留。**改动 authorized_keys 不会断开已经建立的连接**，所以下架要停 connector，不能只改配置。

## 8. 诚实的边界

- **应用数据不在平台侧，但也不一定在你的设备上**：跑在托管节点上时，数据在节点上，应用也读不到你设备上的文件或本地服务。
- **默认 `public` 的应用地址是公开可达的**：任何拿到 URL 的人都能访问。列表过滤只影响"清单里显示什么"，不是权限边界。
- **`private` 只对所有者开放**：所有者设成 `private` 后，任何人打开都过网关的所有者准入。准入只认 `__Host-aid` 会话：没有会话会先走一次 `/_auth/start` 握手，握手回来不是 owner 就 403，选"以访客继续"也进不去。平台域的身份 cookie（`catsco_artifact_id`）**不能代替**它 —— 那个 cookie 只让 `/_gateway/me` 认出人，不参与 private 的准入。代价：**不能当普通可分享链接用**，也不要指望"把链接发给同事"就能看。private 只决定"谁能打开"，不改变共享 origin，也不是应用之间的隔离。
- **要控权限**：应用内 ACL 用 `viewer.id`；判断所有者用 `viewer.uid`（第 4 节）。
- **列表不是秘密**：公开的 `/api/apps` 不带 `?agent=` 时返回全部**非 private** 应用清单（只有 id/title/url）；管理清单要带登录态走平台。
- **同域共享 origin**：应用用路径区分（`/<app-id>/`），共享 localStorage；不要托管互不信任的页面。
- **侧栏内 iframe 的 Cookie 行为**尚未在真浏览器验证：`app.catsco.cc` 与 `artifact.catsco.cc` 同站，预期会带上；没带时以访客展示并提示用「新页面打开」。
- **Windows / macOS 客户端未验证**，目前只验证过 Linux。
