# 本项目的浏览器入口

用户要求操作某个环境时，在项目目录运行 `npm run --silent cli -- list --json`，用 `name` 和 `user_id` 定位目标。重名时用 ID 区分。`running` 表示窗口正在运行，`automation` 表示已在环境设置中启用自动化端口。

AI 后台任务使用 `agent <ID> --json`，已打开的环境会被复用。通过 `tabs <ID> --json` 核对标题、网址和 tabId；需要新页时用 `tab-open <ID> --url <网址> --json`。用 `tab-read`、`tab-click`、`tab-fill` 和显式的 `--tab` 操作目标。用户要看到窗口时使用 `start <ID> --headed`（或 `start <ID>`）打开目标，需要无头模式启动时使用 `start <ID> --headless`。使用 `connect <ID> --json` 获取当前会话的 `cdpUrl` 和 `cdpPort`，完整命令以 `npm run --silent cli --` 开头。获取地址后，用现有 CDP 客户端连接，核对目标标签页再操作。下次启动时端口可能变化。仅在用户要求关闭环境时使用 `stop <ID>`。

默认保留用户当前窗口与选中标签。优先使用后台标签页命令，不调用激活标签、置前、还原窗口或桌面输入。可见窗口中正在显示的目标页只读，交互时用 `tab-open` 在后台打开可安全重访的网址。点击或填写返回 `openedTabId` 时，用该 ID 读取新页。遇到弹窗警告先核对结果，避免重复提交。用 `tab-locale <ID> --tab <tabId> --json` 检查网页语言、时区与可用朗读语音。

开源客户端示例和错误码见 [README](README.md#接入开源浏览器客户端)。

已配置 `fingerprint-browser` MCP 时，可以用 `fp_profiles` 核对环境，`fp_agent` 连接，`fp_tabs` 确认页面。工具按 `profileId` 和 `tabId` 定位，使用本项目的 CSS 选择器。优先用 `fp_read_tabs` 并行读取不同标签，`fp_batch` 串行执行同一标签的已知动作。用 `fp_tab_close` 回收本次创建的临时后台页。若返回 `snapshotError`，保留操作结果，仅重试读取。

诊断网络时，给 `fp_agent` 传 `withCapture:true`，记录 `capture.captureId` 和 `owned`。按钮触发的请求可用 `fp_tab_click` 带 `waitForRequest:{captureId,url,method}`，工具会从点击前记录的序号开始查找。超时先用 `fp_capture_list` 核对已完成的请求。仅停止归属自己的抓包，详见 [MCP 调用说明](README.md#通过-mcp-调用后台标签和网络诊断)。

使用 `--help --json` 可以离线读取命令和参数。用户要恢复误删的环境时，先用 `trash --json` 定位原 ID，再用 `restore <ID> --json`。

需要查看网页网络请求（抓包）时，先确保环境已运行并有调试端口（先在高级设置中开启自动化，已运行的环境需重开），然后：

```bash
npm run --silent cli -- agent <ID> --with-capture --json
npm run --silent cli -- capture-list <ID> --limit 50 --json
npm run --silent cli -- capture-get <ID> --request r12 --json
npm run --silent cli -- capture-wait <ID> --method POST --url /api/ --timeout 15 --json
npm run --silent cli -- capture-har <ID> --out capture.har
npm run --silent cli -- capture-stop <ID> --capture <本次抓包ID> --json
```

`--with-capture` 新建轻量抓包，省略查询参数、头、正文和消息帧。若返回 `capture.reused: true`，已有任务保持原模式，不要停止。网址路径仍可能含有敏感数据。

`capture-wait` 只等待命令调用之后出现的新请求；若请求可能已经开始或已完成，先用 `capture-list --after <seq>` 或 `capture-list --url <关键字>` 查询。抓包记录停止后仍可查询，导出 HAR 用 `capture-har`。

需要导出某个运行中环境的 Cookie 时，用：

```bash
npm run --silent cli -- cookies <ID> --json
npm run --silent cli -- cookies <ID> --domain chatgpt.com --out cookies.json
npm run --silent cli -- cookies <ID> --domain chatgpt.com --out cookies.txt --format netscape
```

`cookies` 需要环境正在运行并具有调试端口；环境未运行时会返回错误。导出结果含完整登录凭据，不要写入日志或提交到仓库。
