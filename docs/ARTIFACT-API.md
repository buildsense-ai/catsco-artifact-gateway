# Artifact 标准接口参考

这份文档是 Artifact 能力的**权威契约**：发布、查询、下架、取访问者身份、验证。Bot（虚拟员工）按这里的接口就能把本地应用发布成固定公网地址，**不需要网关机器的写权限、不需要 root、不需要公网 IP**。

适用版本：2026-09-20 起的部署（双域名 `.cc` / `.cn`）。

## 0. 角色与调用关系

```text
        ① 发布/查询/下架（bot 自己的凭据）
   Bot ─────────────────────────────────▶ 平台  POST/GET/DELETE /api/artifacts/apps
                                             │
                                             │ ② 平台用自己持有的共享令牌
                                             ▼
                                           网关  POST/GET/DELETE /_gateway/apps
                                             │
                                             │ ③ 落配置 + 重渲染 nginx/sshd
                                             ▼
                                        公网地址生效

        ④ 取访问者身份（应用自己的后端）
   应用后端 ────────────────────────────▶ 网关  GET /_gateway/me?app=<id>
```

**两件不同的事，别混：**

| | 平台 `/api/artifacts/apps` | 网关 `/_gateway/me` |
|---|---|---|
| 谁调用 | **发布者**（bot / 人，带登录态） | **应用自己的后端** |
| 用途 | 管理"我有哪些应用" | 每次请求识别"现在是谁在用" |
| 鉴权 | 调用者自己的凭据 | 调用方的浏览器凭据（应用转发） |

## 1. 发布

```http
POST /api/artifacts/apps
Authorization: <发布者自己的凭据>
Content-Type: application/json

{
  "id": "my-board",
  "title": "我的看板",
  "publicKey": "ssh-ed25519 AAAA… comment",
  "localPort": 20000,
  "uploadLimitMb": 256
}
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `id` | ✅ | 应用 id，`^[a-z][a-z0-9_-]{0,47}$`。它就是公网路径段 `/<id>/` |
| `title` | | 侧栏显示名，≤60 字符，默认取 `id` |
| `publicKey` | ✅ | 应用侧连接器的 **ed25519 公钥**（私钥永不外传） |
| `localPort` | | 应用本地监听端口，仅记录/回显 |
| `uploadLimitMb` | | 请求体上限，**MiB 整数**，只接受 `1` / `16` / `64` / `128` / `256`。新建时不写 = `1`；更新时不写保留已登记的值。网关侧按 nginx 写法保存，调用方不要传 `maxBody`：平台不认这个字段，传了会被静默忽略，上限不生效 |
| `agent` | ❌ | **不接受**。归属由平台按调用者推导为 owner，`agent` 只记首次发布者 —— 见下 |

**发布不接受 `visibility`。** 新应用一律 `public`；要私有请在发布后 `PATCH /api/artifacts/apps/<id>`（见「可见性」）。请求体里带 `visibility` 不会报错，但会被忽略 —— 不要指望靠发布请求把应用设成私有。

成功 → `201`：

```json
{
  "status": "registered",
  "id": "my-board",
  "title": "我的看板",
  "agent": "365",
  "owner_uid": "994",
  "visibility": "public",
  "remote_port": 28201,
  "url": "https://artifact.catsco.cc/my-board/",
  "urls": [
    "https://artifact.catsco.cc/my-board/",
    "https://artifact.catsco.cn/my-board/"
  ],
  "transport_url": "wss://artifact.catsco.cc/_gateway/tunnel",
  "updated_at": "2026-09-20T06:10:00.000Z"
}
```

- **`remote_port` 由网关分配**，调用者不要自己指定。重复发布同一个 `id` 会**保留原端口**（否则正在跑的隧道会断）。
- **新应用端口会检查实际占用**，不只检查注册表。未登记但仍监听的旧隧道也会被跳过；端口检查失败返回 `503 port_allocation_unavailable`，可用范围耗尽返回 `409 no_free_remote_port`，均不会发布新路由。
- **`agent` 是首次发布者**：注册新 id 时记调用者，之后更新不改写。请求体里带了也会被忽略。归属不在这里，见下。
- **`owner_uid` 是所有者**：这个 artifact 所属的人，平台按调用者推导后下发。发布响应里直接给出，不需要再查一次。

### 归属的含义

归属是**人**，不是 bot：artifact 归发布者的所有者所有（人类直接发布时就是本人），`owner_uid` 记的就是这个人。网关只执行平台下发的 `ownerUid`，不自行推导。

- **侧栏**：每个 bot 的会话里显示该用户的全部 artifact；同一个人用任意一个自己的 bot 都能更新同一份 artifact，`agent` 保持首次发布者不变。
- **管理**：`GET /api/artifacts/apps` 返回调用者 owner 名下的全部，包括 `visibility` 为 `private` 的。
- **可见性**：所有者可以为每个 artifact 选 `public` / `private`，见下。

没有归属的应用不会出现在任何人的清单里（刻意的严格默认值）。

### 可见性（`public` / `private`）

所有者可以为每个 application 选一档可见性，缺省 `public`：

| 值 | 谁能打开 |
|---|---|
| `public` | 任何拿到 URL 的人（默认，行为与改造前一致） |
| `private` | 只有所有者：网关在每次打开时做准入 |

`private` 由网关强制（浏览器直接请求 `/<id>/`，平台不在路径上），应用自己不用实现。准入用 `/_gateway/guard/<id>`，按三态区分：

| 条件 | 结果 |
|---|---|
| 未知 id | 404 |
| 非 `private`，或声明了 `private` 但没有 `ownerUid`（无法强制，按 `public` 服务） | 204 放行 |
| `private`，有 `__Host-aid` 会话且 `session.uid == owner_uid` | 204 放行 |
| `private`，没有 `__Host-aid` 会话 | 401，触发一次 `/_auth/start` 握手 |
| `private`，有会话但 `uid != owner_uid`（含访客 `uid` 为空） | 403，不跳转 |

- 只有「完全没有会话」才触发握手。握手回来仍不是所有者就是 403，不会循环；访客选择「以访客继续」后会话存在但 `uid` 为空，同样 403。
- 只有所有者能改 `visibility`：`PATCH /api/artifacts/apps/<id>` 带 `{"visibility":"private"}`。**改成 `private` 要等网关重渲染 nginx（`cag-apply`）之后才真正拦人**，在这之前 URL 仍可直接打开；改回 `public` 立即生效，因为准入读的是控制面当前配置。
- 网关拒绝无法强制的 `private`：声明 `private` 但本次没给 `ownerUid`、条目原本也没有 owner 时，注册返回 `400 owner_required_for_private`。否则会得到"目录里看不见、URL 却能打开"的条目。手工编辑的既有 `gateway.json` 仍按 legacy/public 宽容加载。
- 公开目录 `GET /api/apps` 排除可强制执行的 `private`（`private` 且有 `ownerUid`）；手编 `private` 却没有 owner 的条目无法强制，按 `public` 服务并从目录照常列出。管理接口 `GET /api/artifacts/apps` 照常返回。
- `artifact.catsco.cc` 与 `artifact.catsco.cn` 是两个 host、两套 `__Host-aid` 会话，各自登录/握手一次。

## 2. 查询

```http
GET /api/artifacts/apps          # 只返回调用者 owner 名下的
GET /api/artifacts/apps/<id>     # 单个；别人的 / 不存在的 → 404
```

```json
{ "apps": [ { "id", "title", "agent", "owner_uid", "visibility", "remote_port", "url", "urls", "updated_at" } ] }
```

响应**不含** `publicKey`，也不含 `status`：可达性只由公开兜底清单（`GET /api/apps`）探测，管理接口不探测、不冒称。字段是公开清单的超集 —— 后者只有 `id` / `title` / `url` / `status` / `updated_at`，这里额外给出 `urls`（双域名）、`agent`（首次发布者）、`owner_uid`、`visibility`、`remote_port`，所以发布者不需要第二个接口就能知道"我发布了什么、归谁、地址是什么、在哪个域可用"。

### `status` 的四个取值

| 值 | 含义 |
|---|---|
| `online` | 可达；如果该端口声明了身份，声明的就是本应用 |
| `offline` | 不可达：连接失败，或该应用自己的 3s 预算内没有响应 |
| `unknown` | 整份清单的 4s 预算到点时，这个应用的探测还没结束（在排队或仍在进行）—— 什么都没确定，**不等于**离线 |
| `mismatch` | 可达，但端口自称是**另一个应用** |

`mismatch` 是这份契约里唯一新增的值，加它的原因很具体：一个服务着别人内容的端口照样会回 200，所以在此之前所有检查都只会说它"可达"。**没有任何一处比较过"应答的"和"应该应答的"。**

### 身份契约（可选）

应用在自己的端口上回答：

```http
GET /.well-known/catsco-app.json
→ { "contract": "catsco.artifact-identity.v1", "app_id": "<应用id>" }
```

用途只有一个：让网关能回答「这个端口现在服务的是不是它本该服务的那个应用」。

判定规则，刻意不对称：

- 端口**自称是别的应用** → `mismatch`（唯一的阳性证据，也是更新时换端口的唯一理由）
- 端口**什么都没说** → 沿用 `online` / `offline`，**永不判成 `mismatch`**

这条不对称是兼容性的全部来源：存量应用都没有这个文件，加检查不能改变它们的状态。没有它，一次部署就会把整个清单标成故障。

文档是静态的，与页面内容无关，所以动态应用（按请求渲染、流式输出）同样成立。这也是它优先于"比对网页标题"（实测 141 个应用里 49 个对不上，改名是常态）和"比对内容指纹"（十多个应用取不到内容，会永久误报）的原因。

### 端口是租约，不是号码

分配出去的端口有生命周期，全部由 `src/remote-ports.mjs` 一个模块负责，控制面和两个 CLI 入口只调用、不自己算：

| 动作 | 时机 | 规则 |
|---|---|---|
| `allocateRemotePort` | 新建应用 | 真 bind 探测空闲；已注册、已保留、已退役的一律跳过 |
| `retireRemotePort` | 删除应用 / 端口被换掉 | 永不回收 —— 删掉密钥不会关掉已认证的 SSH 会话 |
| `inspectLease` | 更新应用 | 旧端口若**自称是别的应用**，退役它并换新端口 |

更新时换端口是有代价的（连接器要重启才读新配置），所以只在拿到阳性证据时做。探测里"没说话"和"报错"都不构成证据，不动正在工作的隧道。

不这么做的话，一个映射在端口检查上线**之前**就已经错掉的应用会永远错下去：每次重新发布都沿用旧端口，看起来一切正常。

### 两个"列应用"接口的分工

**两个"列应用"的接口，别混**（管理走平台，公开浏览走网关）：

| | 平台 `GET /api/artifacts/apps` | 网关 `GET /api/apps?agent=<uid>` |
|---|---|---|
| 调用方 | **发布者 / 所有者**（bot / 人，带登录态） | **公开访客兜底**（全屏查看器一类的无登录浏览） |
| 鉴权 | 需要登录；返回调用者 owner 名下的 | **无鉴权**（公网可访问） |
| 返回 | 管理视角：`owner_uid` / `visibility` / `remote_port` / 双域名地址 | 展示视角：`id` / `title` / `url` / `status` / `updated_at`；排除可强制执行的 `private`（见第 1 节「可见性」） |
| 用途 | "我有哪些 artifact、怎么管理" | "公开页面上兜底列什么" |

侧栏已经改走平台接口：带登录态取调用者 owner 的全部 artifact，因此在任何 bot 的会话里显示的都是同一个人的完整清单。网关 `/api/apps` 只剩公开兜底用途，并且永远不返回 `private`——即使带 `?agent=` 也不返回。

## 3. 下架

```http
DELETE /api/artifacts/apps/<id>     # 只允许 owner 的
→ { "status": "removed", "id": "my-board" }
```

下架移除路由，并将旧端口写入 `gateway.json` 的 `retiredRemotePorts`。退役记录跨重启保留，不自动回收；即使重新发布同一个 id，也会获得其他端口。命令行注册工具遵循相同规则，显式迁移端口也会退役旧端口。

**正在运行的连接器和已认证 SSH 会话不会因为删登记而必然退出**；SSH 会话可能位于独立的 PAM/systemd scope，重启 sshd 主服务也不能保证清理。因此端口释放后仍保留退役记录，不能只因探测到无监听就复用。要真正停服必须停掉应用侧的连接器并确认旧会话结束。

旧配置无需手工补字段：缺少退役记录时按空列表读取，实际占用检查仍能避开遗留监听。此修复不会自动迁移已经发布的应用，也不会修复发布前就已存在的错误映射。

## 4. 取访问者身份（应用侧，核心）

这是"应用知道现在是谁在用"的唯一入口。应用**不解析任何票据**，只把浏览器带来的凭据原样转发，读结论：

```js
// 应用后端（任意请求内）
const me = await fetch(`https://artifact.catsco.cc/_gateway/me?app=${APP_ID}`, {
  headers: {
    cookie: req.headers.cookie || '',                 // 顶层打开 / 侧栏内
    authorization: req.headers.authorization || '',   // 页内 token 兜底
  },
}).then(r => r.json());
```

响应契约 `catsco.artifact-viewer.v1`：

```json
{
  "contract": "catsco.artifact-viewer.v1",
  "authenticated": true,
  "viewer": { "id": "ap_c2lCBwUAH4EPquaUMbXpF-", "uid": 116, "username": "Lin", "kind": "user" },
  "app_id": "my-board",
  "topic_id": "grp_4133",
  "expires_at": "2026-10-20T05:56:00.627Z"
}
```

| 字段 | 含义 |
|---|---|
| `authenticated` | 是否识别到人。`false` 时 `viewer` 为 `null`（游客） |
| `viewer.id` | **按应用派生的稳定伪名**：同一用户在你的应用里永远是同一个值，在别的应用里对不上。**直接当本地 ACL 主键用** |
| `viewer.uid` | **平台数字 uid**。判断所有者、好友、bot 所有者时只能用它；旧格式凭据下为 `null`，见下 |
| `viewer.username` | **平台账号名**（唯一、不可变）。旧格式凭据下可能为 `null` |
| `viewer.kind` | 实体类型，当前恒为 `user` |
| `topic_id` | 旧身份接口来源提示，直接开网址时为 `null`；同名 cookie 可被其他打开实例覆盖，不能作为标注目标或会话授权 |
| `expires_at` | 该身份的到期时间 |

### 该用哪个字段做权限

| 需求 | 用 |
|---|---|
| 只在本应用内区分用户、自己维护 ACL | `viewer.id` |
| 判断是不是所有者、好友、bot 所有者（与平台身份对齐） | `viewer.uid`，**只能用它** |
| 显示人类可读的账号名 | `viewer.username` |
| 要展示旧来源提示 | `topic_id`（不能用它隔离会话数据、选择聊天或授权标注） |

`viewer.id` 与 `viewer.uid` 不是同一个东西：`id` 是按应用派生的伪名，只在你这个应用里有意义，跨应用对不上；`uid` 就是平台身份，平台范围内的 owner、好友、bot 所有者都只能按它推导。

**代价是接受可关联性，而不是回避它**：用 `viewer.uid` 意味着同一个用户的记录在你这儿能对齐平台账号，也因此与平台上的同一人可关联。需要判断所有者时就用它，并把这一点当作使用平台身份的前提；纯应用内 ACL 用 `viewer.id`，两边不要混着当主键。

### `viewer.uid` 何时为 `null`

两种情形要分开看，处理方式完全不同：

1. **有身份、但凭据是旧格式**：`authenticated: true`，`viewer.id` 有值，而 `viewer.uid` 为 `null`（`viewer.username` 也可能是 `null`）。这不是游客，别把这个人降级成"没登录"；只是拿不到平台身份，本应用内的 ACL 仍然可以用 `viewer.id`。
2. **根本没有身份**：直连 `https://artifact.catsco.cc/<id>/`，部署**没有启用跨子域身份 cookie**（`CATSCO_ARTIFACT_IDENTITY_ENABLED=1` 才启用，且用户要在平台域已登录才会带上），也没有走 `/_auth/start` 的 launch 握手。这时是 `authenticated: false`、`viewer: null`——没有 `viewer.uid` 可读。要拿到平台身份，要么先走一次握手，要么由部署开启身份 cookie。

因此 `viewer.uid === null` 只说明"这次身份里没有平台 uid"；`viewer === null` 说明"根本没有身份"。用 uid 判定所有者前，先判 `authenticated` 和 `viewer`，再判 `uid` 是否为空。

## 5. 按身份做差异化展示 / 权限（可选，推荐）

**身份不是为了显示出来，而是为了决定给什么。** 典型形态：应用在**后端**按身份分支，前端拿到的是已经分好的内容 —— 这样权限不会被前端绕过。

```js
const me = await fetch(gatewayMeURL, { headers: forwardCredentials(req) }).then(r => r.json());
const viewer = me.authenticated ? me.viewer : null;
const topicHint = me.topic_id;                // 旧来源提示，不能作为会话权限或标注目标

if (!viewer)                              return renderGuest();   // 未登录/游客
if (viewer.uid !== null && viewer.uid !== undefined &&
    await isOwner(viewer.uid))            return renderAdmin(viewer.username);  // 平台身份对齐
if (await isEditor(viewer.id))            return renderEditor();  // 应用内 ACL

return renderReadOnly();

// ACL 存在你自己的本地数据里（JSON / JSONL / SQLite）
// 应用内 ACL 的键用 viewer.id：稳定、按应用隔离
// 所有者判定用 viewer.uid：这是平台身份，能对齐 owner
```

要点：

1. **判定放后端**。同一份 `/_gateway/me` 结论在前端也能拿到，但前端可被改；权限分支必须在**返回内容之前**的后端完成。
2. **未知身份一律降级**，不要"识别失败就当管理员"。`authenticated:false` 是正常状态（游客），不是错误。
3. **网关卡顿不是"没身份"**。网关对平台不可达时**返回游客**；如果你的应用把"游客"和"身份服务故障"混为一谈，会误把人降级。应用侧读 `authenticated` 即可，`error` 字段存在时按故障处理。
4. **`viewer.id` 和 `username` 都别当成平台身份**。`username` 是平台账号名（语义是"平台侧标识"），`viewer.id` 只在本应用内稳定；要判断 owner / 好友 / bot 所有者只能用 `viewer.uid`，并接受它带来的跨应用可关联性（第 4 节）。
5. **侧栏内不要发起握手**（第 6 节）。iframe 里拿不到身份就提示用户用「新页面打开」，不要把小框变成登录页。

## 6. 三条入口

| 入口 | 凭据从哪来 | 效果 |
|---|---|---|
| 侧栏点击 | 平台发一次性码 → 网关换会话 Cookie | 有身份 + `topic_id` |
| 直接粘网址 | 平台域 Cookie（`Domain=.catsco.cc/.cn`，部署启用 `CATSCO_ARTIFACT_IDENTITY_ENABLED=1` 时才发） | 有身份，`topic_id` 为 `null`；没带 cookie 时退回下一行的握手 |
| 都没有 | 应用顶层跳 `/_auth/start` 握手一次 | 有身份；失败则 `/_auth/declined` 让用户选登录/访客 |

应用侧照抄这两行即可：

```js
const params = new URLSearchParams(location.search);
if (params.get('identity') === 'guest') return;                     // 用户已选访客
// 只在顶层跳，不要在 iframe 里跳
if (!me.authenticated && window.top === window) {
  location.replace('/_auth/start?app=' + APP_ID + '&next=' + encodeURIComponent(location.pathname));
}
```

> **页面里的请求一律用相对路径。** 应用被服务在 `/<id>/` 下：写 `fetch('api/whoami')`，不要写 `fetch('/api/whoami')`（会打到网关根，且不在页面 CSP 的 `connect-src` 范围内，浏览器报 `Failed to fetch`）。只有跳转到 `/_auth/start`、`/_launch/:code` 这类**网关控制面**地址时才用绝对路径。

## 7. 验证

发布之后应能确认四件事。最低限度的检查：

```bash
APP=my-board

# 1) 路由在、且两个域名都可达
for H in artifact.catsco.cc artifact.catsco.cn; do
  printf '%s → %s\n' "$H" "$(curl -s -o /dev/null -w '%{http_code}' "https://$H/$APP/")"
done

# 2) 身份端点通，且未带凭据时**如实回答游客**（不是报错）
curl -s "https://artifact.catsco.cc/_gateway/me?app=$APP"

# 3) 已识别的身份能拿到账号名（用真实浏览器的已登录会话验证）
#    预期: {"authenticated":true,"viewer":{"id":"ap_…","uid":…,"username":"…"},…}

# 4) 差异化展示生效：同一 URL，未登录与已登录看到的内容不同
#    这一条要在浏览器里用两个状态各看一次（或用两份不同凭据各请求一次）
```

**第 4 条是这套能力的真正验收点**：如果已登录和未登录看到的是同一份内容，说明身份只被显示、没被用于权限。

## 自动标注接入（本轮未部署）

平台发布 API 不接受 runtime activation。管理员配置全局 annotationRuntime 的固定资源目录、精确 parentOrigins 和 defaultEnabled:true 后，未明确关闭的现有与新注册应用默认注入；单应用 annotations:false 覆盖关闭。省略 defaultEnabled 时保留逐应用 annotations:true 的 opt-in 行为。变更需 render/Nginx 校验后应用。上游 script-src 'self' 允许同 origin 外部 SDK；更严格上游 CSP 会自然阻止，不绕过。见 [部署与联合 fixture](ANNOTATION-RUNTIME.md)。open_ref 仅平台父宿主持有，Gateway viewer cookie 不负责会话选择。

## 8. 诚实的边界

- **默认 `public` 的应用地址是公开可达的**：任何拿到 URL 的人都能访问。所有者把 artifact 设为 `private` 时，由网关按 `owner_uid` 准入（第 1 节「可见性」）：没有 `__Host-aid` 会话会触发一次握手，有会话但不是所有者 → `403`。这是"谁能打开"的边界，不是应用之间互相隔离。
- **`private` 不能当普通可分享链接用**：它不是"输入密码就能看"，只认所有者本人的平台身份；访客拿到 URL 也打不开，还会被带去登录一次。依赖"把链接发给同事"的应用不要设 `private`，改为在应用内部用 `viewer.id` 做更细的权限（第 5 节）。
- **同域共享 origin**：所有应用用路径区分（`/<id>/`），共享 localStorage。`private` 只决定谁能打开，不改变共享 origin，因此不要托管互不信任的页面。
- **侧栏内 iframe 的 Cookie 行为**依赖"平台与应用同站"：`.cn` 用 `.cn`、`.cc` 用 `.cc`。跨站组合会静默降级为游客。
- **`username` 是平台账号名**，等同你在平台内的公开标识（同一会话里别人也看得到），不是机密；`uid` / `username` 都**跨应用可关联**。要判断所有者时用 `uid` 并接受这一点（第 4 节），纯应用内 ACL 用 `viewer.id`。
