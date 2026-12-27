export function agentPrompt(profile, projectDir, port) {
  const id = profile.id;
  if (!/^[a-z0-9_-]+$/i.test(id)) throw new Error('环境 ID 无效');
  const inProject = projectDir ? "cd '" + projectDir.replaceAll("'", "'\\''") + "'" : 'cd ~/指纹';
  const cli = 'npm run --silent cli -- ';
  const flags = (port && port !== '3131' ? ' --port ' + Number(port) : '') + ' --json';
  return [
    '请在我的 Mac 上操作指纹浏览器环境 ' + JSON.stringify(profile.name) + '，环境 ID 为 ' + id + '。',
    '可使用 fingerprint-browser MCP，传 profileId=' + id + '。先调用 fp_agent 和 fp_tabs。下方 CLI 命令可用于没有 MCP 的客户端。',
    'fp_tab_open 支持 snapshot:true，fp_tab_read 支持 selector 和 match。多页用 fp_read_tabs，同页连续操作用 fp_batch。只用 fp_tab_close 关闭你创建的临时页。',
    '需要诊断网络时给 fp_agent 传 withCapture:true。fp_tab_click 可带 waitForRequest，传 captureId 和 url，在一次调用里点击并等待对应请求。只停止自己创建的抓包。',
    '先进入项目目录，再连接此环境：', inProject, cli + 'agent ' + id + flags,
    '已经打开的环境会被复用；尚未打开的环境会以无窗口模式启动。遇到自动化未授权或连接错误时，请告知我。',
    '先列出标签页：', cli + 'tabs ' + id + flags,
    '操作已有网页时，按网址和标题核对目标。需要新页面时，在后台新建：',
    cli + 'tab-open ' + id + ' --url "https://目标网址"' + flags,
    '以下命令请使用返回的真实 tabId 和元素选择器：',
    cli + 'tab-read ' + id + ' --tab TAB_ID' + flags,
    cli + 'tab-click ' + id + ' --tab TAB_ID --selector "CSS" --motion smooth --snapshot' + flags,
    cli + 'tab-fill ' + id + ' --tab TAB_ID --selector "CSS" --text "填写内容"' + flags,
    '全程使用后台标签页命令。保留我的前台窗口和其他标签，不要切换、激活、还原窗口或使用桌面鼠标键盘。若有界面环境的目标页正在显示，只读取该页。需要交互时用 tab-open 在后台打开可安全重访的网址。',
    '点击或填写返回 openedTabId 时，读取该后台新页确认结果。收到弹窗或提交警告时，先核对页面，不要重复提交。完成后读取页面确认结果。',
    '需要核对网页语言、日期格式、时区或朗读语音时使用以下命令。',
    cli + 'tab-locale ' + id + ' --tab TAB_ID' + flags,
    '需要诊断网络时，可以连接并开始轻量抓包。若返回 reused 为 true，保留原抓包任务。网址路径仍可能含敏感信息。',
    cli + 'agent ' + id + ' --with-capture' + flags,
    cli + 'capture-list ' + id + ' --limit 50' + flags,
    cli + 'capture-get ' + id + ' --request 请求ID' + flags,
    '等待新请求可用 capture-wait（--url / --method / --status / --search），导出 HAR 用 capture-har --out 文件，仅停止自己创建的抓包，用 capture-stop 环境ID --capture 抓包ID。',
    '本次任务：',
  ].join('\n');
}
