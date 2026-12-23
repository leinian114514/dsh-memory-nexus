/**
 * dsh-memory-nexus（原 dsh-memory）— browser half（2026-11-18 恢复并改）
 *
 * 侧栏 `sidebar.panellist` 放一个入口，`main` 槽位用 iframe 挂出面板块。
 * 面板本体是 host 侧 `/dsh-memory/panel` 返回的 HTML —— 渲染逻辑不用写进 React，
 * 改面板不用重启。
 *
 * ⚠️ 经典 script，不是 ESM：window.__ModuleLoader__.load + factory(require)。
 * ⚠️ `id` 必须和 package.json 的 name 一致（`dsh-memory-nexus`），否则静默不加载。
 * ⚠️ 导出必须是带 apply 的对象。
 */
window.__ModuleLoader__.load({
  id: 'dsh-memory-nexus',
  factory: (require) => {
    var React = require('react')
    var h = React.createElement

    var PANEL = '/dsh-memory/panel'

    function Icon() {
      return h(
        'div',
        {
          style: {
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            width: '100%',
            height: '100%',
            fontSize: '15px',
            lineHeight: 1,
            userSelect: 'none',
          },
          title: '记忆中心：项目核心开关 / 统计 / 检索',
        },
        '🧠',
      )
    }

    function Panel() {
      return h('iframe', {
        src: PANEL,
        title: '记忆中心',
        style: {
          width: '100%',
          height: '100%',
          border: 0,
          display: 'block',
          background: '#14161b',
        },
      })
    }

    class Boundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { err: null }
      }
      static getDerivedStateFromError(e) {
        return { err: e }
      }
      componentDidCatch(e, info) {
        try {
          console.error('[dsh-memory]', e, info)
        } catch {}
      }
      render() {
        if (this.state.err) {
          var e = this.state.err
          return h(
            'div',
            {
              style: {
                padding: 20,
                color: '#ff9a9a',
                fontSize: 12.5,
                lineHeight: 1.7,
                whiteSpace: 'pre-wrap',
              },
            },
            '记忆面板出错：',
            String((e && e.message) || e),
          )
        }
        return this.props.children
      }
    }

    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    /**
     * 会话标题栏那一行的「冲水键」。
     *
     * 为什么放这儿：
     *   ① 面板里那个入口在最底下，找起来麻烦；
     *   ② 更要紧的是**归属**——面板在侧栏，跟"哪个会话"没有绑定关系，
     *      以前只能靠 host 侧猜「最后一个结束回合的 agent」，两个窗口切一下就压错窗口，
     *      而压缩是不可逆的。
     *   这个 slot 的 props 带 `sessionId`（宿主自己的定时任务按钮 ScheduleCatalogAction
     *   也是这么取的），所以按钮天生知道自己在哪个会话 —— 压的一定是这个窗口。
     *
     * 三个状态用图标表达，不弹 toast：那一行本来就窄，弹窗会挡住别的东西。
     */
    var CONFIGS = {
      idle: { icon: '🧻', tip: '压缩本会话（冲水键）—— 只压这个窗口' },
      sending: { icon: '⏳', tip: '已发出，正在排队等空闲…' },
      ok: { icon: '✅', tip: '已排上队，等回合空闲后开始压' },
      err: { icon: '⚠️', tip: '没压成' },
    }

    function CompactButton(props) {
      var sid = (props && (props.sessionId || props.id)) || ''
      var s = React.useState('idle')
      var state = s[0]
      var setState = s[1]
      var m = React.useState('')
      var msg = m[0]
      var setMsg = m[1]

      function resetLater() {
        setTimeout(function () {
          setState('idle')
          setMsg('')
        }, 4000)
      }

      function onClick() {
        if (state === 'sending') return
        if (!sid) {
          setState('err')
          setMsg('拿不到本窗口的 sessionId，没法确定压哪个')
          resetLater()
          return
        }
        setState('sending')
        setMsg('')
        fetch('/dsh-memory/compact?session=' + encodeURIComponent(String(sid)), {
          method: 'POST',
          // trustOk 的第 ④ 道闸：自定义头（跨站带不上）
          headers: { 'x-dsh-memory-panel': '1' },
        })
          .then(function (r) {
            return r.json()
          })
          .then(function (j) {
            if (j && j.ok) {
              setState('ok')
              setMsg('已排队：' + (j.sid8 || ''))
            } else {
              setState('err')
              setMsg((j && j.error) || '未知错误')
            }
            resetLater()
          })
          .catch(function (e) {
            setState('err')
            setMsg(String((e && e.message) || e))
            resetLater()
          })
      }

      var cfg = CONFIGS[state] || CONFIGS.idle
      return h(
        'button',
        {
          type: 'button',
          onClick: onClick,
          title: msg ? cfg.tip + '\n' + msg : cfg.tip,
          'aria-label': '压缩本会话',
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            width: 26,
            height: 26,
            padding: 0,
            border: 0,
            borderRadius: 6,
            background: 'transparent',
            color: 'inherit',
            cursor: state === 'sending' ? 'default' : 'pointer',
            fontSize: 14,
            lineHeight: 1,
            opacity: state === 'sending' ? 0.6 : 1,
          },
        },
        cfg.icon,
      )
    }

    /**
     * 插件设置卡片（2026-12-17）：给每个功能模块 / 每个工具一个开关。
     * 挂在「插件 → dsh-memory-nexus」详情页的 Configuration 区（plugins.bundle.config slot）。
     * 读写走 host 自己的 /dsh-memory/features（存 <dataDir>/features.json，所有窗口共用），
     * 不经过 DSH 的 Config schema —— dsh-memory 的 cordis 配置是一堆启动期字段，
     * 且开关要「点了立刻生效不重启」。
     */
    var FEATURES_URL = '/dsh-memory/features'

    function FeatureRow(props) {
      var it = props.it
      var kind = props.kind
      var onToggle = props.onToggle
      var btnStyle = {
        minWidth: 54,
        padding: '3px 10px',
        borderRadius: 999,
        border: '1px solid ' + (it.on ? 'rgba(90,170,255,.65)' : 'rgba(128,128,128,.35)'),
        background: it.on ? 'rgba(70,140,255,.22)' : 'transparent',
        color: 'inherit',
        fontSize: 12,
        cursor: props.busy ? 'default' : 'pointer',
        opacity: props.busy ? 0.5 : 1,
      }
      return h(
        'div',
        {
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            padding: '6px 0',
            borderBottom: '1px solid rgba(128,128,128,.14)',
          },
        },
        h(
          'div',
          { style: { flex: 1, minWidth: 0 } },
          h(
            'div',
            { style: { fontSize: 13, lineHeight: 1.5 } },
            it.label || it.key,
            kind === 'tools'
              ? h('span', { style: { opacity: 0.45, marginLeft: 8, fontSize: 11.5 } }, it.name)
              : null,
          ),
          it.desc
            ? h('div', { style: { opacity: 0.6, fontSize: 11.5, lineHeight: 1.5, marginTop: 1 } }, it.desc)
            : null,
        ),
        h('button', { type: 'button', disabled: props.busy, onClick: onToggle, style: btnStyle }, it.on ? '已开' : '已关'),
      )
    }

    function FeatureCard() {
      var ds = React.useState(null)
      var data = ds[0]
      var setData = ds[1]
      var es = React.useState('')
      var err = es[0]
      var setErr = es[1]
      var bs = React.useState(false)
      var busy = bs[0]
      var setBusy = bs[1]

      function load() {
        fetch(FEATURES_URL, { headers: { 'x-dsh-memory-panel': '1' }, cache: 'no-store' })
          .then(function (r) { return r.json() })
          .then(function (j) {
            if (j && j.ok) setData(j)
            else setErr((j && j.error) || '返回格式不对')
          })
          .catch(function (e) { setErr(String((e && e.message) || e)) })
      }
      React.useEffect(function () { load() }, [])

      function post(body) {
        if (busy) return
        setBusy(true)
        fetch(FEATURES_URL, {
          method: 'POST',
          headers: { 'x-dsh-memory-panel': '1', 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
          .then(function (r) { return r.json() })
          .then(function (j) {
            setBusy(false)
            if (j && j.ok) { setData(j); setErr('') }
            else setErr((j && j.error) || '保存失败')
          })
          .catch(function (e) { setBusy(false); setErr(String((e && e.message) || e)) })
      }

      function toggle(kind, it) {
        var body = {}
        body[kind] = {}
        body[kind][it.key] = !it.on
        post(body)
      }

      var card = {
        marginTop: 18,
        padding: '14px 16px 10px',
        border: '1px solid rgba(128,128,128,.22)',
        borderRadius: 10,
        fontSize: 13,
      }

      if (!data) {
        return h('div', { style: card }, err ? '加载失败：' + err : '加载中…')
      }

      return h(
        'div',
        { style: card },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' } },
          h('div', { style: { fontSize: 14, fontWeight: 600 } }, '记忆中枢 · 功能开关'),
          h(
            'button',
            {
              type: 'button',
              disabled: busy,
              onClick: function () { post({ reset: true }) },
              style: {
                marginLeft: 'auto',
                padding: '3px 10px',
                fontSize: 12,
                border: '1px solid rgba(128,128,128,.35)',
                borderRadius: 999,
                background: 'transparent',
                color: 'inherit',
                cursor: 'pointer',
              },
            },
            '全部恢复默认',
          ),
        ),
        h(
          'div',
          { style: { opacity: 0.55, fontSize: 12, lineHeight: 1.6, marginTop: 4 } },
          '改了立即生效并保存（所有窗口共用同一份）。开关文件：' + String(data.featuresFile || ''),
        ),
        err ? h('div', { style: { color: '#ff9a9a', fontSize: 12, marginTop: 6 } }, err) : null,
        h('div', { style: { marginTop: 12, fontSize: 12, fontWeight: 600, opacity: 0.8 } }, '功能模块'),
        data.modules.map(function (it) {
          return h(FeatureRow, {
            key: 'm:' + it.key,
            it: it,
            kind: 'modules',
            busy: busy,
            onToggle: function () { toggle('modules', it) },
          })
        }),
        h(
          'div',
          { style: { marginTop: 16, fontSize: 12, fontWeight: 600, opacity: 0.8 } },
          '工具（' + data.tools.length + ' 个）',
        ),
        data.tools.map(function (it) {
          return h(FeatureRow, {
            key: 't:' + it.key,
            it: it,
            kind: 'tools',
            busy: busy,
            onToggle: function () { toggle('tools', it) },
          })
        }),
      )
    }

    exports.name = 'dsh-memory-client'
    exports.inject = ['slots']
    exports.apply = function apply(ctx) {
      // 2026-12-17：插件详情页的设置卡片（功能模块 / 工具开关）
      ctx.slots.inject('plugins.bundle.config', function () {
        return ctx.slots.register(
          { name: 'plugins.bundle.config', key: 'dsh-memory-nexus' },
          function () {
            return h(Boundary, null, h(FeatureCard, null))
          },
        )
      })
      ctx.slots.inject('sidebar.panellist', function () {
        return ctx.slots.register(
          {
            name: 'sidebar.panellist',
            id: 'dsh-memory',
            order: 22,
            label: function () {
              return '记忆'
            },
          },
          Icon,
        )
      })
      ctx.slots.inject('main', function () {
        return ctx.slots.register({ name: 'main', key: 'dsh-memory' }, function () {
          return h(Boundary, null, h(Panel, null))
        })
      })
      // 会话标题栏的冲水键（绑定本会话，不靠猜）
      ctx.slots.inject('conversation.session.header.utilities', function () {
        return ctx.slots.register(
          {
            name: 'conversation.session.header.utilities',
            id: 'dsh-memory-compact',
            order: 45,
            label: function () {
              return '压缩本会话'
            },
          },
          function (props) {
            return h(Boundary, null, h(CompactButton, props))
          },
        )
      })
    }

    return module.exports
  },
})
