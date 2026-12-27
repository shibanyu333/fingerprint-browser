# 指纹浏览器 · 多账号防关联环境管理

用于单机管理多个浏览器环境。每个环境使用独立的 Chromium 用户数据目录，并可单独设置内核、代理和指纹参数。

Go 管理端负责本机 HTTP API、配置存储、批量操作和本机直连浏览器的启动。浏览器适配进程、网络抓包和 CLI 继续使用 Node.js，管理界面使用原生 HTML、CSS 和 JavaScript。代理、旧版自定义配置以及可选的 [fingerprint-chromium](https://github.com/adryfish/fingerprint-chromium) 内核继续兼容，详见 `REUSED.md`。

## 升级与数据保留

- 首次构建需要 Go 1.23+、Node.js 20+ 和 `npm ci`。运行 `npm test` 会编译 Go 管理端并执行 Go 与 Node.js 测试。可使用 `npm run build` 单独编译。
- 旧服务仍有运行中的环境时，请继续使用现有窗口。待所有环境关闭后退出并重开管理端。通过 `npm run --silent cli -- health --json` 确认返回 `"backend":"go"`。请勿对同一数据目录同时运行新旧服务。
- 原有环境 ID、分组、代理、指纹设置及 `profiles/<ID>` 目录沿用。启动时只读取现有配置，首次写入前将原文件备份到 `data/db.json.before-go`。备份包含代理等私密数据，请勿上传。配置解析失败会停止启动，写入前发现文件被其他进程修改也会中止保存。
- 新建、批量创建和快速直连默认使用本机参数。接口可指定 `deviceMode: "native"` 或 `"custom"`。旧记录缺少该字段时继续沿用原有自定义模式。本机模式使用已安装的 Chrome、Edge 或 Brave，保留本机硬件和屏幕，不注入设备脚本。新环境默认按出口 IP 匹配网页语言和时区，旧环境保留原选择。仅启用自动化时申请调试端口。不同数据目录仍可能呈现相同的硬件特征。

## 启动

**双击 `指纹浏览器.app`** —— 会自动起后台服务，并弹出一个没有地址栏的独立窗口。
可以把它拖到程序坞（Dock）上，以后一点就开。

关掉界面窗口时：
- 没有环境在运行 → 后台服务一起收工
- 还有环境开着 → 服务继续保持，你正在操作的店铺不会被中断，再点一次图标就回到管理界面

另外两种方式（排查问题时有用，能看到日志）：

```bash
cd ~/指纹 && npm start        # 终端里运行，日志直接打在屏幕上
```

或者双击 `启动.command`（会开一个终端窗口）。服务跑起来后，浏览器访问
**http://127.0.0.1:3131** 也能进同一个界面。

> 服务只监听 `127.0.0.1`，同一台电脑上的其他本机客户端也能调用管理 API。
> App 需要本机装有 Node.js 20 以上；找不到时会弹窗提示。

## 命令行（CLI）

桌面界面和 CLI 共用同一个本机管理端。先打开桌面 App 或运行 `npm start`。在项目目录的终端里运行：

```bash
npm run --silent cli -- health
npm run --silent cli -- list
```

AI 客户端可运行 `npm run --silent cli -- --help --json` 读取命令及参数。查询回收站用 `trash --json`，恢复指定环境用 `restore <ID> --json`。

把下面的 `env_xxx` 换成列表里的环境 ID。打开环境时会使用桌面界面里保存的配置。

```bash
npm run --silent cli -- start env_xxx
npm run --silent cli -- start env_xxx --headless   # 无头模式启动（后台无窗口）
npm run --silent cli -- start env_xxx --headed     # 强制显示窗口启动
npm run --silent cli -- stop env_xxx
```

如需在任意目录使用短命令，在项目目录执行一次 `npm link`，之后就可以直接运行 `fingerprint-browser list`。用 `--help` 查看命令，`--json` 获取成功响应的原始 JSON。命令失败时错误写入标准错误，退出码为 1。管理端使用自定义端口时，可传 `--port 端口号` 或设置 `PORT` 环境变量。

## 第一次用，按这个顺序走

**1. 确认内核** —— 在左侧「浏览器内核」查看当前机器已安装的版本。系统 Chrome 和可下载的 Fingerprint Chromium 支持的指纹设置有差异。

**2. 加代理** —— 左侧「代理池」→「批量导入」，一行一条，下面几种写法都认：

```
1.2.3.4:1080
1.2.3.4:1080:用户名:密码
socks5://用户名:密码@1.2.3.4:1080
```

加完点「全部检测」，确认每条都能通、出口国家对得上。

**3. 建环境** —— 在「批量创建」中选择数量和设备参数，各环境使用独立数据目录。
   然后逐个「编辑」→「代理 IP」标签页，绑定各自的代理。

**4. 打开** —— 勾选几个点「打开选中」，窗口会自动排成网格，不会叠在一起。

## 几个要理解的概念

### 自定义模式的指纹种子
指纹种子随环境保存。支持该参数的内核会用种子生成部分浏览器属性，批量创建和克隆环境时会分配新种子。网页最终能读取哪些属性，还取决于实际启动的内核、版本和硬件。

### 代理与直连模式
「新建直连环境」沿用电脑当前的实际网络出口，包括已启用的系统代理。点击「检测」可查看出口信息与地区匹配结果。正在运行的浏览器下次启动才会应用新的区域设置。

若需要无视本机系统代理，可在「代理 IP」→「代理来源」选择「绕过本机代理（物理网卡直连）」（批量创建也可选择）。物理网卡直连通过只监听本机的 SOCKS5 服务转发网页请求，把域名解析和 TCP 连接绑定到可用的有线网卡或 Wi-Fi。系统强制 VPN 或网络过滤器仍可能拦截连接，物理网卡不可用时该环境不会回退到系统代理。首次启用时使用 Xcode 命令行工具编译本机组件，之后复用缓存。

环境也可以引用代理池，或保存单独的代理设置。配置上游代理后，管理端通过本机中继连接上游。出口检测会向 ip-api.com（HTTP）和 ipwho.is（HTTPS）查询出口位置，两家服务会收到查询流量的出口 IP。使用 HTTPS 上游代理时会验证证书和主机名。

### 出口 IP 与区域设置

新建、批量创建和快速直连的本机环境默认开启「指纹 → 启动时按出口 IP 匹配网页语言和时区」。每次正常启动按所选线路重新检测，支持直连、物理网卡和上游代理。可在编辑环境时关闭，或创建时指定 `fingerprint.autoLocale: false`。关闭后本机直连跳过出口查询，沿用浏览器已有偏好及系统设置。

- **本机设备**根据出口国家或地区推测首选语言，并将网页语言、`Accept-Language` 和时区传给当前浏览器进程。开启自动化后，还会用已有调试连接设置网页日期格式。未开启时日期格式可能沿用系统设置。不会更改系统偏好、网站定位权限、硬件或语音列表。地区不可用时显示提示，沿用浏览器和系统设置。
- **自定义配置**沿用原有行为，额外写入环境的语言偏好，并可将网站定位设为 IP 对应的城市坐标、授予定位权限。查询失败时沿用已保存配置。

出口地区只能用于估计语言和时区，无法确定用户的母语或电脑安装的语音。多语言地区、分流代理、IP 库差异都可能影响结果。需要核实时可用下面的 `tab-locale` 读取页面实际值。

### 代理不通会拒绝启动
这是故意的。代理挂了还硬开，等于用你家真实 IP 去登店铺后台 —— 防关联做的所有努力
一次归零。「强制打开」会跳过可用性检测，仍然使用已绑定的代理。绑定丢失后需要重新选择代理。确实要直连时，在环境设置里选择「绕过本机代理（物理网卡直连）」。

## 日常操作

| 想做的事 | 怎么做 |
|---|---|
| 开一批 | 勾选 → 「打开选中」，自动排列窗口 |
| 全关 | 「全部关闭」 |
| 复制一个环境 | 「⋯」→「克隆环境」（不复制原目录，不继承独立图标） |
| 更新自定义配置种子 | 「⋯」→「重新随机指纹」 |
| 彻底重来 | 「⋯」→「删除环境并清空 Cookie 数据」 |
| 找回误删环境 | 「设置与备份」→「环境回收站」→「恢复」，会沿用原 ID 和数据目录 |
| 分组管理 | 左侧「分组」旁的 `+`；勾选环境后用「移动到分组…」 |
| 改窗口排布 | 「设置与备份」里调每行几个、窗口大小 |

## 换电脑 / 备份

从本版起，「移入回收站」会在本机保留环境配置和原数据目录，重启管理端后仍可恢复。如果原分组已删除，恢复的环境归入「未分组」。回收站中的环境不随配置导出，需要迁移时先恢复。要永久清理回收站中的环境，先恢复，再到环境菜单执行「删除环境并清空 Cookie 数据」。升级前已删除的环境需要从已有备份恢复配置。

- **只搬配置**：在「设置与备份」点击「导出加密备份」，设置至少 12 个字符的密码。在新机器点击「导入备份」并输入密码。请另外保管密码，遗失后无法解密。原有明文 JSON 也可以导入。
- **明文导出**：需要与旧版工具交换数据时可选「导出明文 JSON」。这份文件包含代理密码，任何拿到文件的人都能读取。
- **连登录状态一起搬**：先关闭环境和管理端，再把整个 `指纹` 文件夹拷过去。
  Cookie 和登录态在 `profiles/` 目录里，一个环境一个子目录。
  整个项目不依赖绝对路径，文件夹放哪都能跑，挪完照样双击 `启动.command`。

`data/db.json` 是所有配置，`profiles/` 是浏览器数据。**这两个是你的全部资产，记得备份。**

## 让 AI 操作已打开的环境

在目标环境的「编辑 → 高级」勾选「开启自动化端口」并保存。环境已经打开时，关闭并重新打开一次。取得 CDP 地址的工具可以读取该环境已登录的页面，并以当前网站账号执行操作。

在项目目录运行以下命令。把 `env_xxx` 换成环境 ID。

```bash
npm run --silent cli -- list --json
npm run --silent cli -- start env_xxx --json
npm run --silent cli -- connect env_xxx --json
```

1. 列表里的 `user_id`、`name`、`automation` 和 `running` 可用于定位目标。已运行的环境直接执行 `connect`。
2. `connect` 会检查环境设置、运行状态和调试端口是否就绪，返回形如 `{"ok":true,"profileId":"env_xxx","cdpPort":55744,"cdpUrl":"http://127.0.0.1:55744"}` 的 JSON。每次打开环境后重新获取地址，也可以从该环境的「⋯」菜单复制连接命令。
3. 把 `cdpUrl` 交给支持 CDP 的本机工具。使用 Playwright 时，调用 `chromium.connectOverCDP(cdpUrl)`，在已存在的页面中按网址选中目标标签页，即可读取页面、点击按钮或填写表单。操作完断开客户端即可保留窗口，确实要关闭环境时再用 `stop`。

使用 `--json` 时，失败信息以 JSON 写入标准错误并返回退出码 1。`connect` 的 HTTP 状态码区分未开启自动化（403）、环境不存在（404）、环境未运行或需重开（409）、端口尚未就绪（503）。

### 通过 MCP 调用后台标签和网络诊断

在项目目录执行 `npm ci` 后，用以下命令将本机 stdio 服务注册到 Codex。其他客户端可直接运行 `node bin/mcp.js`，管理端默认在本机 3131 端口，可通过 `FPB_PORT` 指定端口。

```bash
codex mcp add fingerprint-browser -- node "$PWD/bin/mcp.js"
codex mcp get fingerprint-browser
```

1. 用 `fp_profiles` 按名称筛选，确认 `profileId`。调用 `fp_agent` 后用 `fp_tabs` 核对标签。需要抓包时给 `fp_agent` 传 `withCapture:true`，记录 `capture.captureId`。该环境的所有页面都会纳入抓包。
2. 用 `fp_tab_open` 后台打开，或用 `fp_tab_read` 读取已有标签。`selector` 限制范围，`match` 匹配控件名称，`interactiveOnly:true` 省略正文。打开、点击、悬停和填写可带 `snapshot:true` 或 `snapshot:{selector:"form",match:"保存"}`。若出现 `snapshotError`，仅重试读取。
3. `fp_tab_click` 和 `fp_tab_hover` 支持 `motion:"smooth"`。用 `fp_tab_fill` 填写单个字段。`fp_batch` 在一个标签内依次执行 1–20 个 fill、hover、click 或 read 步骤。遇到警告或打开新标签时先检查回执。`fp_read_tabs` 的 `reads` 接受同一环境的 1–8 个不同 tabId 和各自的读取选项，按输入顺序逐项返回。用 `fp_tab_close` 关闭该会话创建的临时后台页。
4. 若按钮触发 API 请求，给 `fp_tab_click` 加上 `waitForRequest`，填写当前 `captureId`、URL 片段、可选 method、status 和 timeout 秒数。工具点击前记下序号，返回同一标签此后第一条匹配的已完成请求摘要。多个相同请求并发时要核对结果。超时后用 `fp_capture_list` 携带回执中的 `after` 检查，避免重复点击。
5. `fp_capture_status` 查状态，`fp_capture_list` 按序号升序筛选并用 `after:nextSeq` 翻页，`fp_capture_get` 查单条摘要，`fp_capture_wait` 等待新请求或指定序号后的请求。MCP 返回路径、状态、耗时和字节数等摘要，省略查询参数、请求头和正文。路径本身可能含有敏感信息。完整模式的详细内容可通过已有 CLI 按需查看。
6. `fp_capture_stop` 只停止本 MCP 会话创建的抓包。已有任务返回 `reused:true`，请保留原任务。轻量记录通过 `fp_capture_har` 导出至本机 `data/exports/`，返回路径与条数。重连后可用 CLI 按已确认归属的抓包 ID 停止原任务。

### 后台操作和每个环境的提示词

环境列表的「复制 AI 提示词」包含本机项目路径、管理端口、环境 ID 和标签页命令。把提示词与具体任务一起发给本机 AI。尚未开启自动化的环境可在复制时选择「开启自动化并复制」。

```bash
npm run --silent cli -- agent env_xxx --json
npm run --silent cli -- tabs env_xxx --json
npm run --silent cli -- tab-open env_xxx --url https://example.org --json
npm run --silent cli -- tab-read env_xxx --tab TAB_ID --json
npm run --silent cli -- tab-read-many env_xxx --tab TAB_ID1,TAB_ID2 --match 保存 --json
npm run --silent cli -- tab-locale env_xxx --tab TAB_ID --json
npm run --silent cli -- tab-fill env_xxx --tab TAB_ID --selector '#search' --text '查询内容'
npm run --silent cli -- tab-click env_xxx --tab TAB_ID --selector '#submit' --motion smooth --snapshot --scope '#result' --json
```

`agent` 会复用现有窗口。环境未运行时，它使用同一份 Cookie 和已保存的代理设置启动无头浏览器。后台新建页返回自己的 tabId，读取、点击和填写按这个 ID 定位。需要人手操作的页面可通过正常的「打开」或「有界面」启动可见窗口。该交互参考了 [Agent Tab Bridge](https://github.com/shibanyu333/agent-tab-bridge) 的后台标签页设计。

- `tab-read` 返回 `visibility`。有界面环境的可见页面只读，需要点击、填写时用 `tab-open` 后台打开可安全重访的网址。无头环境可直接操作起始页。
- 普通新标签链接和同步 `window.open()` 产生的首个 HTTP(S) 网址转为后台标签，返回 `openedTabId`。请在新页确认结果。依赖窗口间通信的登录弹窗可能无法完成，跨窗口表单会被拦截。收到警告请先核对状态，避免重复提交。异步弹窗、系统对话框和第三方 CDP 客户端主动切换窗口不受这些保护。
- `tab-locale` 只读。它返回网页语言、日期格式区域、时区，以及浏览器提供的语音总数、默认语音语言和同语种语音数量。无头环境可能没有可用语音。

### 内置网络抓包（面向 AI / 脚本）

启用自动化后可以记录本环境的网页请求，不需要安装代理或 CA 证书。实现复用浏览器原生 **CDP Network 域**，设计参考了 Playwright 的事件缓冲模型、Chrome DevTools 的 Network 面板、HAR 1.2 格式以及 mitmproxy 的按序记录思路；数据保存在 `data/captures/<环境ID>/`。完整模式可包含请求头、Cookie、请求体和响应体，属于敏感数据，请与 `data/db.json` 一并保管。

先在「编辑 → 高级」启用自动化端口，已运行的环境需重开。抓包覆盖该环境当前和后续打开的标签页。仅在授权范围内诊断网络。

管理界面默认勾选轻量抓包。AI 可用 `agent <ID> --with-capture --json` 连接并开启轻量抓包。若返回 `capture.reused: true`，已有任务会保留原模式，请检查 `capture.metadataOnly`，不要停止他人创建的任务。轻量模式在保存前移除网址中的账号、查询参数和片段，省略请求头、响应头、请求体、响应体和 WebSocket 消息帧。网址路径仍可能包含个人信息。单独调用 `capture-start` 时为兼容旧脚本仍默认完整模式。

```bash
npm run --silent cli -- agent env_xxx --with-capture --json
# 已运行的环境也可单独执行 capture-start env_xxx --metadata-only --json
npm run --silent cli -- capture-status env_xxx --json
npm run --silent cli -- capture-list env_xxx --limit 50 --json
npm run --silent cli -- capture-list env_xxx --method POST --status 4xx --url /api/ --json
npm run --silent cli -- capture-get env_xxx --request r12 --json
npm run --silent cli -- capture-wait env_xxx --method POST --url /api/login --timeout 15 --json
npm run --silent cli -- capture-har env_xxx --out capture.har
npm run --silent cli -- capture-stop env_xxx --json
```

- 记录 HTTP 请求/响应（method、URL、状态、请求/响应头、请求体、响应体、耗时、失败信息）和 WebSocket 握手及收发帧。
- 响应体默认保存（单条上限 1 MiB，可用 `--max-body` 调整；`--no-bodies` 仅省略响应体，轻量抓包用 `--metadata-only`），每条请求有递增序号 `seq`，`capture-list --after <seq>` 可增量拉取。
- `capture-wait` 适合 AI 工作流：先发命令等待下一条匹配的新请求（可按 URL、方法、状态码、关键字过滤），拿到完整响应体后再继续操作页面；若请求在等待开始前已完成，用 `capture-list --after <seq>` 查询。
- `capture-har` 导出标准 HAR 1.2，可直接放进 Chrome DevTools 或兼容工具分析；停止抓包后记录仍可查询和导出（默认保留最近 30 次）。
- 管理界面环境「⋯」菜单里也有「网络抓包」面板，可开始/停止、查看请求详情和导出 HAR。
- REST 接口：`POST /api/profiles/<ID>/capture/start|stop|wait`、`GET /api/profiles/<ID>/capture`、`GET /api/profiles/<ID>/capture/requests`、`GET /api/profiles/<ID>/capture/requests/<序号或rN>`、`GET /api/profiles/<ID>/capture/har`。

### 导出 Cookie

环境正在运行且有调试端口时，可以通过浏览器原生 CDP 读取完整 Cookie（包含 HttpOnly 和加密存储项），不会修改网页内容，也不会改动登录态。

```bash
npm run --silent cli -- cookies env_xxx --json
npm run --silent cli -- cookies env_xxx --domain chatgpt.com --json
npm run --silent cli -- cookies env_xxx --out ~/Desktop/cookies.json
npm run --silent cli -- cookies env_xxx --domain chatgpt.com --out ~/Desktop/cookies.txt --format netscape
```

- 支持 JSON 数组和 Netscape `cookies.txt` 两种格式，可通过 `--format json|netscape` 指定；省略 `--out` 时输出到标准输出，未指定 `--format` 时 `.txt` 后缀自动使用 Netscape 格式。
- `--domain chatgpt.com` 会同时匹配 `chatgpt.com` 和 `.chatgpt.com` 等子域。
- 环境未运行时会返回明确错误，请先开启自动化端口并重新打开环境。
- 管理界面「⋯」菜单里的「导出 Cookie」也支持按域名过滤并下载 JSON / Netscape 文件。
- REST 接口：`GET /api/profiles/<ID>/cookies?domain=...`。
- Cookie 属于敏感登录凭据，导出的文件默认设为仅当前用户可读写，请妥善保管。

### 无头模式与窗口启动

- **无头模式（`--headless=new`）**：可在「编辑环境 → 高级」或「批量创建」中勾选「默认以无头模式启动」，也可在环境列表点击「无头」/「无头打开选中」、在「⋯」菜单选择「无头模式打开」，或使用 CLI `start <ID> --headless` 及 `/api/v1/browser/start?profile_id=<ID>&headless=1`。默认无头的环境仍可通过「有界面」按钮或 `start <ID> --headed` 临时打开可见窗口。
- **环境编号和图标**。有界面启动时，Dock 图标与环境列表显示相同的编号和颜色。原有环境首次按存储顺序分配编号，重命名、分组或移入回收站再恢复时保持不变。克隆和导入重号时分配新编号。CLI 的 `list --json` 提供 `profileNumber` 和 `iconColor`，自动化仍使用 `user_id`。
- macOS 使用同卷 APFS 写时复制，在 `data/.dock-runtime.noindex/` 创建运行期应用副本，退出后注销并清理。管理端重启后检查遗留副本。无法创建临时图标时退回原浏览器图标并提示。仅勾选「编辑 → 高级 → 关闭后保留独立应用图标」时才生成持久副本。无头启动不创建图标。
- **设备参数的范围**。本机模式使用真实浏览器和本机硬件。调试端口、无头模式、窗口、Dock 和已保存的浏览器偏好都可能影响网页观察到的状态。自定义模式中的平台和硬件是配置值，不代表已验证的物理设备。

### 接入开源浏览器客户端

已有以下客户端时，可用它读取目标标签页的可访问性快照。将示例中的环境 ID 和端口换成本次 `connect` 返回的值。会话名称使用环境 ID，便于同时区分不同浏览器。

| 客户端 | 连接并查看页面 |
|---|---|
| [Microsoft Playwright CLI](https://github.com/microsoft/playwright-cli) | `playwright-cli -s=env_xxx attach --cdp=http://127.0.0.1:55744`。同一命名会话内依次使用 `tab-list`、`tab-select <序号>`、`snapshot`。用完运行 `playwright-cli -s=env_xxx detach`。 |
| [Vercel agent-browser](https://agent-browser.dev/cdp-mode) | `agent-browser --session env_xxx --cdp 55744 tab list`。同一命名会话内用 `tab <标签页ID>` 选择目标，再用 `snapshot -i` 列出可交互元素及其引用。 |

多个标签页并存时先核对目标页面的标题和地址。页面跳转或重新渲染后重新取快照，再使用新快照里的元素引用。

### 本机 HTTP 接口

同一台电脑上的客户端也可以调用 `GET /api/health`、`GET /api/v1/user/list`、`GET /api/profiles/<ID>/connection`。已有脚本使用的 `/api/v1/browser/start`、`stop` 和 `active` 接口继续可用。旧版 `start` 接口遵循已保存的自动化开关。完整的 `/api/state` 可能包含代理认证信息，列出环境时使用概要接口即可。

## 隐私边界

- **网站存储隔离**。Cookie、Local Storage 和浏览历史保存在各自的环境目录。关闭环境后数据会保留，以便下次继续使用。自定义启动参数不能覆盖管理端分配的用户数据、浏览器配置或磁盘缓存目录。
- **网站仍可读取浏览器特征**。历史记录里，两个环境曾呈现不同的 canvas 和 WebGL 结果，Pixelscan 也曾报告指纹修改。这些观察仅适用于当时的样本和内核。站点还可以结合登录账号、网络、行为等信号识别用户。
- **设置应用失败**。浏览器进程已启动但运行时设置加载失败时，列表会显示「部分浏览器设置未能应用」。这条提示报告加载错误；具体网站可以读取哪些值仍需在实际内核中验证。
- **本机访问权限**。管理端启动时会收紧配置文件和存储目录的文件权限。运行期间，本机管理 API 没有客户端身份验证，其他可访问回环端口的进程仍能读取完整状态和明文配置导出，其中可能包含代理密码。备份密码保护的是导出的加密文件。
- **恢复范围**。配置导入可恢复环境定义。迁移 Cookie 等浏览器数据时应先关闭环境，再备份 `profiles/`。恢复后能否继续登录，还取决于站点的会话有效期和浏览器的数据保护机制。

### 与 AdsPower 的对照（2026-11-27）

| 项目 | 本项目验证结果 | AdsPower 官方说明 |
|---|---|---|
| 环境隔离 | 两个临时系统 Chrome 环境访问同一测试站，Cookie 与 Local Storage 分开，原环境重启后仍可读回。 | [环境独立保存浏览数据](https://help.adspower.com/docs/creating_browser_profiles) |
| 数据恢复 | 可手动导出加密配置，本地浏览器数据需单独备份。当前没有按环境回退到历史版本的入口。 | [SunBrowser 可选保留最近五份本地缓存快照](https://help.adspower.com/docs/Cache-Data) |
| 多人管理 | 分组用于查找和批量操作，当前没有成员授权。 | [成员分组和功能权限](https://help.adspower.com/docs/members) |

本次核对使用本地源码、临时系统 Chrome 环境及 AdsPower 公开文档。两款产品在相同内核、设备和测试页面下的指纹表现仍待实测。

## 项目结构

```
指纹浏览器.app     双击启动（1MB，只是个壳，真正的程序在下面）
server/
  manager/         Go 管理端、原子存储和本机直连启动
  driver.js        浏览器适配进程（标准输入输出管道）
  store.js         浏览器目录与文件工具
  fingerprint.js   指纹参数生成、国家→语言时区定位映射
  capture.js       内置网络抓包（CDP Network / HAR / WebSocket）
  cookies.js       Cookie 读取与 JSON / Netscape 导出
  proxy-relay.js   本地代理中继 ★ 解决 SOCKS5 密码认证
  launcher.js      启动编排、窗口排布、进程接管
  ipcheck.js       代理连通性和出口 IP 检测
  engines.js       内核下载安装
  cdp-stealth.js   系统 Chrome 的降级补丁层
web/               管理界面（原生 JS，无构建步骤）
bin/               命令行入口
browsers/          下载的浏览器内核（大小随版本变化）
profiles/          各环境的 Cookie / 登录态 ★ 记得备份
data/db.json       全部配置 ★ 记得备份
data/captures/     抓包记录（含请求/响应体，按环境分目录）
```
