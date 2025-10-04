const mineflayer = require('mineflayer')
const https = require('https')

// ================== KONFIG ==================
const HOST = 'anarchia.gg'
const PORT = 25565
const VERSION = '1.20.1'          // dopasuj do wersji serwera
const PASSWORD = 'Kupa123@@'       // do /register i /login (tylko cracked)

// Ile botów na raz i jak będą się nazywać
const BOTS_COUNT = 33
const NAME_PREFIX = 'tranqui_bob1' // wygeneruje tranquilBober01..46
const START_STAGGER_MS = 10000      // opóźnienie startu kolejnych botów

// Webhook (Discord)
const WEBHOOK_URL = 'https://discord.com/api/webhooks/1423785194019749978/bPzv_yquEpXRkXYNPXjpdUBlSIvYzFC_YrFQpXtt6K5TXuTkZzXgfZ6DfW_TD8IE4wth'

// ================== GLOBALNE OCHRONY POŁĄCZEŃ ==================
// 1) limit równoległych prób łączenia
const MAX_PARALLEL_CONNECTS = 6
let connectingNow = 0

// 2) cooldown hosta po ETIMEDOUT (circuit-breaker)
const HOST_TIMEOUT_COOLDOWN_MS = 60_000
let hostCooldownUntil = 0
let hostCooldownAnnounced = false

// ================== COOLDOWN MAP (per konto) ==================
// Map<username, expiryTimestampMs> – używany przy kicku "Jesteś już aktywny na serwerze"
const botCooldowns = new Map()

// ================== START WIELU BOTÓW ==================
;(async () => {
  for (let i = 1; i <= BOTS_COUNT; i++) {
    const name = NAME_PREFIX + String(i).padStart(2, '0')
    setTimeout(() => startBot(name), (i - 1) * START_STAGGER_MS)
  }
})()

// Pomocnicze: czy możemy teraz próbować łączyć?
function canAttemptConnect () {
  const now = Date.now()
  if (now < hostCooldownUntil) return false
  if (connectingNow >= MAX_PARALLEL_CONNECTS) return false
  return true
}

// Jeśli nie możemy – za ile powtórzyć?
function nextConnectDelayMs () {
  const now = Date.now()
  if (now < hostCooldownUntil) return Math.max(0, hostCooldownUntil - now) + 200
  if (connectingNow >= MAX_PARALLEL_CONNECTS) return 800 + Math.floor(Math.random() * 600) // mały jitter
  return 0
}

// Ustaw globalny cooldown po ETIMEDOUT
function triggerHostCooldown () {
  hostCooldownUntil = Date.now() + HOST_TIMEOUT_COOLDOWN_MS
  if (!hostCooldownAnnounced) {
    hostCooldownAnnounced = true
    sendWebhook(`🧯 Global pause: wykryto łączeniowe ETIMEDOUT – wstrzymuję próby na ${Math.round(HOST_TIMEOUT_COOLDOWN_MS/1000)}s`)
    setTimeout(() => { hostCooldownAnnounced = false }, HOST_TIMEOUT_COOLDOWN_MS + 5_000)
  }
}

// Detekcja „connect ETIMEDOUT” zarówno z AggregateError, jak i zwykłych błędów
function isConnectETIMEDOUT (err) {
  try {
    if (!err) return false
    if (err.code === 'ETIMEDOUT') return true
    if (err.name === 'AggregateError' || Array.isArray(err.errors)) {
      const list = err.errors || []
      return list.some(e => e && (e.code === 'ETIMEDOUT' || /ETIMEDOUT/.test(String(e.code))))
    }
    // fallback – parsuj tekst
    const s = String(err && (err.message || err)).toUpperCase()
    return s.includes('ETIMEDOUT') && s.includes('CONNECT')
  } catch { return false }
}

// ================== LOGIKA POJEDYNCZEGO BOTA ==================
function startBot (username, attempt = 0) {
  // 0) per-konto cooldown (kick: "Jesteś już aktywny na serwerze")
  const expiry = botCooldowns.get(username)
  if (expiry && Date.now() < expiry) {
    const waitMs = expiry - Date.now()
    setTimeout(() => startBot(username, attempt), waitMs + 50)
    return
  }

  // 1) globalne bramkowanie startów (limit + host cooldown)
  if (!canAttemptConnect()) {
    const d = nextConnectDelayMs()
    setTimeout(() => startBot(username, attempt), d)
    return
  }

  // Rezerwujemy slot „łączeniowy”
  connectingNow++

  // Mały jitter, by nie walić równo
  const jitter = 100 + Math.floor(Math.random() * 200)
  setTimeout(() => reallyStartBot(username, attempt), jitter)
}

function reallyStartBot (username, attempt) {
  const bot = mineflayer.createBot({
    host: HOST,
    port: PORT,
    username,
    auth: 'offline',  // jeśli serwer premium: 'microsoft' i usuń /register-/login
    version: VERSION
  })

  let didRegisterOrLogin = false
  let didPostLoginFlow = false
  let reconnectScheduled = false
  let releasedConnectSlot = false

  sendWebhook(`🟢 **${username}**: start (attempt ${attempt})`)

  function releaseConnectSlotOnce () {
    if (releasedConnectSlot) return
    releasedConnectSlot = true
    if (connectingNow > 0) connectingNow--
  }

  bot.once('spawn', () => {
    releaseConnectSlotOnce()
    console.log(`[${username}] Spawn.`)
  })

  // ===== AUTHME: rejestracja/logowanie =====
  bot.on('message', async (jsonMsg) => {
    const msg = jsonMsg.toString().trim()
    if (didRegisterOrLogin) return

    const registerHint = /\/register/i.test(msg) && /powtórz hasło/i.test(msg)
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

    const loginHint = /zaloguj się.*\/login/i.test(msg) || /\/login\s*<hasło>/i.test(msg)
    if (loginHint) {
      didRegisterOrLogin = true
      bot.chat(`/login ${PASSWORD}`)
    }
  })

  // ===== Start sekwencji po zalogowaniu =====
  bot.on('message', async (jsonMsg) => {
    if (didPostLoginFlow) return
    const msg = jsonMsg.toString().toLowerCase()
    const looksLoggedIn =
      /zalogowano|pomyślnie zalogowano|welcome|witamy/.test(msg) ||
      (didRegisterOrLogin && !/\/login|\/register/.test(msg))

    if (looksLoggedIn) {
      didPostLoginFlow = true
      sendWebhook(`✅ **${username}**: zalogowano – start sekwencji`)
      await fullSequence(bot, username)
    }
  })

  // ===== Autoreconnect / cooldowny =====
  const scheduleReconnect = (why, nextAttempt = attempt + 1, preferJitter = true) => {
    if (reconnectScheduled) return
    reconnectScheduled = true
    const base = Math.min(30_000, 2_000 * (nextAttempt + 1))
    const delay = preferJitter ? Math.floor(base * (1 + Math.random() * 0.3)) : base
    sendWebhook(`🔁 **${username}**: reconnect za ${Math.round(delay / 1000)}s (${why})`)
    try { bot.quit() } catch {}
    setTimeout(() => startBot(username, nextAttempt), delay)
  }

  bot.on('kicked', (reason) => {
    releaseConnectSlotOnce()
    const reasonStr = safeReason(reason)
    console.log(`[${username}] Kicked: ${reasonStr}`)
    sendWebhook(`⛔ **${username}**: kicked – ${reasonStr}`)

    // Kick: "Jesteś już aktywny na serwerze!"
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
          startBot(username, attempt + 1)
        }, cooldownMs + 50)
        return
      }
    } catch {}

    scheduleReconnect('kicked')
  })

  bot.on('end', () => {
    releaseConnectSlotOnce()
    console.log(`[${username}] end/disconnect`)
    sendWebhook(`🔴 **${username}**: disconnect (end)`)
    scheduleReconnect('end/disconnect')
  })

  bot.on('error', (err) => {
    // Uwaga: to zdarzenie może wystąpić przed 'end'
    const msg = err?.message || String(err)
    console.log(`[${username}] Error: ${msg}`)
    // Dla zwykłych błędów: wyślij webhooka.
    // Dla ETIMEDOUT: włącz globalny cooldown (bez spamu webhookowego).
    if (isConnectETIMEDOUT(err)) {
      triggerHostCooldown()
      releaseConnectSlotOnce()
      // Pod ETIMEDOUT nie rób natychmiast reconnect; poczekaj aż circuit-breaker odpuści.
      const waitMs = nextConnectDelayMs() || HOST_TIMEOUT_COOLDOWN_MS
      setTimeout(() => scheduleReconnect('host ETIMEDOUT cooldown', attempt + 1), waitMs + 50)
      return
    } else {
      sendWebhook(`⚠️ **${username}**: error – ${msg}`)
    }
  })

  bot.on('login', () => {
    // jeśli z jakiegoś powodu 'spawn' nie wystąpi szybko, zwolnimy slot przy loginie
    releaseConnectSlotOnce()
    console.log(`[${username}] Login (inicjalizacja)`)
  })
}

// ================== SEKWENCJA ==================
async function fullSequence (bot, username) {
  await clickInNextWindow(bot, findGreenConcreteSlot, 6000, username)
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
  bot.chat('/afk')

  await clickInNextWindow(bot, findBlueWoolSlot, 12000, username)
  // Możesz tu zrobić pętlę sekwencji jeśli potrzebujesz
}

// ================== POMOCNICZE ==================
function wait (ms) { return new Promise(res => setTimeout(res, ms)) }

async function clickInNextWindow (bot, finderFn, timeoutMs, username) {
  let win
  try {
    win = await waitForWindowOpen(bot, timeoutMs)
  } catch {
    return false
  }
  try {
    const slotIndex = finderFn(win)
    if (slotIndex !== -1) {
      await bot.clickWindow(slotIndex, 0, 0)
      return true
    }
  } catch {}
  return false
}

function waitForWindowOpen (bot, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      bot.removeListener('windowOpen', onOpen)
      reject(new Error('windowOpen timeout'))
    }, timeoutMs)
    const onOpen = (win) => {
      clearTimeout(timer)
      bot.removeListener('windowOpen', onOpen)
      resolve(win)
    }
    bot.once('windowOpen', onOpen)
  })
}

function findGreenConcreteSlot (win) {
  return findByNames(win, ['green_concrete'], ['zielony', 'green', 'concrete'])
}
function findBlueWoolSlot (win) {
  return findByNames(win, ['blue_wool'], ['niebiesk', 'blue', 'wool', 'wełn'])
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
    const req = https.request(options, (res) => { /* no-op */ })
    req.on('error', () => { /* no-op */ })
    req.write(data)
    req.end()
  } catch {}
}

function safeReason (r) {
  if (typeof r === 'string') return r.slice(0, 500)
  try { return JSON.stringify(r).slice(0, 500) } catch { return 'unknown' }
}
