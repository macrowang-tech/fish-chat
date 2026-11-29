// 鱼 · 聊天 —— 网页半边（v0.2）
//
// 右侧栏「鱼」分页：三色气泡 + 头像 + 日期分隔 + 回复引用 + 软删除 + 未读红点。
// 资料从宿主半边 /dsh-fish-chat/* 拿，增量轮询（after=），不用每次抓全部。

window.__ModuleLoader__.load({
  id: 'fish-chat',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports

    const React = require('react')
    const inject = ['slots']
    const h = React.createElement

    const B = '/dsh-fish-chat'
    const KEY = 'fish-chat'
    const ME = 'gang'

    const C = {
      gang: { bg: 'rgba(192,57,43,.10)', bd: 'rgba(192,57,43,.32)', name: '#a5311f', tag: '你', solid: '#c0392b' },
      an: { bg: 'rgba(27,26,51,.08)', bd: 'rgba(27,26,51,.26)', name: '#2b2a4a', tag: '岸', solid: '#2b2a4a' },
      yu: { bg: 'rgba(90,120,190,.12)', bd: 'rgba(90,120,190,.34)', name: '#3a5a9a', tag: '小鱼', solid: '#3a5a9a' },
    }

    // 气泡颜色由「一个人的主色」算出来 —— 这样改一个颜色，三个色阶一起变
    const hexRgb = (hex) => {
      const x = hex.replace('#', '')
      return [0, 2, 4].map((i) => parseInt(x.slice(i, i + 2), 16))
    }
    const tint = (hex, a) => {
      const [r, g, b] = hexRgb(hex)
      return `rgba(${r},${g},${b},${a})`
    }
    /** 把宿主的 people 配置套到 C 上（C 是可变对象，组件渲染时读） */
    let lastPeople = null
    function applyPeople(people) {
      if (!people) return
      lastPeople = JSON.parse(JSON.stringify(people))
      for (const id of Object.keys(people)) {
        const p = people[id] || {}
        const ok = /^#[0-9a-fA-F]{6}$/.test(String(p.color || ''))
        const solid = ok ? p.color : (C[id] ? C[id].solid : '#666666')
        const label = String(p.name || id)
        C[id] = {
          ...(C[id] || {}),
          solid,
          bg: tint(solid, 0.10),
          bd: tint(solid, 0.32),
          name: solid,
          tag: label,
          label,
        }
      }
    }

    const api = {
      get: (p) => fetch(B + p, { cache: 'no-store' }).then((r) => r.json()).catch(() => null),
      post: (p, body) => fetch(B + p, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body || {}),
      }).then((r) => r.json()).catch((e) => ({ ok: false, error: String((e && e.message) || e) })),
    }

    const pad = (n) => String(n).padStart(2, '0')
    const dayKey = (iso) => {
      const d = new Date(iso)
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
    }
    const dayLabel = (iso) => {
      const d = new Date(iso)
      const now = new Date()
      if (dayKey(iso) === dayKey(now.toISOString())) return '今天'
      const y = new Date(now.getTime() - 86400000)
      if (dayKey(iso) === dayKey(y.toISOString())) return '昨天'
      return `${d.getMonth() + 1} 月 ${d.getDate()} 日`
    }
    const hhmm = (iso) => {
      const d = new Date(iso)
      return `${pad(d.getHours())}:${pad(d.getMinutes())}`
    }

    function Avatar({ who, size = 28, pickable = false }) {
      const c = C[who] || C.an
      const [bad, setBad] = React.useState(false)
      const [ver, setVer] = React.useState(0)
      const fileRef = React.useRef(null)
      const style = {
        width: size, height: size, borderRadius: '50%', flex: '0 0 auto',
        background: c.bg, border: `1px solid ${c.bd}`,
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        fontSize: size * 0.42, color: c.name, overflow: 'hidden',
        position: 'relative',
      }
      const onPick = async (file) => {
        if (!file) return
        const dataUrl = await new Promise((res, rej) => {
          const fr = new FileReader()
          fr.onload = () => res(fr.result)
          fr.onerror = rej
          fr.readAsDataURL(file)
        })
        const r = await api.post('/avatar', { who, data: dataUrl })
        if (r && r.ok) { setBad(false); setVer(Date.now()) }
      }
      const inner = bad
        ? c.tag.slice(-1)
        : h('img', {
            src: `${B}/avatar?who=${who}${ver ? `&v=${ver}` : ''}`,
            alt: c.tag,
            onError: () => setBad(true),
            style: { width: '100%', height: '100%', objectFit: 'cover' },
          })
      if (!pickable) return h('div', { style }, inner)
      return h('div', {
        style: { ...style, cursor: 'pointer' },
        title: '点一下换头像',
        onClick: () => fileRef.current && fileRef.current.click(),
      },
        inner,
        h('input', {
          ref: fileRef, type: 'file', accept: 'image/*', style: { display: 'none' },
          onChange: (e) => { onPick(e.target.files && e.target.files[0]); e.target.value = '' },
        }),
      )
    }

    const MAXH = 132   // 收起來的高度，約 6 行

    function Bubble({ m, bySeq, readMarks, onReply, onDelete, onSpeak, speaking, urgent, onFlag }) {
      const c = C[m.from] || C.an
      const mine = m.from === ME
      const quoted = m.replyTo ? bySeq[m.replyTo] : null
      const canSpeak = !mine && !m.deleted
      const bodyRef = React.useRef(null)
      const [over, setOver] = React.useState(false)
      const [open, setOpen] = React.useState(false)

      // 只有真的裝不下才給「展開」——按長度猜會猜錯
      React.useEffect(() => {
        const el = bodyRef.current
        if (!el) return
        setOver(el.scrollHeight > MAXH + 4)
      }, [m.text, m.deleted])

      // 谁读过这一则（只有自己发的才显示，别人的已读不关你的事）
      const readers = mine
        ? Object.keys(readMarks || {})
            .filter((k) => k !== ME && Number(readMarks[k]) >= m.seq)
            .map((k) => (C[k] || C.an).tag)
        : []
      return h('div', {
        style: {
          display: 'flex', flexDirection: mine ? 'row-reverse' : 'row',
          gap: 8, marginBottom: 12, alignItems: 'flex-start',
        },
      },
        h(Avatar, { who: m.from, pickable: true }),
        h('div', { style: { maxWidth: '80%', display: 'flex', flexDirection: 'column', alignItems: mine ? 'flex-end' : 'flex-start' } },
          m.image
            ? h('img', {
                src: `${B}/file?name=${m.image}`,
                alt: '图片',
                onClick: () => window.open(`${B}/file?name=${m.image}`, '_blank'),
                style: { maxWidth: 220, maxHeight: 220, borderRadius: 10, marginBottom: 4,
                  cursor: 'zoom-in', border: `1px solid ${c.bd}` },
              })
            : null,
          m.file
            ? h('a', {
                href: `${B}/file?name=${m.file}`,
                target: '_blank',
                rel: 'noreferrer',
                style: { display: 'inline-flex', gap: 6, alignItems: 'center', marginBottom: 4,
                  padding: '5px 9px', borderRadius: 8, fontSize: 12, textDecoration: 'none',
                  color: c.name, background: c.bg, border: `1px solid ${c.bd}` },
              }, '📎 ' + (m.fileName || m.file))
            : null,
          h('div', { style: { fontSize: 11, opacity: 0.55, marginBottom: 3 } },
            `${c.tag} · ${hhmm(m.at)}`,
            m.from === ME && !m.deleted
              ? h('span', {
                  onClick: () => onDelete(m),
                  style: { marginLeft: 8, cursor: 'pointer', opacity: 0.7, textDecoration: 'underline' },
                }, '刪除')
              : null,
            !m.deleted
              ? h('span', {
                  onClick: (e) => { e.stopPropagation(); if (onFlag) onFlag(m) },
                  title: urgent ? '取消「要緊」' : '標為「要緊」—— 這樣對方不會漏掉',
                  style: { marginLeft: 8, cursor: 'pointer', opacity: urgent ? 1 : 0.55,
                    color: urgent ? '#a5311f' : 'inherit', fontWeight: urgent ? 600 : 400 },
                }, urgent ? '⚑ 要緊' : '⚐')
              : null,
            readers.length
              ? h('span', { style: { marginLeft: 8, opacity: 0.55 } }, `${readers.join('·')}已讀`)
              : null,
            canSpeak
              ? h('span', {
                  onClick: (e) => { e.stopPropagation(); onSpeak(m) },
                  title: '聽她念出来',
                  style: {
                    marginLeft: 8, cursor: 'pointer', opacity: speaking === m.seq ? 1 : 0.6,
                    fontSize: 12,
                  },
                }, speaking === m.seq ? '⏳' : '🔊')
              : null,
          ),
          h('div', {
            ref: bodyRef,
            onClick: () => { if (!m.deleted) onReply(m) },
            title: m.deleted ? '' : '点一下引用这则',
            style: {
              background: c.bg, borderRadius: 12,
              border: `1px solid ${c.bd}`,
              borderLeft: mine ? `1px solid ${c.bd}` : `3px solid ${c.solid}`,
              borderRight: mine ? `3px solid ${c.solid}` : `1px solid ${c.bd}`,
              padding: '8px 11px', fontSize: 13, lineHeight: 1.65,
              whiteSpace: 'pre-wrap', wordBreak: 'break-word',
              cursor: m.deleted ? 'default' : 'pointer',
              opacity: m.deleted ? 0.5 : 1,
              fontStyle: m.deleted || m.kind === 'note' ? 'italic' : 'normal',
              maxHeight: over && !open ? MAXH : 'none',
              overflow: over && !open ? 'hidden' : 'visible',
            },
          },
            quoted
              ? h('div', {
                  style: {
                    borderLeft: `3px solid ${(C[quoted.from] || C.an).bd}`,
                    paddingLeft: 8, marginBottom: 6, fontSize: 11, opacity: 0.72,
                  },
                }, `${(C[quoted.from] || C.an).tag}：${String(quoted.text || '').replace(/\s+/g, ' ').slice(0, 40)}`)
              : null,
            m.deleted ? '（這則已刪除）' : m.text,
          ),
          over
            ? h('div', {
                onClick: (e) => { e.stopPropagation(); setOpen(!open) },
                style: {
                  fontSize: 11, opacity: 0.6, marginTop: 4,
                  cursor: 'pointer', textDecoration: 'underline',
                },
              }, open ? '收起' : '展開全文')
            : null,
        ),
      )
    }

    function FishChat() {
      const [msgs, setMsgs] = React.useState([])
      const [draft, setDraft] = React.useState('')
      const [reply, setReply] = React.useState(null)
      const [err, setErr] = React.useState('')
      const [sending, setSending] = React.useState(false)
      const [hidden, setHidden] = React.useState(0)
      const [below, setBelow] = React.useState(false)
      const [readMarks, setReadMarks] = React.useState({})
      const [urgent, setUrgent] = React.useState([])
      const [channel, setChannel] = React.useState('main')
      const [channels, setChannels] = React.useState([])
      const [unreadMap, setUnreadMap] = React.useState({})
      const [adding, setAdding] = React.useState(false)
      const [newName, setNewName] = React.useState('')
      const [chCounts, setChCounts] = React.useState({})
      const [delCh, setDelCh] = React.useState('')
      const boxRef = React.useRef(null)
      const taRef = React.useRef(null)
      const audioRef = React.useRef(null)
      const [speaking, setSpeaking] = React.useState(0)
      const [settings, setSettings] = React.useState(false)
      const [peers, setPeers] = React.useState(null)
      const [pending, setPending] = React.useState(null)
      const [stickers, setStickers] = React.useState([])
      const [showStickers, setShowStickers] = React.useState(false)
      const [confirmDel, setConfirmDel] = React.useState('')
      const stickerRef = React.useRef(null)
      const fileRef = React.useRef(null)
      const stick = React.useRef(true)
      const lastSeq = React.useRef(0)
      const chRef = React.useRef('main')

      React.useEffect(() => {
        let alive = true
        const pull = async () => {
          const r = await api.get(`/list?after=${lastSeq.current}&limit=300&channel=${chRef.current}`)
          if (!alive || !r || !r.ok) return
          const del = new Set(r.deleted || [])

          setMsgs((prev) => {
            const map = new Map(prev.map((m) => [m.seq, { ...m }]))
            for (const m of r.messages) map.set(m.seq, { ...m })
            const out = [...map.values()].sort((a, b) => a.seq - b.seq)
            for (const m of out) m.deleted = del.has(m.seq)
            return out
          })
          applyPeople(r.people)
          setUrgent(r.urgent || [])
          if (Array.isArray(r.channels)) setChannels(r.channels)
          if (r.unread && typeof r.unread === 'object') setUnreadMap(r.unread)
          setHidden(r.hidden || 0)
          setReadMarks(r.read || {})
          if (r.messages.length && !stick.current) setBelow(true)

          if (r.messages.length) {
            const maxSeq = r.messages[r.messages.length - 1].seq
            lastSeq.current = Math.max(lastSeq.current, maxSeq)
          } else if (r.seq < lastSeq.current) {
            lastSeq.current = 0            // 檔案被改寫過 → 下一次全抓
          }

          if (document.visibilityState === 'visible' && r.seq) {
            api.post('/read', { who: ME, seq: r.seq, channel: chRef.current })
          }
        }
        pull()
        const t = setInterval(pull, 3000)
        return () => { alive = false; clearInterval(t) }
      }, [])

      React.useEffect(() => {
        const el = boxRef.current
        if (el && stick.current) el.scrollTop = el.scrollHeight
      }, [msgs])

      const bySeq = React.useMemo(() => {
        const m = {}
        for (const x of msgs) m[x.seq] = x
        return m
      }, [msgs])

      const loadStickers = async () => {
        const r = await api.get('/stickers')
        if (r && r.ok) setStickers(r.stickers || [])
      }

      const sendSticker = async (name) => {
        setErr('')
        const r = await api.post('/sticker-send', { name, from: ME, channel })
        if (!r || !r.ok) { setErr((r && r.error) || '发不出去'); return }
        setShowStickers(false)
        stick.current = true
        lastSeq.current = 0
        const fresh = await api.get(`/list?after=0&limit=300&channel=${channel}`)
        if (fresh && fresh.ok) {
          setMsgs(fresh.messages.map((m) => ({ ...m })))
          applyPeople(fresh.people)
          setUrgent(fresh.urgent || [])
          if (fresh.messages.length) lastSeq.current = fresh.messages[fresh.messages.length - 1].seq
        }
      }

      // 两步确认：第一次点 × 变成「确定？」，第二次才真删。
      // 不用 window.confirm —— 有的 webview 会把原生弹窗屏蔽掉，点了像没反应。
      const removeSticker = async (name) => {
        if (confirmDel !== name) { setConfirmDel(name); return }
        setConfirmDel('')
        const r = await api.post('/sticker-remove', { name })
        if (r && r.ok) { setErr(''); await loadStickers() }
        else setErr((r && r.error) || '删不掉')
      }

      const uploadSticker = async (file) => {
        if (!file) return
        try {
          const dataUrl = await new Promise((res, rej) => {
            const fr = new FileReader()
            fr.onload = () => res(fr.result)
            fr.onerror = rej
            fr.readAsDataURL(file)
          })
          const name = (file.name || 'sticker').replace(/\.[^.]+$/, '')
          const r = await api.post('/sticker', { data: dataUrl, name })
          if (!r || !r.ok) { setErr((r && r.error) || '传不上去'); return }
          await loadStickers()
        } catch (e) { setErr(String((e && e.message) || e)) }
      }

      const onFile = async (file) => {
        if (!file) return
        setErr('')
        try {
          const dataUrl = await new Promise((res, rej) => {
            const fr = new FileReader()
            fr.onload = () => res(fr.result)
            fr.onerror = rej
            fr.readAsDataURL(file)
          })
          const r = await api.post('/upload', { data: dataUrl })
          if (!r || !r.ok) { setErr((r && r.error) || '传不上去'); return }
          setPending({ name: r.name, kind: r.kind, mime: r.mime, size: r.size, fileName: file.name })
        } catch (e) { setErr(String((e && e.message) || e)) }
      }

      const submit = async () => {
        const text = draft.trim()
        if ((!text && !pending) || sending) return
        setSending(true)
        setErr('')
        const payload = { from: ME, text, replyTo: reply ? reply.seq : null, channel }
        if (pending) {
          if (pending.kind === 'image') payload.image = pending.name
          else { payload.attach = pending.name; payload.attachName = pending.fileName }
        }
        const r = await api.post('/send', payload)
        setSending(false)
        if (!r || !r.ok) { setErr(String((r && r.error) || '送不出去')); return }
        setDraft('')
        setReply(null)
        setPending(null)
        if (taRef.current) taRef.current.style.height = 'auto'
        stick.current = true
        lastSeq.current = 0
        const fresh = await api.get('/list?after=0&limit=300')
        if (fresh && fresh.ok) {
          setMsgs(fresh.messages.map((m) => ({ ...m })))
          if (fresh.messages.length) lastSeq.current = fresh.messages[fresh.messages.length - 1].seq
        }
      }

      const remove = async (m) => {
        const r = await api.post('/delete', { seq: m.seq, who: ME })
        if (!r || !r.ok) { setErr(String((r && r.error) || '刪不掉')); return }
        setMsgs((prev) => prev.map((x) => (x.seq === m.seq ? { ...x, deleted: true } : x)))
      }

      // 聽她念出來：第一次要合成（幾秒），之後直接播快取
      const speak = async (m) => {
        if (speaking === m.seq) return
        setSpeaking(m.seq)
        setErr('')
        const r = await api.post('/tts', { seq: m.seq })
        if (!r || !r.ok) {
          setErr(String((r && r.error) || '發不出聲音'))
          setSpeaking(0)
          return
        }
        const el = audioRef.current
        if (!el) { setSpeaking(0); return }
        el.src = r.url
        el.onended = () => setSpeaking(0)
        el.onerror = () => { setErr('播放失敗'); setSpeaking(0) }
        try { await el.play() } catch { setSpeaking(0) }
      }

      const refreshChannels = async () => {
        const r = await api.get('/channels')
        if (r && r.ok) {
          setChannels(r.channels)
          const m = {}
          for (const c of r.channels) m[c.id] = c.count || 0
          setChCounts(m)
        }
      }

      // 行内输入，不弹原生窗（webview 会屏蔽 prompt/confirm）
      const addChannel = async () => {
        const name = newName.trim()
        if (!name) { setAdding(true); return }
        const r = await api.post('/channels', { op: 'add', name })
        if (r && r.ok) {
          setNewName('')
          setAdding(false)
          await refreshChannels()
          const last = r.channels[r.channels.length - 1]
          if (last) switchChannel(last.id)
        } else setErr((r && r.error) || '建不了')
      }

      // 两步删除：第一次点进入确认，第二次才真删
      const removeChannel = async (id) => {
        if (delCh !== id) { setDelCh(id); return }
        setDelCh('')
        const r = await api.post('/channels', { op: 'remove', id })
        if (r && r.ok) {
          await refreshChannels()
          if (channel === id) switchChannel('main')
        } else setErr((r && r.error) || '删不了')
      }

      const openSettings = () => {
        refreshChannels()
        setPeers(lastPeople ? JSON.parse(JSON.stringify(lastPeople)) : {
          an: { name: '岸', color: '#2b2a4a' },
          yu: { name: '小鱼', color: '#3a5a9a' },
          gang: { name: '小纲', color: '#c0392b' },
        })
        setSettings(true)
      }

      const saveSettings = async () => {
        const r = await api.post('/people', peers || {})
        if (!r || !r.ok) { setErr((r && r.error) || '存不了'); return }
        applyPeople(r.people)
        setSettings(false)
      }

      // Esc 取消引用：掛在 window 上 —— 焦點不一定在輸入框
      React.useEffect(() => {
        if (!reply) return undefined
        const onEsc = (e) => { if (e.key === 'Escape') setReply(null) }
        window.addEventListener('keydown', onEsc)
        return () => window.removeEventListener('keydown', onEsc)
      }, [reply])

      const switchChannel = async (id) => {
        if (id === channel) return
        setChannel(id)
        chRef.current = id
        setMsgs([])
        setBelow(false)
        stick.current = true
        lastSeq.current = 0
        try {
          const r = await api.get(`/list?after=0&limit=300&channel=${id}`)
          if (r && r.ok) {
            setMsgs(r.messages.map((m) => ({ ...m })))
            applyPeople(r.people)
            setUrgent(r.urgent || [])
            if (Array.isArray(r.channels)) setChannels(r.channels)
            if (r.unread) setUnreadMap(r.unread)
            if (r.messages.length) lastSeq.current = r.messages[r.messages.length - 1].seq
          }
        } catch (e) { setErr(String((e && e.message) || e)) }
      }

      const toggleFlag = async (m) => {
        const on = !urgent.includes(m.seq)
        const r = await api.post('/flag', { seq: m.seq, urgent: on })
        if (r && r.ok) setUrgent(r.urgent || [])
        else setErr((r && r.error) || '标不上')
      }

      const startReply = (m) => {
        setReply(m)
        if (taRef.current) taRef.current.focus()
      }

      const onKey = (e) => {
        if (e.key === 'Escape') { setReply(null); return }
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submit(); return }
        if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit() }
      }

      // 日期分隔
      const rows = []
      let lastDay = ''
      for (const m of msgs) {
        const dk = dayKey(m.at)
        if (dk !== lastDay) {
          lastDay = dk
          rows.push(h('div', {
            key: `d-${dk}`,
            style: { textAlign: 'center', fontSize: 11, opacity: 0.4, margin: '14px 0 10px' },
          }, dayLabel(m.at)))
        }
        rows.push(h(Bubble, { key: m.id || m.seq, m, bySeq, readMarks, onReply: startReply, onDelete: remove, onSpeak: speak, speaking, urgent: urgent.includes(m.seq), onFlag: toggleFlag }))
      }

      return h('div', { style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, fontSize: 13 } },
        h('audio', { ref: audioRef, preload: 'none', style: { display: 'none' } }),
        h('div', {
          style: {
            padding: '8px 4px 10px', fontSize: 12, opacity: 0.55,
            borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(0,0,0,.08))',
            display: 'flex', gap: 8, alignItems: 'baseline',
          },
        },
          h('span', { style: { flex: 1 } },
            `留言板 · 谁看到谁回，不回也可以${hidden ? ` · 更早的 ${hidden} 則沒顯示` : ''}`),
          h('span', {
            style: { cursor: 'pointer', opacity: 0.8, fontSize: 13 },
            title: '参与者与颜色',
            onClick: () => (settings ? setSettings(false) : openSettings()),
          }, settings ? '×' : '⚙'),
        ),

        (!settings && channels.length > 1)
          ? h('div', {
              style: { display: 'flex', gap: 6, padding: '6px 4px 2px', overflowX: 'auto',
                borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(0,0,0,.06))', flex: '0 0 auto' },
            },
              ...channels.map((c) => {
                const on = c.id === channel
                const n = ((unreadMap[c.id] || {}).gang) || 0
                return h('span', {
                  key: c.id,
                  onClick: () => switchChannel(c.id),
                  style: { position: 'relative', cursor: 'pointer', whiteSpace: 'nowrap',
                    padding: '3px 9px', borderRadius: 8, fontSize: 11.5,
                    color: on ? '#a5311f' : '#1e1e2a',
                    background: on ? 'rgba(192,57,43,.10)' : 'rgba(0,0,0,.04)',
                    border: on ? '1px solid rgba(192,57,43,.35)' : '1px solid transparent',
                    fontWeight: on ? 600 : 400 },
                },
                  c.name,
                  n > 0 && !on
                    ? h('span', {
                        style: { marginLeft: 4, fontSize: 9.5, color: '#a5311f', fontWeight: 700 },
                      }, String(n))
                    : null,
                )
              }),
              adding
                ? h('span', { style: { display: 'flex', gap: 4, marginLeft: 'auto', alignItems: 'center' } },
                    h('input', {
                      value: newName,
                      autoFocus: true,
                      placeholder: '新频道名字',
                      onChange: (e) => setNewName(e.target.value),
                      onKeyDown: (e) => {
                        if (e.key === 'Enter') addChannel()
                        if (e.key === 'Escape') { setAdding(false); setNewName('') }
                      },
                      style: { width: 86, padding: '2px 6px', borderRadius: 6, fontSize: 11,
                        border: '1px solid rgba(0,0,0,.16)', background: 'rgba(255,255,255,.9)',
                        color: '#1e1e2a', font: 'inherit', outline: 'none' },
                    }),
                    h('span', { onClick: addChannel, style: { cursor: 'pointer', fontSize: 11, color: '#a5311f', fontWeight: 600 } }, '建'),
                    h('span', {
                      onClick: () => { setAdding(false); setNewName('') },
                      style: { cursor: 'pointer', fontSize: 11, opacity: 0.55 },
                    }, '×'),
                  )
                : h('span', {
                    title: '新建频道',
                    onClick: () => setAdding(true),
                    style: { cursor: 'pointer', opacity: 0.55, padding: '3px 7px', fontSize: 12,
                      whiteSpace: 'nowrap', marginLeft: 'auto' },
                  }, '+'),
            )
          : null,

        settings && peers
          ? h('div', { style: { flex: 1, overflowY: 'auto', padding: '12px 4px' } },
              h('div', { style: { fontSize: 11, opacity: 0.55, marginBottom: 8 } }, '频道'),
              ...channels.map((c) => h('div', {
                key: c.id,
                style: { display: 'flex', gap: 8, alignItems: 'center', marginBottom: 6, fontSize: 12 },
              },
                h('span', { style: { flex: 1 } }, c.name),
                h('span', { style: { fontSize: 10.5, opacity: 0.5 } }, `${chCounts[c.id] || 0} 则`),
                c.id === 'main'
                  ? h('span', { style: { fontSize: 10, opacity: 0.35, width: 46, textAlign: 'right' } }, '不可删')
                  : delCh === c.id
                    ? h('span', {
                        style: { cursor: 'pointer', fontSize: 10.5, color: '#a5311f', fontWeight: 700, width: 46, textAlign: 'right' },
                        onClick: () => removeChannel(c.id),
                        title: '再点一次就删掉',
                      }, '确定?')
                    : h('span', {
                        style: { cursor: 'pointer', fontSize: 11, color: '#a5311f', opacity: 0.8, width: 46, textAlign: 'right' },
                        onClick: () => removeChannel(c.id),
                        title: '删掉这个频道',
                      }, '删除'),
              )),
              h('div', { style: { fontSize: 10, opacity: 0.4, margin: '2px 0 12px', lineHeight: 1.6 } },
                '删掉频道不会删讯息，但那间的讯息就再也看不到了。'),
              h('div', { style: { fontSize: 11, opacity: 0.55, marginBottom: 10 } }, '参与者'),
              ...['an', 'yu', 'gang'].map((id) => h('div', {
                key: id,
                style: { display: 'flex', gap: 8, alignItems: 'center', marginBottom: 10 },
              },
                h('input', {
                  value: (peers[id] && peers[id].name) || '',
                  style: { flex: 1, minWidth: 0, padding: '5px 8px', borderRadius: 7,
                    border: '1px solid rgba(0,0,0,.14)', background: 'rgba(255,255,255,.72)',
                    font: 'inherit', fontSize: 12, color: '#1e1e2a', outline: 'none' },
                  onChange: (e) => setPeers({ ...peers, [id]: { ...peers[id], name: e.target.value } }),
                }),
                h('input', {
                  type: 'color',
                  value: (peers[id] && peers[id].color) || '#888888',
                  style: { width: 34, height: 26, padding: 0, borderRadius: 6,
                    border: '1px solid rgba(0,0,0,.18)', background: 'none', cursor: 'pointer' },
                  onChange: (e) => setPeers({ ...peers, [id]: { ...peers[id], color: e.target.value } }),
                }),
              )),
              h('div', { style: { display: 'flex', gap: 8, marginTop: 4 } },
                h('button', {
                  style: { flex: 1, padding: '7px 9px', borderRadius: 8, cursor: 'pointer',
                    border: '1px solid rgba(192,57,43,.4)', background: 'rgba(192,57,43,.1)',
                    color: '#a5311f', fontWeight: 600, font: 'inherit', fontSize: 12 },
                  onClick: saveSettings,
                }, '保存'),
                h('button', {
                  style: { flex: 1, padding: '7px 9px', borderRadius: 8, cursor: 'pointer',
                    border: '1px solid rgba(0,0,0,.16)', background: 'rgba(255,255,255,.8)',
                    color: '#1e1e2a', font: 'inherit', fontSize: 12 },
                  onClick: () => setSettings(false),
                }, '取消'),
              ),
              h('div', { style: { fontSize: 10, opacity: 0.4, marginTop: 12, lineHeight: 1.7 } },
                '名字会出现在留言板摘要里（岸和小鱼都能看到）。',
                h('br'), '颜色只影响你这边气泡的样子。'),
            )
          : null,

        h('div', {
          ref: boxRef,
          onScroll: (e) => {
            const el = e.currentTarget
            const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 60
            stick.current = nearBottom
            if (nearBottom && below) setBelow(false)
          },
          style: { flex: 1, minHeight: 0, overflowY: 'auto', padding: '8px 4px',
            display: settings ? 'none' : 'block' },
        },
          msgs.length === 0
            ? h('div', { style: { opacity: 0.45, padding: '18px 4px', lineHeight: 1.8 } },
                '还没有人说话。', h('br'), '打一句试试 —— 岸也会看到。')
            : rows,
        ),

        below
          ? h('div', {
              onClick: () => {
                stick.current = true
                setBelow(false)
                const el = boxRef.current
                if (el) el.scrollTop = el.scrollHeight
              },
              style: {
                margin: '0 4px 6px', padding: '6px 0', textAlign: 'center',
                fontSize: 11, cursor: 'pointer', borderRadius: 8,
                background: 'rgba(192,57,43,.10)', color: '#a5311f',
                border: '1px solid rgba(192,57,43,.3)',
              },
            }, '↓ 有新訊息')
          : null,

        err ? h('div', { style: { color: '#c0392b', fontSize: 12, padding: '0 4px 4px' } }, err) : null,

        reply
          ? h('div', {
              style: {
                display: 'flex', alignItems: 'center', gap: 8, margin: '0 4px 4px',
                padding: '6px 10px', borderRadius: 8, fontSize: 12,
                background: 'var(--dsw-alias-bg-layer-2, rgba(0,0,0,.04))',
                borderLeft: `3px solid ${(C[reply.from] || C.an).bd}`,
              },
            },
              h('span', { style: { flex: 1, opacity: 0.7 } },
                `回覆 ${(C[reply.from] || C.an).tag}：${String(reply.text).replace(/\s+/g, ' ').slice(0, 36)}`),
              h('span', { onClick: () => setReply(null), style: { cursor: 'pointer', opacity: 0.6 } }, '×'),
            )
          : null,

        showStickers
          ? h('div', {
              style: { padding: '8px 4px', borderTop: '1px solid var(--dsw-alias-border-l1, rgba(0,0,0,.08))',
                maxHeight: 190, overflowY: 'auto' },
            },
              h('div', { style: { display: 'flex', alignItems: 'center', marginBottom: 6, fontSize: 11, opacity: 0.55 } },
                h('span', { style: { flex: 1 } }, `贴图 · ${stickers.length} 张`),
                h('label', {
                  title: '加一张自己的贴图',
                  style: { cursor: 'pointer', opacity: 0.8 },
                }, '+ 加',
                  h('input', {
                    ref: stickerRef, type: 'file', accept: 'image/*', style: { display: 'none' },
                    onChange: (e) => { uploadSticker(e.target.files && e.target.files[0]); e.target.value = '' },
                  }),
                ),
                h('span', {
                  style: { cursor: 'pointer', opacity: 0.6, marginLeft: 10 },
                  onClick: () => setShowStickers(false),
                }, '×'),
              ),
              stickers.length === 0
                ? h('div', { style: { fontSize: 11, opacity: 0.45 } }, '还没有贴图 —— 点「+ 加」传一张。')
                : h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 6 } },
                    ...stickers.map((st) => h('div', {
                      key: st.name,
                      style: { position: 'relative' },
                    },
                      h('img', {
                        src: st.url,
                        alt: st.name,
                        title: st.name,
                        onClick: () => sendSticker(st.name),
                        style: { width: '100%', height: 52, objectFit: 'contain', cursor: 'pointer',
                          borderRadius: 8, background: 'rgba(0,0,0,.04)', padding: 2, display: 'block' },
                      }),
                      confirmDel === st.name
                        ? h('span', {
                            title: '再点一次就删掉',
                            onClick: (e) => { e.stopPropagation(); removeSticker(st.name) },
                            style: { position: 'absolute', top: -6, right: -6, padding: '0 4px', height: 16,
                              lineHeight: '15px', borderRadius: 8, whiteSpace: 'nowrap',
                              background: 'rgba(192,57,43,.95)', color: '#fff', fontSize: 10,
                              cursor: 'pointer', fontWeight: 700 },
                          }, '确定?')
                        : h('span', {
                            title: '删掉这张',
                            onClick: (e) => { e.stopPropagation(); removeSticker(st.name) },
                            style: { position: 'absolute', top: -4, right: -4, width: 16, height: 16,
                              lineHeight: '15px', textAlign: 'center', borderRadius: '50%',
                              background: 'rgba(192,57,43,.9)', color: '#fff', fontSize: 11,
                              cursor: 'pointer', fontWeight: 700 },
                          }, '×'),
                    ))),
            )
          : null,

        h('div', { style: { padding: '8px 4px 10px', borderTop: '1px solid var(--dsw-alias-border-l1, rgba(0,0,0,.08))' } },
          pending
            ? h('div', {
                style: { display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6,
                  padding: '4px 8px', borderRadius: 8, fontSize: 11,
                  background: 'rgba(0,0,0,.05)', border: '1px solid rgba(0,0,0,.08)' },
              },
                h('span', { style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                  (pending.kind === 'image' ? '🖼 ' : '📎 ') + (pending.fileName || pending.name)
                    + ' · ' + Math.round(pending.size / 1024) + 'KB'),
                h('span', {
                  style: { cursor: 'pointer', opacity: 0.6 },
                  onClick: () => setPending(null),
                }, '×'),
              )
            : null,
          h('div', { style: { display: 'flex', gap: 8, alignItems: 'flex-end' } },
            h('span', {
              title: '贴图',
              onClick: () => { if (!showStickers) loadStickers(); setShowStickers(!showStickers) },
              style: { cursor: 'pointer', fontSize: 17, opacity: showStickers ? 1 : 0.65, padding: '0 4px 6px', flex: '0 0 auto' },
            }, '😀'),
            h('label', {
              title: '添加图片或文件',
              style: { cursor: 'pointer', fontSize: 17, opacity: 0.65, padding: '0 4px 6px', flex: '0 0 auto' },
            }, '📎',
              h('input', {
                ref: fileRef, type: 'file', accept: 'image/*,application/pdf,.zip,.txt,.md,.json',
                style: { display: 'none' },
                onChange: (e) => { onFile(e.target.files && e.target.files[0]); e.target.value = '' },
              }),
            ),
            h('textarea', {
              ref: taRef,
              value: draft,
              onChange: (e) => {
                setDraft(e.target.value.slice(0, 300))
                if (err) setErr('')
                const el = taRef.current
                if (el) {
                  el.style.height = 'auto'
                  el.style.height = `${Math.min(el.scrollHeight, 138)}px`
                }
              },
              onKeyDown: onKey,
              rows: 2,
              placeholder: '说点什么…（Enter 送出，Shift+Enter 换行）',
              style: {
                flex: 1, resize: 'none', borderRadius: 10, padding: '8px 10px',
                fontSize: 13, lineHeight: 1.6, fontFamily: 'inherit', color: 'inherit',
                maxHeight: 138, overflowY: 'auto',
                background: 'var(--dsw-alias-bg-layer-1, rgba(255,255,255,.9))',
                border: '1px solid var(--dsw-alias-border-l1, rgba(0,0,0,.12))',
                outline: 'none',
              },
            }),
            h('button', {
              onClick: submit,
              disabled: sending || (!draft.trim() && !pending),
              style: {
                padding: '9px 14px', borderRadius: 10, border: 'none', fontSize: 13, color: '#fff',
                cursor: (draft.trim() || pending) && !sending ? 'pointer' : 'default',
                background: (draft.trim() || pending) && !sending ? '#c0392b' : 'rgba(120,120,130,.45)',
              },
            }, sending ? '…' : '送出'),
          ),
          h('div', { style: { fontSize: 11, opacity: 0.4, marginTop: 6 } }, `${draft.length} / 300`),
        ),
      )
    }

    function FishTitle() {
      const [n, setN] = React.useState(0)
      React.useEffect(() => {
        let alive = true
        const tick = async () => {
          const s = await api.get('/state')
          if (!alive || !s || !s.ok) return
          // unread 现在是 { 频道: { who: n } } —— 加总给分页徽标
          const u = s.unread || {}
          let total = 0
          for (const k of Object.keys(u)) total += Number((u[k] || {})[ME]) || 0
          setN(total)
        }
        tick()
        const t = setInterval(tick, 5000)
        return () => { alive = false; clearInterval(t) }
      }, [])
      return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 5, position: 'relative' } },
        h('span', { style: { fontSize: 12 } }, '鱼'),
        n > 0
          ? h('span', {
              style: {
                minWidth: 14, height: 14, lineHeight: '14px', borderRadius: 7,
                background: '#c0392b', color: '#fff', fontSize: 9,
                textAlign: 'center', padding: '0 4px', fontWeight: 600,
              },
            }, n > 9 ? '9+' : String(n))
          : null,
      )
    }

    function apply(ctx) {
      ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => {
        let disposed = false
        let poll = 0
        let offTab = null
        let offBody = null
        let offTitle = null

        const cleanup = () => {
          disposed = true
          if (poll) { try { clearTimeout(poll) } catch { /* ignore */ } poll = 0 }
          for (const fn of [offBody, offTitle, offTab]) {
            if (typeof fn === 'function') { try { fn() } catch { /* ignore */ } }
          }
          offTab = offBody = offTitle = null
        }

        const attempt = () => {
          if (disposed) return
          const tabs = typeof ctx.get === 'function' ? ctx.get('sidebarRightTabs') : null
          if (!tabs || typeof tabs.register !== 'function') {
            poll = setTimeout(attempt, 250)
            return
          }
          try {
            offTab = tabs.register({
              id: KEY,
              kind: KEY,
              keepMounted: true,
              title: () => '鱼',
              guide: [{
                id: 'chat',
                order: 100,
                title: () => '鱼 · 聊天',
                description: () => '岸 / 小鱼 / 小纲 的留言板',
              }],
            })
            offBody = ctx.slots.register({ name: 'sidebar.right.pane.tab', key: KEY }, FishChat)
            offTitle = ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: KEY }, FishTitle)
          } catch {
            // 注册被拒就安静放弃，别让整个插件失效
          }
        }

        attempt()
        return cleanup
      }), 'fish-chat: sidebar tab')
    }

    exports.apply = apply
    exports.inject = inject
    return module.exports
  },
})
