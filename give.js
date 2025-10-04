// give.js
const mineflayer = require('mineflayer')
const https = require('https')

// ================== KONFIG ==================
const HOST = 'anarchia.gg'
const PORT = 25565
const VERSION = '1.20.1'
const PASSWORD = 'Kupa123@@'
const TARGET_PLAYER = 'xfabrox201'

const BOTS_COUNT = 33
const NAME_PREFIX = 'tranqui_bob1'
const START_STAGGER_MS = 20000      // 20 s między startami
const CONNECT_JITTER_MS = 5000      // + losowe 0–5 s

// Limit równoległych łączeń
const MAX_CONNECTING = 6
let connectingNow = 0

// Circuit-breaker po ETIMEDOUT
const HOST_TIMEOUT_COOLDOWN_MS = 60_000
let hostCooldownUntil = 0
let hostCooldownAnnounced = false

// per-konto cooldown (kick: "Jesteś już aktywny na serwerze!")
const botCooldowns = new Map() // Map<username, expiryMs>

// po /spawn ile czekać zanim wyśle /tpa
const TPA_AFTER_SPAWN_MS = 2000
// jeśli w tym czasie nie ma potwierdzenia TPA, odpuszczamy
const TPA_TIMEOUT_MS = 45000

// Webhook (Discord)
const WEBHOOK_URL = 'https://discord.com/api/webhooks/1423779963479527537/SOuT4uu1w_Rj7uP9jDI3s34K9JANO55hGNqW-cwKFvWjBbbtkPNUI5NxPJePtDSxvJOz'

// ====== DETEKCJA komunikatów TPA ======
const RE_ACCEPT = /(zaakceptował|zaakceptowal|accepted).*(prośbę|prosbe|request).*teleport/i
const RE_TIMER  = /(zostaniesz|będziesz|bedziesz)\s+przeteleportowan\w*\s+za\s+\d+\s*s/i

// ================== START WIELU BOTÓW ==================
;(async () => {
  for (let i = 1; i <= BOTS_COUNT; i++) {
    const name = NAME_PREFIX + String(i).padStart(2, '0')
    const delay = (i - 1) * START_STAGGER_MS + Math.floor(Math.random() * CONNECT_JITTER_MS)
    setTimeout(() => queueStart(name), delay)
  }
})()

// ===== Globalne bramkowanie prób łączenia =====
function canAttemptConnect () {
  const now = Date.now()
  if (now < hostCooldownUntil) return false
  if (connectingNow >= MAX_CONNECTING) return false
  return true
}
function nextConnectDelayMs () {
  const now = Date.now()
  if (now < hostCooldownUntil) return Math.max(0, hostCooldownUntil - now) + 200
  if (connectingNow >= MAX_CONNECTING) return 800 + Math.floor(Math.random() * 600)
  return 0
}
function triggerHostCooldown () {
  hostCooldownUntil = Date.now() + HOST_TIMEOUT_COOLDOWN_MS
  if (!hostCooldownAnnounced) {
    hostCooldownAnnounced = true
    sendWebhook(`🧯 Global pause: connect ETIMEDOUT – wstrzymuję próby na ${Math.round(HOST_TIMEOUT_COOLDOWN_MS/1000)}s`)
    setTimeout(() => { hostCooldownAnnounced = false }, HOST_TIMEOUT_COOLDOWN_MS + 5_000)
  }
}
function isConnectETIMEDOUT (err) {
  try {
    if (!err) return false
    if (err.code === 'ETIMEDOUT') return true
    if (err.name === 'AggregateError' || Array.isArray(err.errors)) {
      const list = err.errors || []
      return list.some(e => e && (e.code === 'ETIMEDOUT' || /ETIMEDOUT/.test(String(e.code))))
    }
    const s = String(err && (err.message || err)).toUpperCase()
    return s.includes('ETIMEDOUT') && s.includes('CONNECT')
  } catch { return false }
}

// ================== Kolejka startów ==================
function queueStart (username, attempt = 0) {
  // per-konto cooldown
  const expiry = botCooldowns.get(username)
  if (expiry && Date.now() < expiry) {
    const waitMs = expiry - Date.now()
    return setTimeout(() => queueStart(username, attempt), waitMs + 50)
  }

  if (!canAttemptConnect()) {
    const d = nextConnectDelayMs()
    return setTimeout(() => queueStart(username, attempt), d)
  }

  connectingNow++
  // drobny jitter aby nie walić równo
  const jitter = 100 + Math.floor(Math.random() * 200)
  setTimeout(() => {
    startBot(username, attempt).finally(() => {
      setTimeout(() => { if (connectingNow > 0) connectingNow-- }, 500)
    })
  }, jitter)
}

// ================== BOT ==================
function startBot (username, attempt = 0) {
  return new Promise((resolve) => {
    const bot = mineflayer.createBot({
      host: HOST,
      port: PORT,
      username,
      auth: 'offline',
      version: VERSION
    })

    let didRegisterOrLogin = false
    let didPreSpawnFlow = false
    let tpaSent = false
    let tpaTimer = null
    let dropSequenceScheduled = false
    let shouldReconnect = true // gdy wychodzimy celowo -> false
    let reconnectScheduled = false

    sendWebhook(`🟢 **${username}**: start (attempt ${attempt})`)
    bot.once('spawn', () => console.log(`[${username}] Spawn`))

    // ===== czat / auth =====
    bot.on('message', async (jsonMsg) => {
      const msg = jsonMsg.toString().trim()
      const lower = msg.toLowerCase()

      // rejestracja / logowanie
      if (!didRegisterOrLogin) {
        const registerHint = /\/register/i.test(lower) && /powtórz hasło|powtorz haslo/i.test(lower)
        if (registerHint) {
          const codeMatch = msg.match(/(\d{3,})\b(?!.*\d)/)
          const code = codeMatch ? codeMatch[1] : null
          if (code) {
            didRegisterOrLogin = true
            bot.chat(`/register ${PASSWORD} ${PASSWORD} ${code}`)
            await wait(1000)
            bot.chat(`/login ${PASSWORD}`)
            return
          }
        }
        const loginHint = /zaloguj się.*\/login|zaloguj sie.*\/login|\/login\s*<hasło>|\/login\s*<haslo>/i.test(lower)
        if (loginHint) {
          didRegisterOrLogin = true
          bot.chat(`/login ${PASSWORD}`)
        }
      }

      // po zalogowaniu → ruch → /spawn → /afk → (ew.) /tpa
      if (!didPreSpawnFlow) {
        const looksLoggedIn =
          /zalogowano|pomyślnie zalogowano|pomyslnie zalogowano|welcome|witamy/.test(lower) ||
          (didRegisterOrLogin && !/\/login|\/register/.test(lower))
        if (looksLoggedIn) {
          didPreSpawnFlow = true
          sendWebhook(`✅ **${username}**: zalogowano — sekwencja do /spawn`)

          fullPreSpawnSequence(bot).then(async () => {
            try { bot.chat('/afk') } catch {}

            // Po /spawn odczekaj, zdecyduj co dalej
            setTimeout(async () => {
              // Brak itemów => wyjście
              if (!hasAnyItems(bot)) {
                sendWebhook(`⏭️ **${username}**: brak itemów — wychodzę z serwera`)
                try {
                  shouldReconnect = false
                  await wait(500)
                  bot.quit()
                } catch {}
                return
              }

              // Są itemy => /tpa
              try {
                bot.chat(`/tpa ${TARGET_PLAYER}`)
                tpaSent = true
                sendWebhook(`📨 **${username}**: /tpa ${TARGET_PLAYER}`)
                tpaTimer = setTimeout(() => {
                  if (!dropSequenceScheduled) {
                    sendWebhook(`⌛ **${username}**: TPA timeout — pomijam`)
                  }
                }, TPA_TIMEOUT_MS)
              } catch {}
            }, TPA_AFTER_SPAWN_MS)
          })
        }
      }

      // komunikaty TPA
      if (tpaSent && !dropSequenceScheduled) {
        if (RE_ACCEPT.test(lower) || RE_TIMER.test(lower)) {
          dropSequenceScheduled = true
          if (tpaTimer) clearTimeout(tpaTimer)
          sendWebhook(`⏳ **${username}**: zaakceptowano TPA — czekam 7s, potem DROP → /spawn → wyjście`)

          setTimeout(async () => {
            try {
              if (hasAnyItems(bot)) {
                await dropAll(bot, username)
              } else {
                sendWebhook(`ℹ️ **${username}**: brak itemów — tylko /spawn`)
              }

              bot.chat('/spawn')
              sendWebhook(`🏁 **${username}**: /spawn po dropie`)

              await wait(6000)
              shouldReconnect = false
              bot.quit()
              sendWebhook(`👋 **${username}**: wyszedłem po /spawn`)
            } catch {}
          }, 7000)
        }
      }
    })

    // ===== reconnect/backoff =====
    const scheduleReconnect = (why, nextAttempt = attempt + 1, preferJitter = true) => {
      if (!shouldReconnect || reconnectScheduled) return
      reconnectScheduled = true
      const base = Math.min(30_000, 2_000 * (nextAttempt + 1))
      const delay = preferJitter ? Math.floor(base * (1 + Math.random() * 0.3)) : base
      sendWebhook(`🔁 **${username}**: reconnect za ${Math.round(delay/1000)}s (${why})`)
      try { bot.quit() } catch {}
      setTimeout(() => queueStart(username, nextAttempt), delay)
      resolve()
    }

    bot.on('kicked', (reason) => {
      const reasonStr = safeReason(reason)
      sendWebhook(`⛔ **${username}**: kicked – ${reasonStr}`)

      // Specjalny kick: "Jesteś już aktywny na serwerze!"
      try {
        const text = typeof reason === 'string'
          ? reasonStr
          : (reason && reason.text) ? String(reason.text) : reasonStr
        if (text.includes('Jeste') && text.includes('aktywn')) {
          const cooldownMs = 60_000
          botCooldowns.set(username, Date.now() + cooldownMs)
          sendWebhook(`⏱️ **${username}**: wykryto active-on-server -> cooldown 60s`)
          setTimeout(() => {
            botCooldowns.delete(username)
            sendWebhook(`🔁 **${username}**: cooldown skończony — retry`)
            queueStart(username, attempt + 1)
          }, cooldownMs + 50)
          return
        }
      } catch {}

      scheduleReconnect('kicked')
    })

    bot.on('end', () => {
      if (shouldReconnect) scheduleReconnect('end/disconnect')
      else resolve()
    })

    bot.on('error', (err) => {
      const msg = err?.message || String(err)
      // Jeśli to connect ETIMEDOUT → globalny cooldown hosta i odłożony reconnect
      if (isConnectETIMEDOUT(err)) {
        triggerHostCooldown()
        const waitMs = nextConnectDelayMs() || HOST_TIMEOUT_COOLDOWN_MS
        setTimeout(() => scheduleReconnect('host ETIMEDOUT cooldown', attempt + 1), waitMs + 50)
        return
      }
      sendWebhook(`⚠️ **${username}**: error – ${msg}`)
    })
  })
}

// ================== sekwencja do /spawn ==================
async function fullPreSpawnSequence (bot) {
  await clickInNextWindow(bot, findGreenConcreteSlot, 6000)
  await wait(2000)
  bot.setControlState('forward', true)
  await wait(8600)
  bot.setControlState('forward', false)
  bot.setControlState('left', true)
  await wait(5000)
  bot.setControlState('left', false)
  await wait(6000)
  bot.chat('/spawn')
  await wait(11000)
}

// ================== helpers ==================
function hasAnyItems (b) {
  return (b.inventory?.items()?.length || 0) > 0
}

async function dropAll (b, name) {
  sendWebhook(`🧹 **${name}**: wyrzucam itemy.`)
  const items = b.inventory.items()
  for (const it of items) {
    try { await b.tossStack(it); await wait(120) }
    catch { try { await b.toss(it.type, null) } catch {} }
  }
  sendWebhook(`✅ **${name}**: wyrzucono wszystko.`)
}

function wait (ms) { return new Promise(res => setTimeout(res, ms)) }

async function clickInNextWindow (bot, finderFn, timeoutMs) {
  let win
  try { win = await waitForWindowOpen(bot, timeoutMs) } catch { return false }
  try {
    const slotIndex = finderFn(win)
    if (slotIndex !== -1) { await bot.clickWindow(slotIndex, 0, 0); return true }
  } catch {}
  return false
}

function waitForWindowOpen (bot, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { bot.removeListener('windowOpen', onOpen); reject(new Error('windowOpen timeout')) }, timeoutMs)
    const onOpen = (win) => { clearTimeout(timer); bot.removeListener('windowOpen', onOpen); resolve(win) }
    bot.once('windowOpen', onOpen)
  })
}

function findGreenConcreteSlot (win) {
  return findByNames(win, ['green_concrete'], ['zielony', 'green', 'concrete'])
}
function findByNames (win, exactIds = [], hints = []) {
  const slots = win.slots || []
  for (let i = 0; i < slots.length; i++) {
    const it = slots[i]
    if (!it) continue
    const id = (it.name || '').toLowerCase()
    const disp = (it.displayName || '').toLowerCase()
    if (exactIds.some(e => id.includes(e))) return i
    if (hints.some(h => id.includes(h) || disp.includes(h))) return i
  }
  return -1
}

// ================== WEBHOOK ==================
function sendWebhook (content) {
  try {
    const data = JSON.stringify({ content })
    const url = new URL(WEBHOOK_URL)
    const options = {
      method: 'POST',
      hostname: url.hostname,
      path: url.pathname + url.search,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }
    }
    const req = https.request(options, () => {})
    req.on('error', () => {})
    req.write(data)
    req.end()
  } catch {}
}
function safeReason (r) {
  if (typeof r === 'string') return r.slice(0, 500)
  try { return JSON.stringify(r).slice(0, 500) } catch { return 'unknown' }
}
