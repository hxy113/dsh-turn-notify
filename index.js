// dsh-turn-notify
// 回合结束 Windows toast 通知, 点击跳回对应会话。
//
// 触发: agent/turn-stopping(serial, 根会话, 排除子代理/工作流)
// 通道: powershell.exe -STA + WinRT ToastNotificationManager(仅 Windows 10/11;
//       pwsh 7 无法加载 WinRT 类型, 故保留系统自带 5.1)
// 发送者: 注册表 HKCU\Software\Classes\AppUserModelId\DeepSeekHarness.DSH 的
//       DisplayName(首次使用时自动注册, 卸载时清理)
// 跳转: toast activationType="protocol" → /jump-session 路由 → 写
//       localStorage['dsh.sessions.current'] → GUI 主页自动打开该会话

export const name = 'dsh-turn-notify'

export function apply(ctx) {
  const subprocess = ctx.get('subprocess')
  if (subprocess === undefined) return
  const sandboxPolicy = ctx.get('sandboxPolicy')
  const sessionTitle = ctx.get('sessionTitle')
  const sessionQuery = ctx.get('sessionQuery')
  const agents = ctx.get('agents')
  const webServer = ctx.get('webServer')

  const AUMID = 'DeepSeekHarness.DSH'
  const DQ = String.fromCharCode(34)
  const SQ = String.fromCharCode(39)

  // PowerShell 单引号字符串内的文本: 单引号翻倍; XML 文本/属性: 转义 & < > " '
  const psSafe = (s) => String(s).replace(/'/g, "''")
  const xmlEscape = (s) => psSafe(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')

  const base64 = (bytes) => {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
    let out = ''
    for (let i = 0; i < bytes.length; i += 3) {
      const b0 = bytes[i]
      const b1 = bytes[i + 1]
      const b2 = bytes[i + 2]
      out += chars[b0 >> 2]
      out += chars[((b0 & 3) << 4) | (b1 === undefined ? 0 : b1 >> 4)]
      out += b1 === undefined ? '=' : chars[((b1 & 15) << 2) | (b2 === undefined ? 0 : b2 >> 6)]
      out += b2 === undefined ? '=' : chars[b2 & 63]
    }
    return out
  }

  const encodedCommand = (script) => {
    const bytes = []
    for (let i = 0; i < script.length; i++) {
      const c = script.charCodeAt(i)
      bytes.push(c & 0xff, c >> 8)
    }
    return base64(bytes)
  }

  const spawnPs = (script) => {
    const cwd = sandboxPolicy !== undefined ? sandboxPolicy.workspaceRoot : undefined
    try {
      const handle = subprocess.spawn({
        argv: ['powershell.exe', '-NoProfile', '-STA', '-WindowStyle', 'Hidden', '-EncodedCommand', encodedCommand(script)],
        cwd: cwd || 'C:\\',
        stdio: { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' },
        graceMs: 5000,
      })
      handle.done.catch(() => {})
    } catch (err) {
      console.error('turn-notify: spawn failed', err)
    }
  }

  // 点击 toast 后的落地页: 写入 localStorage 恢复会话, 再跳转 GUI 主页
  if (webServer !== undefined) {
    ctx.effect(() => webServer.register({
      kind: 'exact',
      path: '/jump-session',
      handler: (req, res) => {
        try {
          const query = String(req.url || '').split('?')[1] || ''
          const match = query.match(/(?:^|[?&])sid=([0-9A-Za-z-]+)/)
          if (match === null) {
            res.statusCode = 400
            res.end('missing sid')
            return
          }
          const html = [
            '<!doctype html><html lang=', DQ, 'zh', DQ, '><head><meta charset=', DQ, 'utf-8', DQ, '><title>打开会话</title></head><body><script>localStorage.setItem(', SQ, 'dsh.sessions.current', SQ, ', JSON.stringify({ sessionId: ', SQ, match[1], SQ, ' }));location.replace(', SQ, '/', SQ, ');</script></body></html>',
          ].join('')
          res.setHeader('Content-Type', 'text/html; charset=utf-8')
          res.end(html)
        } catch (err) {
          res.statusCode = 500
          res.end('error')
        }
      },
    }))
  }

  const showToast = (title, body, sid) => {
    const port = webServer !== undefined ? webServer.port : 3080
    const launch = 'http://127.0.0.1:' + port + '/jump-session?sid=' + sid
    const xmlLine = [
      SQ, '<toast activationType=', DQ, 'protocol', DQ, ' launch=', DQ, xmlEscape(launch), DQ,
      '><visual><binding template=', DQ, 'ToastGeneric', DQ, '><text>', xmlEscape(title),
      '</text><text>', xmlEscape(body), '</text></binding></visual></toast>', SQ,
    ].join('')
    const script = [
      "$ErrorActionPreference = 'SilentlyContinue'",
      "$reg = 'HKCU:\\Software\\Classes\\AppUserModelId\\DeepSeekHarness.DSH'",
      'if (-not (Test-Path $reg)) {',
      '  New-Item -Path $reg -Force | Out-Null',
      "  New-ItemProperty -Path $reg -Name 'DisplayName' -Value 'DeepSeek Harness' -PropertyType String -Force | Out-Null",
      '  New-ItemProperty -Path $reg -Name "IconUri" -Value "$env:SystemRoot\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -PropertyType String -Force | Out-Null',
      '}',
      '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
      '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null',
      '$xml = ' + xmlLine,
      '$doc = New-Object Windows.Data.Xml.Dom.XmlDocument',
      '$doc.LoadXml($xml)',
      '$toast = New-Object Windows.UI.Notifications.ToastNotification $doc',
      "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('" + AUMID + "').Show($toast)",
    ].join('\n')
    spawnPs(script)
  }

  // 卸载时清理: 删除我们注册的 AUMID 键和遗留快捷方式
  ctx.effect(() => () => {
    const cleanup = [
      "$ErrorActionPreference = 'SilentlyContinue'",
      "Remove-Item -Path 'HKCU:\\Software\\Classes\\AppUserModelId\\DeepSeekHarness.DSH' -Recurse -Force -ErrorAction SilentlyContinue",
      "Remove-Item -Force -ErrorAction SilentlyContinue (Join-Path $env:APPDATA 'Microsoft\\Windows\\Start Menu\\Programs\\DeepSeek Harness.lnk')",
    ].join('\n')
    spawnPs(cleanup)
  })

  ctx.on('agent/turn-stopping', (payload) => {
    // 只通知根会话(交互式会话), 跳过子代理/工作流内部回合
    if (agents === undefined || !agents.roots().some((root) => root === payload.agent)) return
    // 标题 = 会话标题; 正文 = 最后一条 AI 回复的开头
    let title = 'DeepSeek Harness'
    if (sessionTitle !== undefined) {
      const snap = sessionTitle.get(payload.agent.session)
      if (snap !== undefined && snap.title) title = snap.title
    }
    const sid = String(payload.agent.id)
    const fallback = '回合 #' + payload.turn + ' 已完成'
    const send = (body) => {
      console.log('turn-notify: ' + title + ' - ' + body)
      showToast(title, body, sid)
    }
    if (sessionQuery === undefined) {
      send(fallback)
      return
    }
    sessionQuery
      .filterEvents(payload.agent.id, [{ kind: 'type', values: ['assistant/message'] }])
      .then((docs) => {
        const last = docs.length > 0 ? docs[docs.length - 1] : undefined
        const text = last !== undefined ? String(last.text).trim() : ''
        if (text.length === 0) {
          send(fallback)
          return
        }
        const preview = text.length > 120 ? text.slice(0, 120) + '…' : text
        send(preview)
      })
      .catch(() => send(fallback))
  })
}
