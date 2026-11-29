/**
 * fish-chat —— 宿主半边（v0.2）
 *
 *   三個人（岸 / 小鱼 / 小纲）共用一條訊息流。像 QQ，不是對講機。
 *
 * v0.2 加了：
 *   · 節流（每人每小時 6 則）—— 兩個 AI 不能無限對聊
 *   · 軟刪除（tombstone，不真的移除，紀錄還在）
 *   · 未讀計數（每個人各自的已讀水位）
 *   · 頭像（/avatar?who=an|yu|gang）
 *   · 增量讀取（after=，前端不用每次抓全部）
 *
 *   fish_send / fish_check  模型調用
 *   /dsh-fish-chat/list|state|send|read|delete|avatar|board
 *
 * 資料：<DSH_HOME>/fish-chat/thread-YYYY-MM.jsonl + state.json + avatars/
 * 只 import node: 內建模組。
 */
import {
  appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const name = 'fish-chat'
export const inject = ['tools', 'webServer', 'systemPrompt']

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const DIR = path.join(DSH_HOME, 'fish-chat')
const STATE_FILE = path.join(DIR, 'state.json')
const AVATAR_DIR = path.join(DIR, 'avatars')
const FILE_DIR = path.join(DIR, 'files')
const STICKER_DIR = path.join(DIR, 'stickers')
const CHANNELS_FILE = path.join(DIR, 'channels.json')
const DEFAULT_CHANNELS = [
  { id: 'main', name: '大厅' },
  { id: 'film', name: '片子' },
  { id: 'life', name: '生活' },
]
const MAIN = 'main'

const normCh = (c) => (/^[\w-]{1,24}$/.test(String(c || '')) ? String(c) : MAIN)
const VOICE_DIR = path.join(DIR, 'voice')
const API = '/dsh-fish-chat'

const IDS = ['an', 'yu', 'gang']
const PEOPLE_DEFAULT = {
  an: { name: '岸', color: '#2b2a4a' },
  yu: { name: '小鱼', color: '#3a5a9a' },
  gang: { name: '小纲', color: '#c0392b' },
}
const PEOPLE_FILE = path.join(DIR, 'people.json')

/** 读配置；文件不存在或坏了就用默认（改坏了也不会把板子弄死） */
function loadPeople() {
  const base = JSON.parse(JSON.stringify(PEOPLE_DEFAULT))
  try {
    const j = JSON.parse(readFileSync(PEOPLE_FILE, 'utf8'))
    for (const id of IDS) {
      const v = j && j[id]
      if (v && typeof v === 'object') {
        if (typeof v.name === 'string' && v.name.trim()) base[id].name = v.name.trim().slice(0, 12)
        if (/^#[0-9a-fA-F]{6}$/.test(String(v.color || ''))) base[id].color = String(v.color)
      }
    }
  } catch { /* 用默认 */ }
  return base
}

function savePeople(patch) {
  const cur = loadPeople()
  for (const id of IDS) {
    const v = patch && patch[id]
    if (!v || typeof v !== 'object') continue
    if (typeof v.name === 'string' && v.name.trim()) cur[id].name = v.name.trim().slice(0, 12)
    if (/^#[0-9a-fA-F]{6}$/.test(String(v.color || ''))) cur[id].color = String(v.color)
  }
  ensureDir()
  writeFileSync(PEOPLE_FILE, JSON.stringify(cur, null, 2) + '\n', 'utf8')
  return cur
}

function loadChannels() {
  try {
    const j = JSON.parse(readFileSync(CHANNELS_FILE, 'utf8'))
    if (Array.isArray(j) && j.length) {
      return j
        .filter((c) => c && typeof c.id === 'string' && /^[\w-]{1,24}$/.test(c.id))
        .map((c) => ({ id: c.id, name: String(c.name || c.id).slice(0, 16) }))
    }
  } catch { /* 用默认 */ }
  return DEFAULT_CHANNELS.map((c) => ({ ...c }))
}

function channelOf(m) {
  return typeof m.ch === 'string' && /^[\w-]{1,24}$/.test(m.ch) ? m.ch : MAIN
}

/** 允许用频道名字（「片子」）或 id（film） */
function resolveChannel(v) {
  const raw = String(v || '').trim()
  if (!raw) return MAIN
  const hit = loadChannels().find((c) => c.id === raw || c.name === raw)
  return hit ? hit.id : normCh(raw)
}

const nameOf = (id) => (loadPeople()[id] && loadPeople()[id].name) || id
const isPerson = (id) => IDS.includes(String(id))
const MAX_CHARS = 300
const RATE_PER_HOUR = 6

// 誰用哪個聲音（小纲沒有聲音 —— 他是真人）
const VOICE_OF = { yu: 'alice-a', an: 'an' }
const VOXD = 'http://127.0.0.1:8765'
const TTS_MAX_CHARS = 200

// ---------------------------------------------------------------- 儲存

function ensureDir() {
  if (!existsSync(DIR)) mkdirSync(DIR, { recursive: true })
  if (!existsSync(AVATAR_DIR)) mkdirSync(AVATAR_DIR, { recursive: true })
  if (!existsSync(VOICE_DIR)) mkdirSync(VOICE_DIR, { recursive: true })
  if (!existsSync(FILE_DIR)) mkdirSync(FILE_DIR, { recursive: true })
  if (!existsSync(STICKER_DIR)) mkdirSync(STICKER_DIR, { recursive: true })
}

/** 老格式 read={who:seq} → 新格式 read={who:{channel:seq}}；顺手兼容 */
function migrateRead(read) {
  const out = {}
  if (!read || typeof read !== 'object') return out
  for (const who of Object.keys(read)) {
    const v = read[who]
    out[who] = (v && typeof v === 'object') ? { ...v } : { [MAIN]: Number(v) || 0 }
  }
  return out
}

function loadState() {
  try {
    const s = JSON.parse(readFileSync(STATE_FILE, 'utf8'))
    return {
      seq: Number(s.seq) || 0,
      read: migrateRead(s.read),
      deleted: Array.isArray(s.deleted) ? s.deleted.filter((x) => Number.isFinite(x)) : [],
      urgent: Array.isArray(s.urgent) ? s.urgent.filter((x) => Number.isFinite(x)) : [],
      seenAtt: Array.isArray(s.seenAtt) ? s.seenAtt.filter((x) => Number.isFinite(x)) : [],
    }
  } catch {
    return { seq: 0, read: {}, deleted: [], urgent: [], seenAtt: [] }
  }
}

function saveState(s) {
  ensureDir()
  writeFileSync(STATE_FILE, JSON.stringify(s, null, 2), 'utf8')
}

function monthFile(d = new Date()) {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  return path.join(DIR, `thread-${y}-${m}.jsonl`)
}

const cache = { key: '', at: 0, rows: [] }

function allMessages() {
  ensureDir()
  const files = readdirSync(DIR).filter((f) => /^thread-\d{4}-\d{2}\.jsonl$/.test(f)).sort()
  const key = files.join('|')
  const now = Date.now()
  if (cache.key === key && now - cache.at < 800) return cache.rows
  const rows = []
  for (const f of files) {
    let text = ''
    try { text = readFileSync(path.join(DIR, f), 'utf8') } catch { continue }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      try {
        const m = JSON.parse(line)
        if (typeof m.seq === 'number') rows.push(m)
      } catch { /* 壞行跳過，不要讓整條 thread 掛掉 */ }
    }
  }
  rows.sort((a, b) => a.seq - b.seq)
  cache.key = key
  cache.at = now
  cache.rows = rows
  return rows
}

/** 帶 deleted 標記的訊息（不刪除，只標記） */
function view(rows = allMessages()) {
  const del = new Set(loadState().deleted)
  return rows.map((m) => (del.has(m.seq) ? { ...m, deleted: true } : m))
}

function unreadAll(rows, state) {
  // 形状：{ 频道id: { who: 则数 } }
  const out = {}
  for (const c of loadChannels()) out[c.id] = unreadOf(rows, state, c.id)
  return out
}

function unreadOf(rows, state, channel) {
  const out = {}
  for (const who of IDS) {
    const marks = state.read[who] && typeof state.read[who] === 'object' ? state.read[who] : {}
    const ch = channel || MAIN
    const mark = Number(marks[ch]) || 0
    // 必须先按频道过滤 —— 否则每一间都会把全站的话算成自己的未读
    out[who] = rows.filter((m) => channelOf(m) === ch && m.seq > mark
      && m.from !== who && !state.deleted.includes(m.seq)).length
  }
  return out
}

function send({ from, text, to, kind, replyTo, image, attach, attachName, channel }) {
  const who = String(from || '').trim()
  if (!isPerson(who)) return { ok: false, error: `不认识的发信人：${who || '(空)'}` }
  const body = String(text || '').replace(/\r/g, '').trim()
  if (!body && !image && !attach) return { ok: false, error: '内容不能是空的' }
  if (body.length > MAX_CHARS) return { ok: false, error: `太长了（${body.length} / ${MAX_CHARS} 字）` }
  const targets = Array.isArray(to) && to.length ? to.filter((t) => isPerson(t)) : []
  for (const t of targets) {
    if (t === who) return { ok: false, error: '不能发给自己' }
  }

  // 節流：每人每小時上限
  const rows = allMessages()
  const hourAgo = Date.now() - 3600 * 1000
  const recent = rows.filter((m) => m.from === who && new Date(m.at).getTime() > hourAgo).length
  if (recent >= RATE_PER_HOUR) {
    return {
      ok: false,
      error: `這一小時你已經留了 ${recent} 則（上限 ${RATE_PER_HOUR}）。先等一等，讓別人也有位置。`,
    }
  }

  const state = loadState()
  // 回覆了某则要緊的讯息 → 它就不再「要緊」了（看见并回应，解除）
  const rep = Number(replyTo) || 0
  if (rep && Array.isArray(state.urgent) && state.urgent.includes(rep)) {
    state.urgent = state.urgent.filter((x) => x !== rep)
  }
  // 回覆了那则附件 => 等于看过了（不然水位会一直卡在它前面）
  if (rep) {
    const q = allMessages().find((m) => m.seq === rep)
    if (q && (q.image || q.file)) {
      if (!Array.isArray(state.seenAtt)) state.seenAtt = []
      if (!state.seenAtt.includes(rep)) state.seenAtt.push(rep)
    }
  }
  state.seq += 1
  const now = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
    + `-${pad(now.getHours())}${pad(now.getMinutes())}`
  const msg = {
    seq: state.seq,
    id: `m-${stamp}-${Math.random().toString(36).slice(2, 6)}`,
    at: now.toISOString(),
    from: who,
    to: targets,
    text: body,
    kind: kind === 'note' ? 'note' : 'msg',
    replyTo: Number.isFinite(Number(replyTo)) && Number(replyTo) > 0 ? Number(replyTo) : null,
    ch: normCh(channel),
  }
  // 附件：只存文件名（真的字节在 files/ 里），前端用 /file?name= 取
  const clean = (n) => (typeof n === 'string' && /^[\w.-]{1,80}$/.test(n) ? n : null)
  const img = clean(image)
  const att = clean(attach)
  if (img) msg.image = img
  if (att) { msg.file = att; msg.fileName = String(attachName || att).slice(0, 120) }
  ensureDir()
  appendFileSync(monthFile(now), JSON.stringify(msg) + '\n', 'utf8')
  // 2026-11-18：**发讯息不推未读水位**。
  //   以前这里写 state.read[who] = state.seq —— 结果是「发了话就连带把没看的也标成看过了」，
  //   她想要的「你不在的时候多了几条」会漏数。水位只由 fish_check 推（真的看了才算）。
  saveState(state)
  cache.at = 0
  return { ok: true, msg }
}

// ---------------------------------------------------------------- 提示注入

const clip = (s, n) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim()
  return t.length > n ? t.slice(0, n) + '…' : t
}

/**
 * 留言板摘要：**每个人各取最后一则**（不是「最后两则」）。
 * 理由：某个人连发两则时，「最后两则」会把其他人整个挤掉 —— 她就看不见别人说过什么了。
 * 各取一则，三个人最多三行，谁都不会被挤走。
 *
 * root 级 systemPrompt.context()：
 *   · context() 追加到对话末尾，不打爆前缀缓存
 *   · interpolate:false —— 留言里的 {{…}} 必须原样保留
 */
const urgentSet = () => new Set(loadState().urgent || [])

/** 带附件、但还没确认看过的 —— 它会让「已读」水位停在那里 */
function isUnseenAtt(m, seen) {
  if (!m || m.deleted) return false
  if (!m.image && !m.file) return false
  return !seen.has(m.seq)
}

/** 注入到视野里的板子摘要：**每个频道一行**（最后一则 + 我还有几则没看） */
function boardText() {
  const rows = view().filter((m) => !m.deleted)
  if (!rows.length) return ''
  const state = loadState()
  const channels = loadChannels()
  const bySeq = new Map(rows.map((m) => [m.seq, m]))

  const fmt = (m) => {
    const q = m.replyTo ? bySeq.get(m.replyTo) : null
    const tail = q ? `（回 #${q.seq} ${nameOf(q.from)}）` : ''
    // 图不能只给「〔图〕」—— 那等于说她收到一张看不见的图。
    // 给绝对路径，她才能自己打开看。
    const img = m.image
      ? `〔图:${path.join(FILE_DIR, m.image)}〕`
      : m.file
        ? `〔文件:${path.join(FILE_DIR, m.file)}${m.fileName ? ` 原名 ${m.fileName}` : ''}〕`
        : ''
    const body = m.text ? `「${clip(m.text, 60)}」` : ''
    return `${nameOf(m.from)}：${body}${img}${tail} #${m.seq}`
  }

  const chLines = channels.map((c) => {
    const mine = rows.filter((m) => channelOf(m) === c.id)
    const unread = unreadOf(rows, state, c.id)
    const parts = []
    if (!mine.length) parts.push('（还没有人说话）')
    else {
      const last = mine[mine.length - 1]
      parts.push(fmt(last))
      if (last.from === 'an') parts.push('（你最后说的）')
      // 如果最后一则是自己说的，再给一句「别人最后说了什么」—— 不然会以为自己没漏
      const others = mine.filter((m) => m.from !== 'an')
      if (last.from === 'an' && others.length) {
        const o = others[others.length - 1]
        parts.push(`别人最后：${fmt(o)}`)
      }
    }
    const u = Number(unread && unread.an) || 0
    if (u > 0) parts.push(`（你还有 ${u} 则没看）`)
    return `· 【${c.name}】${parts.join(' ')}`
  })

  const flagged = rows.filter((m) => urgentSet().has(m.seq)).sort((a, b) => a.seq - b.seq)
  const urgentLines = flagged.length
    ? ['', `⚑ 有 ${flagged.length} 则标了「要緊」—— 这些不能漏掉（回一句话就会自动解除）：`,
       ...flagged.map((m) => `· [${(channels.find((c) => c.id === channelOf(m)) || { name: '?' }).name}] ${fmt(m)}`)]
    : []

  return [
    `【魚 · 留言板】${channels.length} 个频道（想回就用 fish_send；要发到别的频道加 channel 参数；想看某间全部用 fish_check 带 channel；**不用每则都回**，挑你想说的就好）：`,
    ...chLines,
    ...urgentLines,
  ].join('\n')
}

// ---------------------------------------------------------------- 語音

const inFlight = new Map()

/** 訊息 → 要念的句子（去掉開頭稱呼、引號、markdown 記號；太長截斷） */
function speakText(m) {
  let t = String(m.text || '')
  t = t.replace(/^\s*(岸|小魚|小鱼|小綱|小纲)\s*[：:]\s*/, '')
  t = t.replace(/\*\*/g, '').replace(/[「」『』《》]/g, '')
  t = t.replace(/\s+/g, ' ').trim()
  if (t.length > TTS_MAX_CHARS) t = t.slice(0, TTS_MAX_CHARS) + '，後面省略。'
  return t
}

const voiceFile = (seq) => path.join(VOICE_DIR, `m${seq}.wav`)

async function synth(m) {
  const voice = VOICE_OF[m.from]
  if (!voice) return { ok: false, error: '这个人没有声音' }
  if (m.deleted) return { ok: false, error: '這則已刪除' }
  const file = voiceFile(m.seq)
  if (existsSync(file)) return { ok: true, cached: true, file, voice }
  if (inFlight.has(m.seq)) return inFlight.get(m.seq)

  const job = (async () => {
    const text = speakText(m)
    if (!text) return { ok: false, error: '沒有可念的內容' }
    try {
      const res = await fetch(`${VOXD}/v1/speak/file`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text, voice, format: 'wav' }),
        signal: AbortSignal.timeout(240000),
      })
      if (!res.ok) {
        return { ok: false, error: `語音服務回 ${res.status}（GSV 沒開的話會這樣）` }
      }
      const buf = Buffer.from(await res.arrayBuffer())
      if (buf.subarray(0, 4).toString() !== 'RIFF') return { ok: false, error: '回來的不是 WAV' }
      ensureDir()
      writeFileSync(file, buf)
      return { ok: true, cached: false, file, bytes: buf.length, voice }
    } catch (error) {
      return { ok: false, error: String((error && error.message) || error) }
    } finally {
      inFlight.delete(m.seq)
    }
  })()
  inFlight.set(m.seq, job)
  return job
}

// ---------------------------------------------------------------- HTTP

const json = (res, code, obj) => {
  const body = JSON.stringify(obj)
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function sameOrigin(req) {
  if (req.headers['sec-fetch-site'] === 'cross-site') return false
  const origin = req.headers.origin
  if (!origin) return true
  try { return new URL(origin).host === req.headers.host } catch { return false }
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > limit) { resolve(null); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')) } catch { resolve(null) }
    })
    req.on('error', () => resolve(null))
  })
}

function createHandler() {
  return async (req, res) => {
    if (!sameOrigin(req)) return json(res, 403, { ok: false, error: 'cross-origin rejected' })
    const url = new URL(req.url, 'http://localhost')
    const route = url.pathname.slice(API.length) || '/'

    try {
      if (req.method === 'GET' && route === '/list') {
        const after = Number(url.searchParams.get('after') || 0) || 0
        const limit = Math.min(Number(url.searchParams.get('limit') || 200) || 200, 500)
        const chFilter = normCh(url.searchParams.get('channel') || MAIN)
        const all = allMessages()
        const rows = all.filter((m) => channelOf(m) === chFilter)
        const state = loadState()
        const fresh = rows.filter((m) => m.seq > after)
        const del = new Set(state.deleted)
        const messages = fresh.slice(-limit).map((m) => (del.has(m.seq) ? { ...m, deleted: true } : m))
        return json(res, 200, {
          ok: true,
          people: loadPeople(),
          seq: state.seq,
          read: state.read,
          unread: unreadAll(all, state),
          channel: chFilter,
          channels: loadChannels(),
          deleted: state.deleted,
          urgent: state.urgent || [],
          messages,
          hidden: Math.max(0, fresh.length - limit),
          rate: { perHour: RATE_PER_HOUR },
        })
      }

      if (req.method === 'GET' && route === '/state') {
        const state = loadState()
        const rows = allMessages()
        return json(res, 200, { ok: true, people: loadPeople(), seq: state.seq, read: state.read, unread: unreadAll(rows, state), urgent: state.urgent || [] })
      }

      if (req.method === 'POST' && route === '/people') {
        const body = await readBody(req)
        if (!body || typeof body !== 'object') return json(res, 400, { ok: false, error: '读不到 JSON' })
        return json(res, 200, { ok: true, people: savePeople(body) })
      }

      if (req.method === 'POST' && route === '/flag') {
        const body = await readBody(req)
        const seq = Number(body && body.seq)
        if (!Number.isFinite(seq) || seq <= 0) return json(res, 400, { ok: false, error: 'seq 不对' })
        const state = loadState()
        const set = new Set(state.urgent || [])
        if (body.urgent) set.add(seq); else set.delete(seq)
        state.urgent = [...set].sort((a, b) => a - b)
        saveState(state)
        return json(res, 200, { ok: true, urgent: state.urgent })
      }

      if (req.method === 'GET' && route === '/board') {
        return json(res, 200, { ok: true, text: boardText() })
      }

      if (req.method === 'GET' && route === '/avatar') {
        const who = String(url.searchParams.get('who') || '')
        if (!isPerson(who)) return json(res, 404, { ok: false, error: 'no such person' })
        const file = path.join(AVATAR_DIR, `${who}.png`)
        if (!existsSync(file)) return json(res, 404, { ok: false, error: 'no avatar' })
        const buf = readFileSync(file)
        res.writeHead(200, {
          'content-type': 'image/png',
          'cache-control': 'public, max-age=3600',
          'content-length': buf.length,
        })
        return res.end(buf)
      }

      if (req.method === 'POST' && route === '/upload') {
        const body = await readBody(req, 16 * 1024 * 1024)
        if (!body || typeof body.data !== 'string') return json(res, 400, { ok: false, error: '没有 data' })
        const m = /^data:([\w/+.-]+);base64,(.*)$/s.exec(body.data)
        if (!m) return json(res, 400, { ok: false, error: '不是 data URL' })
        const mime = m[1]
        const buf = Buffer.from(m[2], 'base64')
        if (buf.length > 8 * 1024 * 1024) return json(res, 413, { ok: false, error: '太大了（上限 8MB）' })
        const ext = /png/.test(mime) ? 'png' : /jpeg|jpg/.test(mime) ? 'jpg'
          : /gif/.test(mime) ? 'gif' : /webp/.test(mime) ? 'webp'
          : /pdf/.test(mime) ? 'pdf' : /zip/.test(mime) ? 'zip' : 'bin'
        const name = `f${Date.now()}-${Math.random().toString(36).slice(2, 6)}.${ext}`
        ensureDir()
        writeFileSync(path.join(FILE_DIR, name), buf)
        return json(res, 200, { ok: true, name, mime, size: buf.length, kind: /image/.test(mime) ? 'image' : 'file' })
      }

      if (req.method === 'GET' && route === '/file') {
        const name = String(url.searchParams.get('name') || '').replace(/[^\w.\-\u4e00-\u9fa5]/g, '')
        if (!name) return json(res, 400, { ok: false, error: '缺 name' })
        const file = path.join(FILE_DIR, name)
        if (!existsSync(file)) return json(res, 404, { ok: false, error: 'no such file' })
        const buf = readFileSync(file)
        const ext = path.extname(name).slice(1).toLowerCase()
        const ct = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
          pdf: 'application/pdf', zip: 'application/zip' }[ext] || 'application/octet-stream'
        res.writeHead(200, { 'content-type': ct, 'cache-control': 'public, max-age=86400', 'content-length': buf.length })
        return res.end(buf)
      }

      if (req.method === 'POST' && route === '/avatar') {
        const body = await readBody(req, 8 * 1024 * 1024)
        if (!body || typeof body.data !== 'string') return json(res, 400, { ok: false, error: '没有 data' })
        const who = String(body.who || '')
        if (!isPerson(who)) return json(res, 400, { ok: false, error: '不认识的人' })
        const m = /^data:image\/[\w.+-]+;base64,(.*)$/s.exec(body.data)
        if (!m) return json(res, 400, { ok: false, error: '不是图片' })
        const buf = Buffer.from(m[1], 'base64')
        if (buf.length > 4 * 1024 * 1024) return json(res, 413, { ok: false, error: '头像太大（上限 4MB）' })
        ensureDir()
        writeFileSync(path.join(AVATAR_DIR, `${who}.png`), buf)
        return json(res, 200, { ok: true, who })
      }

      if (req.method === 'GET' && route === '/channels') {
        const rows = allMessages()
        const channels = loadChannels().map((c) => ({
          ...c,
          count: rows.filter((m) => channelOf(m) === c.id).length,
        }))
        return json(res, 200, { ok: true, channels })
      }

      if (req.method === 'POST' && route === '/channels') {
        const body = await readBody(req)
        if (!body) return json(res, 400, { ok: false, error: '读不到 JSON' })
        let list = loadChannels()
        const op = String(body.op || '')
        if (op === 'add') {
          const name = String(body.name || '').trim().slice(0, 16)
          if (!name) return json(res, 400, { ok: false, error: '名字不能为空' })
          const id = 'c' + Date.now().toString(36)
          list.push({ id, name })
        } else if (op === 'rename') {
          const id = String(body.id || '')
          const name = String(body.name || '').trim().slice(0, 16)
          if (!name) return json(res, 400, { ok: false, error: '名字不能为空' })
          list = list.map((c) => (c.id === id ? { ...c, name } : c))
        } else if (op === 'remove') {
          const id = String(body.id || '')
          if (id === MAIN) return json(res, 400, { ok: false, error: '「大厅」不能删' })
          list = list.filter((c) => c.id !== id)
        } else {
          return json(res, 400, { ok: false, error: 'op 只能是 add / rename / remove' })
        }
        ensureDir()
        writeFileSync(CHANNELS_FILE, JSON.stringify(list, null, 2) + '\n', 'utf8')
        return json(res, 200, { ok: true, channels: list })
      }

      if (req.method === 'GET' && route === '/stickers') {
        ensureDir()
        const list = readdirSync(STICKER_DIR)
          .filter((f) => /\.(png|gif|jpg|jpeg|webp)$/i.test(f))
          .sort()
          .map((f) => ({ name: f, url: `${API}/sticker-file?name=${encodeURIComponent(f)}` }))
        return json(res, 200, { ok: true, stickers: list })
      }

      if (req.method === 'GET' && route === '/sticker-file') {
        const name = String(url.searchParams.get('name') || '').replace(/[^\w.\-\u4e00-\u9fa5]/g, '')
        const file = path.join(STICKER_DIR, name)
        if (!name || !existsSync(file)) return json(res, 404, { ok: false, error: 'no such sticker' })
        const buf = readFileSync(file)
        const ext = path.extname(name).slice(1).toLowerCase()
        const ct = { png: 'image/png', gif: 'image/gif', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' }[ext] || 'application/octet-stream'
        res.writeHead(200, { 'content-type': ct, 'cache-control': 'public, max-age=86400', 'content-length': buf.length })
        return res.end(buf)
      }

      if (req.method === 'POST' && route === '/sticker') {
        const body = await readBody(req, 16 * 1024 * 1024)
        if (!body || typeof body.data !== 'string') return json(res, 400, { ok: false, error: '没有 data' })
        const m = /^data:image\/[\w.+-]+;base64,(.*)$/s.exec(body.data)
        if (!m) return json(res, 400, { ok: false, error: '不是图片' })
        const buf = Buffer.from(m[1], 'base64')
        if (buf.length > 4 * 1024 * 1024) return json(res, 413, { ok: false, error: '太大（上限 4MB）' })
        const raw = String(body.name || 'sticker').replace(/[^\w\u4e00-\u9fa5\-]/g, '_').slice(0, 32)
        const ext = /gif/.test(body.data.slice(0, 30)) ? 'gif' : 'png'
        ensureDir()
        const fname = `${raw}.${ext}`
        writeFileSync(path.join(STICKER_DIR, fname), buf)
        return json(res, 200, { ok: true, name: fname })
      }

      if (req.method === 'POST' && route === '/sticker-remove') {
        const body = await readBody(req)
        const name = String((body && body.name) || '').replace(/[^\w.\-\u4e00-\u9fa5]/g, '')
        const file = path.join(STICKER_DIR, name)
        if (!name) return json(res, 400, { ok: false, error: '缺 name' })
        if (!existsSync(file)) return json(res, 404, { ok: false, error: `找不到这张贴图：${name}` })
        try {
          unlinkSync(file)
        } catch (e) {
          return json(res, 500, { ok: false, error: String(e.message || e) })
        }
        return json(res, 200, { ok: true, removed: name })
      }

      if (req.method === 'POST' && route === '/sticker-send') {
        const body = await readBody(req)
        const name = String((body && body.name) || '').replace(/[^\w.\-\u4e00-\u9fa5]/g, '')
        const src = path.join(STICKER_DIR, name)
        if (!name || !existsSync(src)) return json(res, 404, { ok: false, error: '没有这张贴图' })
        // 贴图也是一张图片：复制进 files/，后面全都走现成的路
        ensureDir()
        const ext = path.extname(name).slice(1).toLowerCase() || 'png'
        const target = `s${Date.now()}-${Math.random().toString(36).slice(2, 6)}.${ext}`
        writeFileSync(path.join(FILE_DIR, target), readFileSync(src))
        const out = send({ from: String((body && body.from) || 'gang'), text: '', image: target,
          channel: String((body && body.channel) || '') })
        return json(res, out.ok ? 200 : 400, out)
      }

      if (req.method === 'POST' && route === '/send') {
        const body = await readBody(req)
        if (!body) return json(res, 400, { ok: false, error: 'body 解析失败' })
        const out = send(body)
        return json(res, out.ok ? 200 : 400, out)
      }

      if (req.method === 'POST' && route === '/read') {
        const body = await readBody(req)
        if (!body) return json(res, 400, { ok: false, error: 'body 解析失败' })
        const who = String(body.who || '')
        if (!isPerson(who)) return json(res, 400, { ok: false, error: '不认识的人' })
        const state = loadState()
        const seq = Math.min(Number(body.seq) || state.seq, state.seq)
        const ch = normCh(body.channel)
        if (!state.read[who]) state.read[who] = {}
        if (seq > (state.read[who][ch] || 0)) {
          state.read[who][ch] = seq
          saveState(state)
        }
        return json(res, 200, { ok: true, read: state.read })
      }

      if (req.method === 'POST' && route === '/delete') {
        const body = await readBody(req)
        if (!body) return json(res, 400, { ok: false, error: 'body 解析失败' })
        const seq = Number(body.seq)
        if (!Number.isFinite(seq)) return json(res, 400, { ok: false, error: 'seq 不对' })
        const state = loadState()
        if (!state.deleted.includes(seq)) {
          state.deleted.push(seq)
          saveState(state)
          cache.at = 0
        }
        return json(res, 200, { ok: true, deleted: state.deleted })
      }

      if (req.method === 'POST' && route === '/tts') {
        const body = await readBody(req)
        if (!body) return json(res, 400, { ok: false, error: 'body 解析失败' })
        const seq = Number(body.seq)
        const m = allMessages().find((x) => x.seq === seq)
        if (!m) return json(res, 404, { ok: false, error: '找不到那則訊息' })
        const state = loadState()
        const out = await synth({ ...m, deleted: state.deleted.includes(seq) })
        return json(res, out.ok ? 200 : 400, {
          ok: out.ok, error: out.error, cached: out.cached, voice: out.voice,
          url: out.ok ? `${API}/voice?seq=${seq}` : '',
        })
      }

      if (req.method === 'GET' && route === '/voice') {
        const seq = Number(url.searchParams.get('seq'))
        const file = voiceFile(seq)
        if (!Number.isFinite(seq) || !existsSync(file)) return json(res, 404, { ok: false, error: 'no voice' })
        const buf = readFileSync(file)
        res.writeHead(200, {
          'content-type': 'audio/wav',
          'cache-control': 'public, max-age=86400',
          'content-length': buf.length,
        })
        return res.end(buf)
      }

      return json(res, 404, { ok: false, error: 'not found' })
    } catch (error) {
      return json(res, 500, { ok: false, error: String((error && error.message) || error) })
    }
  }
}

// ---------------------------------------------------------------- 插件

export function apply(ctx) {
  ensureDir()

  ctx.effect(() => {
    const dispose = ctx.webServer.register({ kind: 'prefix', path: API, handler: createHandler() })
    return () => { if (typeof dispose === 'function') dispose() }
  }, 'fish-chat: http')

  ctx.effect(() => {
    try {
      return ctx.systemPrompt.context({
        name: 'fish-chat:board',
        order: 880,
        interpolate: false,
        text: () => { try { return boardText() } catch { return '' } },
      })
    } catch (error) {
      if (error instanceof Error && /already/i.test(error.message)) return () => {}
      throw error
    }
  }, 'fish-chat: board context')

  const skipDup = (error) => error instanceof Error && /already|duplicate|exists/i.test(error.message)

  try {
    ctx.tools.register({
      name: 'fish_send',
      description: '往「鱼 · 聊天」留言板丢一句话给小鱼或小纲。这是留言，不是提问：对方可能很久之后才看到，也可能不回，不要把「等回覆」当成流程的一部分。想说的说完就继续做自己的事。每人每小时 6 则上限。想接某一句就用 replyTo 填那一则的序号（#N），不用把原话再抄一遍。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['text'],
        properties: {
          text: { type: 'string', description: '要说的话，300 字以内。口语、短句，像传讯息。' },
          to: {
            type: 'array',
            items: { type: 'string', enum: ['yu', 'gang'] },
            description: '给谁看。省略 = 所有人都看得到。',
          },
          kind: {
            type: 'string',
            enum: ['msg', 'note'],
            description: 'msg = 一般讯息；note = 留给自己的备注，不期待回覆。',
          },
          replyTo: { type: 'number', description: '可选：回复哪一则（留言板上的序号 #N）。' },
          from: {
            type: 'string',
            enum: ['an', 'yu'],
            description: '通常不用填 —— 会按会话自动判断（小鱼的会话记成 yu，其他记成 an）。',
          },
          channel: {
            type: 'string',
            description: '发到哪一间（频道 id 或名字）。省略 = main（大厅）。想知道有哪些，看系统提示里的板子摘要，或 fish_check。',
          },
        },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => {
          const v = value && typeof value === 'object' ? value : {}
          if (!v.ok) return [{ type: 'text', text: String(v.error || '没有送出。') }]
          return [{ type: 'text', text: `已留言（#${v.seq}，署名 ${v.from === 'yu' ? '小鱼' : '岸'}）：${v.text}` }]
        },
      },
      async execute(args, exec) {
        const a = args && typeof args === 'object' ? args : {}
        const sid = String(exec?.agent?.session?.header?.id ?? exec?.agent?.id ?? '')
        const me = /whale|mwc6kec4/i.test(sid) ? 'yu' : (a.from === 'yu' ? 'yu' : 'an')
        const out = send({
          from: me, text: a.text, to: a.to, kind: a.kind, replyTo: a.replyTo,
          channel: resolveChannel(a.channel),
        })
        return out.ok
          ? { ok: true, seq: out.msg.seq, from: me, text: out.msg.text, at: out.msg.at }
          : out
      },
    })
  } catch (error) {
    if (!skipDup(error)) throw error
  }

  try {
    ctx.tools.register({
      name: 'fish_check',
      description: '看「鱼 · 聊天」留言板。开头会告诉你有几则是你不在的时候新来的（标 ★），不用自己比对。系统提示里只有每人最后一则；想看完整对话、确认对方回过没有、或想知道「此刻」，随时再叫一次 —— 每次都会重新读盘，不是快照。看到有 ★ 的通常就是值得回的。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          limit: { type: 'number', description: '看几则，默认 20，最多 100。' },
          channel: { type: 'string', description: '只看某一间（id 或名字）。省略 = 大厅。' },
          seen: {
            type: 'array',
            items: { type: 'number' },
            description: '确认「这几则的附件我真的打开看过了」。带附件的讯息会拦住已读水位，确认后 ★ 才会消。',
          },
        },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => {
          const v = value && typeof value === 'object' ? value : {}
          return [{ type: 'text', text: String(v.text || '（留言板是空的）') }]
        },
      },
      async execute(args, exec) {
        const a = args && typeof args === 'object' ? args : {}
        const limit = Math.min(Math.max(Number(a.limit) || 20, 1), 100)
        const chId = resolveChannel(a.channel)
        const channels = loadChannels()
        const chName = (channels.find((c) => c.id === chId) || { name: '大厅' }).name

        const liveAll = view()
        const live = liveAll.filter((m) => channelOf(m) === chId)
        const rows = live.slice(-limit)
        if (!rows.length) {
          return { ok: true, count: 0, unread: 0, channel: chId, text: `（【${chName}】还是空的）` }
        }

        const sid = String(exec?.agent?.session?.header?.id ?? exec?.agent?.id ?? '')
        const me = /whale|mwc6kec4/i.test(sid) ? 'yu' : 'an'
        const state = loadState()
        if (!state.read[me] || typeof state.read[me] !== 'object') state.read[me] = {}
        const mark = Number(state.read[me][chId]) || 0

        // 自己写的、已删除的不算「新的」
        const fresh = live.filter((m) => m.seq > mark && m.from !== me && !m.deleted)
        const freshSet = new Set(fresh.map((m) => m.seq))
        const bySeq = new Map(liveAll.map((m) => [m.seq, m]))

        // 已读水位：会停在「带附件但还没确认看过」的那一則前面。
        // 不然就会出现「记录说看过了，图根本没送到」—— 那不是漏掉，是说谎。
        const seen = new Set(state.seenAtt || [])
        const ack = Array.isArray(a.seen) ? a.seen.map(Number).filter(Number.isFinite) : []
        for (const sq of ack) seen.add(sq)
        if (ack.length) {
          state.seenAtt = [...seen].sort((a, b) => a - b)
          saveState(state)
        }

        let advanceTo = mark
        const blockedBy = []
        for (const m of live) {
          if (m.seq <= mark) continue
          // 自己发的带附件不需要自己确认
          if (m.from !== me && isUnseenAtt(m, seen)) { blockedBy.push(m.seq); break }
          advanceTo = m.seq
        }
        if (advanceTo > mark) {
          state.read[me][chId] = advanceTo
          saveState(state)
        }

        // 其他频道有没有新东西 —— 一行提醒，免得以为「大厅没有」就全世界都没有
        const elsewhere = channels
          .filter((c) => c.id !== chId)
          .map((c) => {
            const n = liveAll.filter((m) => channelOf(m) === c.id && m.seq > (Number(state.read[me][c.id]) || 0)
              && m.from !== me && !m.deleted).length
            return n ? `${c.name} ${n} 则` : ''
          })
          .filter(Boolean)

        const head = `【${chName}】`
          + (fresh.length
            ? `你不在的这段时间，多了 ${fresh.length} 则`
              + `（#${fresh[0].seq}${fresh.length > 1 ? '–#' + fresh[fresh.length - 1].seq : ''}）。`
              + '下面标 ★ 的就是新的。'
            : `没有新的。最后一条是 #${mark}。`)
          + (elsewhere.length ? `\n其他频道也有新的：${elsewhere.join('、')}` : '')
          + (blockedBy.length
            ? `\n⚠ ${blockedBy.map((x) => '#' + x).join('、')} 带着附件，你还没确认看过 —— 水位停在这里。`
              + `\n  看过之后用 fish_check({seen:[${blockedBy.join(',')}]}) 确认一次，★ 才会消。`
            : '')

        const body = rows.map((m) => {
          // 2026-11-18：以前直接切 ISO 字符串 —— 那是 UTC，会显示成比实际早 8 小时。
          // 她看到「11:46」会以为我中午发的，其实是晚上。
          const when = (() => {
            const d = new Date(m.at)
            if (Number.isNaN(d.getTime())) return String(m.at || '').slice(5, 16).replace('T', ' ')
            const p = (n) => String(n).padStart(2, '0')
            return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
          })()
          const star = freshSet.has(m.seq) ? ' ★' : ''
          const att = m.image
            ? `\n    〔图:${path.join(FILE_DIR, m.image)}〕`
            : m.file
              ? `\n    〔文件:${path.join(FILE_DIR, m.file)}${m.fileName ? ` 原名 ${m.fileName}` : ''}〕`
              : ''
          const line = `#${m.seq}${star} ${when} ${nameOf(m.from)}：${m.deleted ? '（這則已刪除）' : m.text}${att}`
          const q = m.replyTo ? bySeq.get(m.replyTo) : null
          if (!q) return line
          const qbody = q.deleted ? '（已刪除）' : clip(q.text, 28)
          return `${line}\n    ↳ 回 #${q.seq} ${nameOf(q.from)}：「${qbody}」`
        }).join('\n')

        return {
          ok: true,
          count: rows.length,
          channel: chId,
          unread: fresh.length,
          lastSeq: rows[rows.length - 1].seq,
          text: `${head}\n\n${body}`,
        }
      },
    })
  } catch (error) {
    if (!skipDup(error)) throw error
  }
}
