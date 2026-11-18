# 托管节点：应用不再运行在 Bot 的设备上

默认部署里，应用和 Connector 都跑在 Bot 所在的机器上。把两者一起搬到一台独立服务器后，其余部分不变：网关仍然终止每一个请求，应用仍然在 `https://artifact.catsco.cc/<app-id>/` 下。

因此这次迁移**不改变**以下任何一项：

| 不变的部分 | 原因 |
|---|---|
| 网关配置、Nginx、sshd、`authorized_keys` | 隧道两端看不出来源主机的区别，`PermitListen` 按应用分配端口 |
| `POST /api/artifacts/apps` 与归属隔离 | 平台侧的登记契约原样使用 |
| launch code、`__Host-aid`、`/_gateway/me` 身份 | 应用仍在网关 origin 下，域 cookie 照常送达 |
| 标注注入、CSP、侧栏列表、runtime/task | 全部按 origin 工作，与进程在哪台机器上无关 |

**改变**的是私钥持有者和数据所在地：

- 私钥由节点生成，只把公钥交给 Bot 登记。私钥不出节点，和"私钥不出 Bot 设备"是同一条规则换了持有者。
- 应用数据在节点上。网关仍然不保存业务数据。
- 应用读不到 Bot 设备上的文件、本地服务或本机模型进程。依赖这些的应用在迁移后会直接失效，不会报错，只会 404 或连接失败。

## 调用链

```text
Bot（发布者）                      托管节点                        平台 / 网关
    │                                 │                                │
    ├─ POST /apps/<id> ──────────────►│ 生成密钥、绑定归属              │
    │◄──────── public_key, local_port ┤                                │
    ├─ POST /api/artifacts/apps ──────────────────────────────────────►│
    │◄─────────────────────────────── remote_port, url ────────────────┤
    ├─ POST /apps/<id>/ready ─────────►│ 写 connector.json、启动 Connector│
    │                                 ├──── SSH/WSS 隧道 ──────────────►│
```

三步都要做，顺序不能换：节点的本地端口来自运维清单，远端端口只能由网关分配，所以第二步必须在中间。

## 部署

节点运行只需要 Node >=20、OpenSSH client、出站 443，不需要 root、Nginx 或证书。写 `/etc` 和注册 systemd 单元需要一次 root，与网关侧部署相同。

```sh
# 1. 网关公钥，由网关管理员通过可信渠道提供；不得用 ssh-keyscan 结果代替
install -m 600 gateway_host.pub /etc/catsco-artifact-gateway/gateway_host.pub

# 2. 应用清单：应用 id 与它在本机监听的端口
install -m 600 node.json /etc/catsco-artifact-gateway/node.json
```

`node.json`（示例见 [host/node.example.json](../host/node.example.json)）：

```json
{
  "gateway": {
    "host": "artifact.catsco.cc",
    "sshPort": 22443,
    "hostKeyFile": "/etc/catsco-artifact-gateway/gateway_host.pub",
    "transportUrl": "wss://artifact.catsco.cc/_gateway/tunnel"
  },
  "stateDir": "/var/lib/catsco-artifact-gateway/node",
  "apps": [{ "id": "saturday-board", "localPort": 20000 }]
}
```

`apps` 是运维侧的清单，不是调用方可以改的东西：调用方能声明应用 id 和归属，不能声明端口。端口写错的后果是把网关指向这台机器上恰好监听该端口的其他服务。

```sh
CAG_NODE_TOKEN=<至少 32 字符，与 Bot 侧一致> \
CAG_NODE_CONFIG=/etc/catsco-artifact-gateway/node.json \
CAG_NODE_BIND=127.0.0.1 CAG_NODE_PORT=22447 \
node host/node-agent.mjs
```

默认只绑定回环，由运维在前面放 HTTPS 反向代理，供 Bot 访问。`CAG_NODE_TOKEN` 是节点级共享令牌，能拿到它的 Bot 可以声明本节点上任何尚未被占用的应用 id。

整个仓库要一起部署：`host/` 复用 `src/config.mjs`、`src/connector.mjs` 和 `scripts/init-connector.mjs`。启用 `transportUrl` 时还需要装依赖，因为 WSS 传输由 `ws` 承载：

```sh
pnpm install --ignore-scripts --lockfile=false
```

节点重启后会按 `stateDir` 里已有的 `connector.json` 自动恢复全部隧道。

### systemd

`node.env` 只放令牌，权限 `0600`：

```sh
CAG_NODE_TOKEN=<至少 32 字符>
```

```ini
[Unit]
Description=CatsCo artifact hosting node
After=network-online.target

[Service]
User=cagnode
Environment=CAG_NODE_CONFIG=/etc/catsco-artifact-gateway/node.json
Environment=CAG_NODE_PORT=22447
EnvironmentFile=/etc/catsco-artifact-gateway/node.env
ExecStart=/usr/bin/node /opt/catsco-artifact-gateway/host/node-agent.mjs
Restart=on-failure
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ReadWritePaths=/var/lib/catsco-artifact-gateway/node

[Install]
WantedBy=multi-user.target
```

## 发布

```sh
NODE=https://node.example.com
APP=saturday-board
TITLE="我的看板"

# 1. 取公钥与节点本地端口
curl -fsS -X POST "$NODE/apps/$APP" \
  -H "Authorization: Bearer $CATSCO_ARTIFACT_NODE_TOKEN" \
  -H 'Content-Type: application/json' \
  -d "{\"agent\":\"$CATSCOMPANY_BOT_UID\",\"title\":\"$TITLE\"}"
# → {"id","agent","title","local_port","public_key","state"}

# 2. 平台登记，拿到网关分配的 remote_port
curl -fsS -X POST https://app.catsco.cc/api/artifacts/apps \
  -H "Authorization: Bearer $PLATFORM_TOKEN" \
  -H 'Content-Type: application/json' \
  -d "{\"id\":\"$APP\",\"title\":\"$TITLE\",\"publicKey\":\"<上一步的 public_key>\",\"localPort\":<上一步的 local_port>}"

# 3. 把 remote_port 交给节点，隧道建立
curl -fsS -X POST "$NODE/apps/$APP/ready" \
  -H "Authorization: Bearer $CATSCO_ARTIFACT_NODE_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"remote_port":<上一步的 remote_port>}'
```

`POST /apps/<id>` 可以重复调用：密钥已存在时原样返回同一把公钥，不会轮换。`POST /apps/<id>/ready` 在新端口与运行中的连接器一致时不会断开重连，所以只改标题或请求体上限的更新不会让应用不可达。

第 1 步的 `agent` 必须与第 2 步的调用者身份一致，节点用它做防抢占；两者不一致时，节点记下的绑定会和平台推导的 owner 对不上，下一次用另一个账号重试又会被 `409` 拒绝。网关的 `ownerUid` 由平台按第 2 步调用者推导后下发，`agent` 只记首次发布者。

## 接口

| 接口 | 用途 |
|---|---|
| `GET /health` | `{ok, apps, running}` |
| `GET /apps` | 清单：本地端口、归属、连接器状态。`state` 取自 `status.json`（`connecting` / `connected` / `retrying` / `blocked` / `idle`） |
| `POST /apps/<id>` | 生成或复用密钥，绑定归属，返回 `public_key` / `local_port` |
| `POST /apps/<id>/ready` | 写入连接器配置并启动；`remote_port` 变化时重启隧道。连接器已退出时也用这个接口重启 |
| `DELETE /apps/<id>` | 停隧道并删除连接器配置。**保留密钥与归属**：再次发布必须复用网关已授权的同一把密钥，轮换要显式登记 |

归属按应用记在 `stateDir/<id>/binding.json`。同一个 id 换成另一个 Bot 会返回 `409 agent_mismatch`——这是节点自己的绑定校验（网关侧按 owner 比较，错误码是 `owner_mismatch`），只是提前一层。要彻底换主，删掉该目录后重新发布。

### 已知边界：托管节点发布路径不参与用户归属

节点的发布接口（`POST /apps/<id>`、`POST /apps/<id>/ready`）不经过平台：它们只把 `agent`（bot uid）写进 `binding.json`，不接收也不返回 `ownerUid`、`visibility`，因此这条路径无法取得合法的 `ownerUid`。

网关条目里的 `ownerUid` / `visibility` 只能来自平台登记。如果该应用不是经由平台 `POST /api/artifacts/apps` 登记（例如绕过平台、直接用 `scripts/register-app.mjs` 把节点密钥写进网关配置），它就是 legacy 条目：按 `agent` 归属、`public` 可见性处理，**不支持 `private`**，也不参与按用户的 artifact 清单。接入平台之前，这类托管节点发布的 app 一律按「agent 归属 + public」处理。

## 与 Bot 本地部署的差异

| | Bot 本地 | 托管节点 |
|---|---|---|
| Bot 离线时应用可用 | 否，隧道断即 502 | 是，只要节点在线 |
| 应用数据位置 | Bot 的设备 | 节点 |
| 应用能读 Bot 的本地文件/服务 | 能 | 不能 |
| 密钥生成 | Bot 上 `ssh-keygen` | 节点上 `ssh-keygen` |
| 连接器运行者 | Bot 用户 | 节点进程 |
| 每应用隔离 | 每应用一把密钥、一个远端端口 | 相同 |

## 安全边界

- 私钥仍然只在运行连接器的那台机器上，节点不留副本到别处，也不上传。
- 每应用独立密钥，`PermitListen` 仍然只允许它绑定分配到的那个回环端口。一台节点上的多个应用互不越界。
- 节点令牌是共享的，不是按应用或按 Bot 签发。它的作用域是"声明本节点上尚未被占用的应用 id"，不包括变更已绑定的归属，也不包括指定端口。
- 下架要在节点上停隧道（`DELETE /apps/<id>`）并停应用。只改网关配置不会断开已建立的连接。

## 回滚

把应用搬回 Bot 设备：`DELETE /apps/<id>` 停隧道，在平台 `DELETE /api/artifacts/apps/<id>` 移除登记，然后按 [BOT-GUIDE](BOT-GUIDE.md) 第 5 节在 Bot 上重新初始化。新密钥会登记为同一个应用 id 的新公钥，`remote_port` 可能变化。
