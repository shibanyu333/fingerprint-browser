export function agentPrompt(profile, projectDir, port) {
  const id = profile.id;
  if (!/^[a-z0-9_-]+$/i.test(id)) throw new Error('环境 ID 无效');
  const inProject = projectDir ? "cd '" + projectDir.replaceAll("'", "'\\''") + "'" : 'cd ~/指纹';
  const cli = 'npm run --silent cli -- ';
  const flags = (port && port !== '3131' ? ' --port ' + Number(port) : '') + ' --json';
  return [
    '请在我的 Mac 上操作指纹浏览器环境 ' + JSON.stringify(profile.name) + '，环境 ID 为 ' + id + '。',
    '先进入项目目录，再连接此环境：', inProject, cli + 'agent ' + id + flags,
    '已经打开的环境会被复用；尚未打开的环境会以无窗口模式启动。遇到自动化未授权或连接错误时，请告知我。',
    '先列出标签页：', cli + 'tabs ' + id + flags,
    '操作已有网页时，按网址和标题核对目标。需要新页面时，在后台新建：',
    cli + 'tab-open ' + id + ' --url "https://目标网址"' + flags,
    '以下命令请使用返回的真实 tabId 和元素选择器：',
    cli + 'tab-read ' + id + ' --tab TAB_ID' + flags,
    cli + 'tab-click ' + id + ' --tab TAB_ID --selector "CSS"' + flags,
    cli + 'tab-fill ' + id + ' --tab TAB_ID --selector "CSS" --text "填写内容"' + flags,
    '全程在指定标签页后台操作，保留我的前台窗口、其他标签页及现有连接。完成后读取页面确认结果。',
    '需要查看网页发出的网络请求（抓包）时，先确保环境已运行：',
    cli + 'capture-start ' + id + flags,
    cli + 'capture-list ' + id + ' --limit 50' + flags,
    cli + 'capture-get ' + id + ' --request 请求ID' + flags,
    '等待新请求可用 capture-wait（--url / --method / --status / --search），导出 HAR 用 capture-har --out 文件，结束后 capture-stop。',
    '需要导出 Cookie 可用 cookies ' + id + ' --domain 域名 --out 文件（支持 --format json|netscape，需环境运行），Cookie 属于敏感凭据。',
    '本次任务：',
  ].join('\n');
}
