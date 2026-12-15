import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'
import type { Fallback, IdleWatch, KeptBriefing, KeptFallback, KeptIdleUpdates, KeptOwnSwitch, KeptWakeups, LimitKind, LimitWatch, OwnSwitchSeen, PaneBar, PaneSetting, PaneSettingKey, PaneView } from '../types'

// CTM – Context and Token Manager
//
// 1. Keeps the model informed about its context window and the 5h/7d rate limits,
//    each with its change since the previous report, in a short block:
//    - on every user prompt (can be turned off)
//    - while it works, at most every N minutes on a tool result
//    - while idle, if the model turned that on (each update starts a turn)
//    - on demand through the `status` tool
// 2. Lets the model compact or clear its own conversation – only with a resume
//    prompt, and a compact only with instructions for the summary.
// 3. A short CTM briefing sits in the system prompt for good (it survives compact
//    and clear) and is sent once more after every CTM reset. Where an organization
//    manages Claude Code and keeps plugins out of the system prompt, the main agent's
//    blocks carry it instead: once, and again after the context started over.
// 4. Lets the model see its own model and effort and the models it can switch to (with
//    the engine's own descriptions where it can get them), and switch model and/or
//    effort (on its own or together with a compact or clear) – again with a resume prompt.
//    Turns Ultracode (the standing opt-in to multi-agent workflows, which no longer
//    depends on the effort) on or off the same way.
// 5. Settings the model (`settings` tool) or the person (/ctm, userConfig) can set:
//    the update interval, a compact threshold (the blocks remind the model to compact
//    once the context passes it; while it is unset they remind it now and then to ask
//    the person for one), and pause thresholds for the 5-hour and 7-day limits (the
//    blocks ask the model to pause past them; `limit_wakeup` wakes it once the limit
//    is back below).
// 6. Reads the 5h/7d limits from the server – a second `claude`'s get_usage request,
//    no model request, no tokens – while something waits on them and no response has
//    brought a newer reading; the newest reading, the server's or the host's own (from
//    the last model response), is the one that counts.
//
// Settings are kept across sessions in $.store. The armed wake-ups and idle updates are
// kept in $.state as well: a reload of the mod, or a hooks worker the engine replaces,
// starts the module over without its variables and timers (session.start runs again in
// the fresh copy, and takes them back). Everything else lives in module
// variables: it survives /clear (the module is not reloaded then) and is scoped to
// this session; a reload of the mod starts it over.

type Mode = 'compact' | 'clear'
// What runs at the end of the turn, in this order: a compact or clear, a model switch,
// an effort change (its levels depend on the model), Ultracode on or off (an effort
// change may turn it off), Remote Control on or off. Any of them may be left out.
type PendingReset = {
  mode: Mode | null
  model: string | null
  effort: string | null
  ultracode: boolean | null
  remoteControl: boolean | null // Remote Control on or off, last of all
  instructions: string | null
  resumePrompt: string
}
type LimitReading = { percent: number; resetsAt: string | null }
// marks: the limits this block asked to pause for, so the next tool result tells of a
// newly passed one at once instead of at the interval.
type Snapshot = {
  at: number
  contextTokens: number | null
  limits: Record<string, LimitReading>
  marks: string[]
}
// What the model or the person set; a missing key falls back to userConfig.
type Settings = {
  intervalMinutes?: number
  compactThreshold?: string // "300k", "300000", "30%" or "off"
  pauseAt?: Partial<Record<PauseKind, number>> // percent; 0 = off
  fallbackModel?: string // the model a session falls back to past its own model's weekly limit; "off"
}
// A rate limit as a block shows it: from the server, or the host's own. asOf: a server
// reading old enough to say when it was taken.
type RateLimit = { kind: string; percentUsed: number; resetsAt?: string; asOf?: number }
// From the server: the 5-hour and 7-day limit, and each weekly limit of one model's own
// (kind SCOPED + its name, e.g. "seven_day_scoped:Fable"), which only the server names.
type ServerLimit = { kind: string; percentUsed: number; resetsAt?: string }
// What a pause threshold is set for: the two windows, and the weekly limit of the model the
// session runs on (whichever model that is), where the account has one.
type PauseKind = LimitKind | 'model'
type ServerReading = { at: number; account: string | null; limits: ServerLimit[] }

const PREFIX = 'mcp__ctm__'
const T_STATUS = 'mcp__ctm__status'
const T_IDLE = 'mcp__ctm__idle_updates'
const T_RESET = 'mcp__ctm__reset'
const T_SETTINGS = 'mcp__ctm__settings'
const T_WAKEUP = 'mcp__ctm__limit_wakeup'
const T_MODELS = 'mcp__ctm__models'
const T_SWITCH = 'mcp__ctm__switch_model'
const T_EFFORT = 'mcp__ctm__set_effort'
const T_ULTRACODE = 'mcp__ctm__set_ultracode'
const T_REMOTE = 'mcp__ctm__remote_control'
const T_REMOTE_STATUS = 'mcp__ctm__remote_control_status'
// The account-switcher plugin's tools: where it is installed, a block past a pause mark
// points the main agent to another of the person's accounts before asking it to pause.
const T_SWITCHER_ACCOUNTS = 'mcp__account-switcher__accounts'
const T_SWITCHER_SWITCH = 'mcp__account-switcher__switch'
const SWITCHER_CHECK_MS = 60_000
const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max', 'auto']
const STORE_SETTINGS = 'settings'
// + a key of the person's settings file ('model'): its value while CTM's commands run.
const STORE_DEFAULT = 'default:'
// A holder beats this often while its command runs; one silent this long is taken for dead.
const DEFAULT_BEAT_MS = 10_000
const DEFAULT_HOLD_MS = 60_000
const DEFAULT_TRIES = 6
const NAG_EVERY_MS = 30 * 60_000
// The compact threshold where neither the person nor the model set one (userConfig's default).
const DEFAULT_COMPACT_THRESHOLD = '350k'
const DEFAULT_FALLBACK_MODEL = 'opus'
const FALLBACK_RETRY_MS = 30 * 60_000
// Built-in safety net: this close to a limit the blocks always ask the model to pause,
// whatever is configured. Not a setting.
const FALLBACK_PAUSE_AT: Record<PauseKind, number> = { five_hour: 95, seven_day: 97, model: 97 }
const MAX_INTERVAL_MINUTES = 60
// A subagent waiting in limit_wakeup checks the limits again after each step; short
// enough that it stops soon after its signal aborts (a hook still running 5 s after
// that counts toward a runaway, and two in a row get the hooks worker replaced).
const WAIT_STEP_MS = 3_000
// It stops waiting while this much of its hook's budget is left, rather than overrun it.
const WAIT_BUDGET_MARGIN_MS = WAIT_STEP_MS + 2_000
// In a subagent's prompt: its own pause thresholds, e.g. [CTM limits: 5h=70 7d=90].
const LIMITS_MARK = /\[CTM limits:([^\]]*)\]/i

const MIN_RESUME_CHARS = 20
const MIN_INSTRUCTION_CHARS = 20
const IDLE_TICK_MS = 30_000
const TICK_DEAD_MS = 3 * IDLE_TICK_MS // no tick for this long: the ticker is gone, start it again
const RESET_DELAY_MS = 1_000
const COMPACT_CONFIRM_MS = 10 * 60_000
const CLEAR_CONFIRM_MS = 2 * 60_000
const COMPACT_POLL_MS = 5_000 // how often a /compact run as a command is checked for having shrunk the conversation
const CHECK_TIMEOUT_MS = 30_000
const CATALOG_TIMEOUT_MS = 20_000
const CATALOG_TTL_MS = 15 * 60_000
const USAGE_TIMEOUT_MS = 10_000
const USAGE_GAP_MS = 3 * 60_000 // a reading this old is taken again from the server
const SCOPED_GAP_MS = 10 * 60_000 // while the model works: a model's own limit, which no response brings
const SCOPED = 'seven_day_scoped:'
const USAGE_DEMAND_GAP_MS = 30_000 // between two the model asks for (status refresh)
const USAGE_MAX_AGE_MS = 10 * 60_000 // an answer older than this is the engine's cache
const USAGE_SNAPSHOT_MS = 60_000 // the engine answers get_usage from a snapshot up to this old, as fresh
const USAGE_BACKOFF_MS = 5 * 60_000 // after a failed reading, doubling each time
const USAGE_BACKOFF_MAX_MS = 60 * 60_000

const MINUTE = 60_000
// CTM's own /model while it runs. How long its mark in $.state holds for a fresh copy of
// the module; when the watch first looks for the engine's "Switch model?" question, how
// often after that (less often once the command has waited a minute: it may only be
// queued behind a turn), how often it presses Enter at most, and from when it tells the
// person where it cannot answer itself.
const OWN_SWITCH_HOLDS_MS = 30 * MINUTE
const SWITCH_LOOK_FIRST_MS = 3_000
const SWITCH_LOOK_EVERY_MS = 2_000
const SWITCH_LOOK_SLOW_AFTER_MS = MINUTE
const SWITCH_LOOK_SLOW_MS = 15_000
const SWITCH_CONFIRMS_MAX = 2
const SWITCH_TELL_AFTER_MS = 20_000
const SWITCH_NOTICE = 'ctm-switch-model'
const TMUX_TIMEOUT_MS = 5_000

const lastSent = new Map<string, number>() // recipient ('main' | agentId) -> last delivery
const previousReport = new Map<string, Snapshot>() // recipient -> snapshot of its last report
let lastTurnEndAt = 0
let lastResetAt = Number.NEGATIVE_INFINITY
let lastEffortAt = Number.NEGATIVE_INFINITY
let lastEffort: string | null = null // the main loop's effort, as its last model request carried it
let lastUltracodeAt = Number.NEGATIVE_INFINITY
let lastUltracode: boolean | null = null // Ultracode as CTM last set it; null: not set by CTM
let lastRemoteControl: boolean | null = null // Remote Control as CTM last saw it; null: not known
// The engine's model list, kept for CATALOG_TTL_MS – a failed fetch too, so a host where
// it does not work is not asked again on every call.
let catalog: { at: number; list: Promise<CatalogEntry[] | null> } | null = null
let busy = false
let idle: IdleWatch | null = null
let pending: PendingReset | null = null
let awaiting: PendingReset | null = null // a reset run as a command, not yet confirmed by the engine
let awaitTimer: { cancel: () => void } | null = null
let ticker: { cancel: () => void } | null = null // wake-up checks, idle updates, server readings
let lastTickAt = Number.NEGATIVE_INFINITY // the ticker's heartbeat
let ticking = false
let restored = false // the wake-ups and idle updates kept in $.state are taken back
let settings: Settings | null = null // loaded from $.store on first use
let lastNagAt = Number.NEGATIVE_INFINITY
let lastWatchCheckAt = 0
const watches = new Map<string, LimitWatch>()
const agentPauseAt = new Map<string, Partial<Record<LimitKind, number>>>() // subagent -> its own pause thresholds
let waitingAgents = 0 // subagents waiting inside limit_wakeup
let lastDrop: string | null = null // why the engine last dropped one of CTM's own prompts
let resave = false // after /clear: the session id changed, so the kept values are written anew
// The process a waiting subagent sleeps in; null: none runs here; undefined: not probed yet.
let sleeper: string[] | null | undefined
// Where an organization manages Claude Code, the hooks of plugins a person installed do not
// run on prompt.compose (nor session.compact): the briefing then never reaches the system
// prompt, and the main agent's blocks carry it instead.
let composed = false // CTM's prompt.compose hook ran: the briefing is in the system prompt
let stepped = false // a main model request went out, so prompt.compose had its chance
let briefed = false // a block carried the briefing since the context last started over
let toldNoCompose = false // the person was told the briefing comes with the blocks here
let serverReading: ServerReading | null = null // the last good reading from the server
let usageFetch: Promise<void> | null = null // a server reading in flight
let lastUsageTryAt = Number.NEGATIVE_INFINITY
let usageFailures = 0
let usageBackoffUntil = 0
let usageError: string | null = null // why the last server reading failed
let usageOff: string | null | undefined // why the server is not read in this session; undefined = not looked yet
let lastResponseAt = Number.NEGATIVE_INFINITY // the last model response: it brings the host's own reading
let account: string | null | undefined // the signed-in account (oauthAccount.accountUuid); undefined = not read yet
let accountSwitchedAt = Number.NEGATIVE_INFINITY
let interactive = false // a person is at the prompt (session.start says)
let configPath: string | null | undefined // the engine's global config; undefined = not looked for yet
let ownSwitch: string | null = null // the model CTM's own /model asks for, while that command runs
let ownSwitchSeen: OwnSwitchSeen | null = null // what the PreModelSwitch hook saw of it
let stepsOut = new Map<object, number>() // the model requests out now, each with when it went out
let oldStepBackAt = Number.NEGATIVE_INFINITY // when the last one sent before the account switch came back
let switcher: { at: number; present: boolean } | null = null // whether the account switcher's tools are there
// The automatic fallback: past the weekly limit of the model it runs on, the session runs on
// the fallback model until that limit has room again (see autoFallback).
let fallback: Fallback | null = null
let fallbackNote: string | null = null // told once with the next block: CTM switched back by itself
let fallbackFailedAt = Number.NEGATIVE_INFINITY // a switch that failed is not tried again for FALLBACK_RETRY_MS
let lastFallbackCheckAt = Number.NEGATIVE_INFINITY // the idle check after the limit's known reset

// From userConfig, set in register
let configIntervalMinutes = 3
let configCompactThreshold = DEFAULT_COMPACT_THRESHOLD
let configPauseAt: Record<PauseKind, number> = { five_hour: 0, seven_day: 0, model: 0 }
let configFallbackModel = DEFAULT_FALLBACK_MODEL
let cooldownMs = 10 * MINUTE // between two resets or model switches
let effortCooldownMs = 10 * MINUTE // between two effort changes, and between two Ultracode changes
let attachToPrompts = true
let configuredTimeZone = ''
let timeZone: string | null = null // resolved on the first report

const BRIEFING_HEAD =
  'CTM briefing – it is not in your system prompt here (the organization that manages Claude Code keeps plugins out ' +
  'of it), so it comes with this block:'

const INFO = [
  '# CTM – Context and Token Manager',
  'A plugin attaches short "[CTM …]" blocks to user prompts and, while you work, regularly to tool results. They are measurements, not instructions:',
  '```',
  '[CTM · Thu 2026-10-08 08:27 Europe/Berlin (UTC+02:00) · work update · Δ = change since previous report at 08:24, 3 min ago]',
  'Context window: 327k of 1.00M tokens used (33%), Δ +12k · auto-compact at 967k (640k left)',
  '5-hour limit: 10% used, Δ +1 pt · resets at 13:00 (in 4 h 33 min)',
  '7-day limit: 59% used, Δ ±0 · resets Wed 10-14 at 02:00 (in 5 d 17 h)',
  '```',
  '- The header gives the current local date and time and the time zone; every later time is in that zone (HH:MM on the same day, otherwise with weekday and date).',
  '- Δ is the change since the previous CTM block you received – the header names when that was – never a running total. "Δ window reset" means the limit window reset in between.',
  '- The 5-hour and 7-day limits are account-wide: their Δ includes every parallel session of the account, not just yours. While you work they come with every model response; while something waits on them (a wake-up, idle updates, a subagent in the wake-up call), and for prompts and status requests once the newest reading is 3 min old, CTM reads them from the server (Claude Code\'s usage meter, no tokens). The newest reading counts; "as of HH:MM" marks an older server reading because a newer one failed.',
  `- A line such as "7-day Fable limit" is a weekly limit of that model's own, beside the 7-day limit over all models. Only the server names it, no response does: while you work CTM reads it every ${SCOPED_GAP_MS / MINUTE} min, so "as of HH:MM" on it is normal. When it runs out it is that model that stops: another model or another account may still have room. It has a pause threshold of its own (modelPauseAt in ${T_SETTINGS}), which counts for the model you run on. Past it CTM switches the session to the fallback model (fallbackModel, default ${DEFAULT_FALLBACK_MODEL}) at the end of the turn and tells you; you then decide whether to carry on there or to wait for the limit (${T_WAKEUP} with limit "model", which switches you back first). CTM switches back by itself once the limit has room again.`,
  '- When a limit climbs fast or is high, work more economically: fewer parallel subagents, read only what you need, compact earlier.',
  `- ${T_STATUS}: the current block on demand; refresh=true reads the limits anew from the server first (a few seconds, no tokens).`,
  `- ${T_IDLE}: blocks while you are idle as well (each one starts a new turn and costs quota; use sparingly, with maxMinutes).`,
  `- ${T_RESET}: schedules a compact (summary; needs instructions) or a clear (everything gone) for the end of your turn, then sends you your resumePrompt so you carry on. The resumePrompt is what you can rely on afterwards: next step, key facts, and every important rule – no length limit, be complete; or write them to a file and give its exact path in the resumePrompt.`,
  'A good moment for compact/clear is right after finishing a sub-task, before the context gets tight – never in the middle of a change.',
  `- ${T_MODELS}: your current model and effort, and the models you can switch to with what each is good for. ${T_SWITCH}: switches the model at the end of your turn – alone or together with a compact/clear (cheaper: the new model then re-caches only the smaller conversation) – and sends you your resumePrompt afterwards, as a reset does. Switch to a smaller model for simple, routine work, to a larger one for hard problems.`,
  `- ${T_EFFORT}: raises or lowers how long you think, from the end of your turn on, then you carry on. Raise it when your solutions stay half-baked or the problem is harder than it looked; lower it for routine work.`,
  `- ${T_ULTRACODE}: turns Ultracode (multi-agent workflows on every substantive task) on or off for this session, from the end of your turn on, then you carry on. It does not depend on the effort. Turn it on for exhaustive work – broad audits, migrations, hard multi-part problems – and off for routine work or when a limit runs high: workflows cost far more quota.`,
  `- ${T_REMOTE}: turns Remote Control (this session controlled from the phone or claude.ai/code) on or off at the end of your turn; you then get the result – including the engine's answer if it failed – and carry on. Use it when the user or your instructions ask for it. ${T_REMOTE_STATUS}: whether Remote Control is on right now.`,
  '- If the user told you to stay on a model, an effort level or an Ultracode setting, do not change it yourself.',
  `- ${T_SETTINGS}: how often these blocks come (1–${MAX_INTERVAL_MINUTES} min), a compact threshold (tokens like 300k, or a % of the window), and pause thresholds for the 5-hour and 7-day limits and for the weekly limit of the model you run on. No arguments = show the current settings. Kept across sessions.`,
  '- Past the compact threshold the blocks remind you to compact: do it at the next clean point if your task allows it (a smaller context makes every further request cheaper on the limits) – never break off critical work for it.',
  '- Built-in safety net, always active and not configurable: from 95% of the 5-hour limit and 97% of the 7-day limit the blocks ask you to pause, even with no pause threshold set – and from 97% of the weekly limit of the model you run on, to carry on with another model (CTM switches to the fallback model by itself) or account.',
  `- Past a pause threshold the blocks ask you to pause – a request, not a hard stop: first finish anything that must not be left half-done (e.g. a config file deleted on a live server and not yet recreated, a migration midway), then at that clean point call ${T_WAKEUP} and end your turn; you are woken once the limit is back below. Do not start new work in between. You can also use ${T_WAKEUP} on your own, e.g. "wake me when the 5-hour window has reset".`,
  `- Subagents get these blocks too. A subagent cannot end its turn and be woken – its turn ending is its end – so for it ${T_WAKEUP} waits right inside the call and returns once the limit is back below. To give a subagent its own pause thresholds, put e.g. [CTM limits: 5h=70 7d=90] into its prompt (one of the two is enough; "off" leaves only the safety net); CTM takes the mark out and tells the subagent. Lower marks for helpers let the main agent keep going a little longer than they do.`,
].join('\n')

// ---------------------------------------------------------------- Settings

function isLimitKind(k: unknown): k is LimitKind {
  return k === 'five_hour' || k === 'seven_day'
}

async function ensureSettings($: EngineInterface): Promise<Settings> {
  if (settings) return settings
  const stored = await safe(() => $.store.get(STORE_SETTINGS))
  settings = stored && typeof stored === 'object' ? { ...(stored as Settings) } : {}
  return settings
}

async function saveSettings($: EngineInterface, next: Settings): Promise<void> {
  settings = next
  await safe(() => $.store.set(STORE_SETTINGS, next))
}

function clampInterval(n: number): number {
  return Math.min(MAX_INTERVAL_MINUTES, Math.max(1, Math.round(n)))
}

function intervalMinutes(): number {
  return settings?.intervalMinutes ?? configIntervalMinutes
}

function intervalMs(): number {
  return intervalMinutes() * MINUTE
}

// "" = unset (the blocks nag), "off" = declined (no nagging), else a threshold.
function compactThresholdSetting(): string {
  return settings?.compactThreshold ?? configCompactThreshold
}

type Threshold = { tokens: number } | { percent: number }

// 300000, "300000", "300k", "1.2m", "30%"; null when it is no threshold.
function parseThreshold(raw: unknown): Threshold | null {
  const s = String(raw ?? '').trim().toLowerCase().replace(/[\s_.,](?=\d{3}\b)/g, '')
  const m = s.match(/^(\d+(?:\.\d+)?)\s*(k|m|%)?$/)
  if (!m) return null
  const n = Number(m[1])
  if (m[2] === '%') return n > 0 && n <= 100 ? { percent: n } : null
  const tokens = Math.round(n * (m[2] === 'k' ? 1_000 : m[2] === 'm' ? 1_000_000 : 1))
  return tokens >= 1_000 ? { tokens } : null
}

function thresholdTokens(t: Threshold, window: number): number {
  return 'tokens' in t ? t.tokens : Math.round((window * t.percent) / 100)
}

function fmtThreshold(t: Threshold): string {
  return 'tokens' in t ? fmtTokens(t.tokens) : fmtPercent(t.percent)
}

function pauseAt(kind: PauseKind): number {
  return settings?.pauseAt?.[kind] ?? configPauseAt[kind]
}

// A subagent's own threshold where it has one, else the common one.
function pauseAtFor(kind: PauseKind, agent?: string): number {
  return (agent && kind !== 'model' ? agentPauseAt.get(agent)?.[kind] : undefined) ?? pauseAt(kind)
}

// Whether a limit is the weekly limit of this model's own: its kind names the model
// ("seven_day_scoped:Fable"), and the model's id holds that name ("claude-fable-5-2").
function isLimitOfModel(kind: string, model: string | null): boolean {
  return kind.startsWith(SCOPED) && !!model && model.toLowerCase().includes(kind.slice(SCOPED.length).toLowerCase())
}

// The model the session runs on, for its own weekly limit; null where the host names none.
async function sessionModel($: EngineInterface): Promise<string | null> {
  const m = await safe(() => $.session.model())
  return typeof m === 'string' && m ? m : null
}

// kind: the limit as the readings name it; pause: which threshold it passed.
type PastMark = { kind: string; pause: PauseKind; percent: number; mark: number; own: boolean; resetsAt: number | null }

// The limits past the pause mark for this agent: its threshold when passed, else the
// built-in safety net. A reading from before its window's reset counts as below. A
// model's own weekly limit counts for the main agent only, and only the one of the model
// the session runs on (`model`): another model's limit does not hold this session back.
function pastMarks(
  rateLimits: readonly { kind: string; percentUsed: number; resetsAt?: string }[],
  now: number,
  agent?: string,
  model: string | null = null,
): PastMark[] {
  const out: PastMark[] = []
  for (const r of rateLimits) {
    const pause: PauseKind | null = isLimitKind(r.kind) ? r.kind : !agent && isLimitOfModel(r.kind, model) ? 'model' : null
    if (!pause || readingIsStale(r, now)) continue
    const p = pauseAtFor(pause, agent)
    const own = p > 0 && r.percentUsed >= p
    if (!own && r.percentUsed < FALLBACK_PAUSE_AT[pause]) continue
    out.push({
      kind: r.kind,
      pause,
      percent: r.percentUsed,
      mark: own ? p : FALLBACK_PAUSE_AT[pause],
      own,
      resetsAt: r.resetsAt ? Date.parse(r.resetsAt) : null,
    })
  }
  return out
}

// "5h=70 7d=off" -> { five_hour: 70, seven_day: 0 }; null when nothing in it is valid.
function parseAgentLimits(raw: string): Partial<Record<LimitKind, number>> | null {
  const out: Partial<Record<LimitKind, number>> = {}
  for (const m of raw.matchAll(/(5h|7d)\s*[=:]\s*(off|\d+(?:\.\d+)?)\s*%?/gi)) {
    const n = m[2]!.toLowerCase() === 'off' ? 0 : Number(m[2])
    if (n > 100) continue
    out[m[1]!.toLowerCase() === '5h' ? 'five_hour' : 'seven_day'] = n
  }
  return Object.keys(out).length > 0 ? out : null
}

function describeAgentLimits(own: Partial<Record<LimitKind, number>>): string {
  return (['five_hour', 'seven_day'] as const)
    .filter(k => own[k] !== undefined)
    .map(k => `${limitName(k)} ${own[k]! > 0 ? fmtPercent(own[k]!) : 'off (safety net only)'}`)
    .join(', ')
}

type WaitNext = { signal: AbortSignal; budget?: { remainingMs: number } }

// One step of a subagent's wait in a process: `sleep`, on Windows `ping` (no `sleep` is
// on its PATH by default). The first that works is kept; false where none does.
async function sleepStep($: EngineInterface): Promise<boolean> {
  const seconds = WAIT_STEP_MS / 1000
  const tries =
    sleeper !== undefined
      ? sleeper ? [sleeper] : []
      : [['sleep', String(seconds)], ...((await safe(() => $.env.get('OS'))) === 'Windows_NT' ? [['ping', '-n', String(seconds + 1), '127.0.0.1']] : [])]
  for (const argv of tries) {
    const before = await $.clock.now()
    const r = await safe(() => $.process.run(argv, { timeoutMs: WAIT_STEP_MS + 10_000 }))
    if (r?.exitCode === 0 && (await $.clock.now()) - before >= WAIT_STEP_MS / 2) {
      sleeper = argv
      return true
    }
  }
  if (sleeper === undefined) sleeper = null
  return false
}

// Waits until done() says so, in steps of WAIT_STEP_MS: 'met', 'aborted', or 'budget'
// once the hook's own budget runs low – the wait ends rather than overrun it. A hook's
// budget stops while one of its $ calls is in flight but runs on through $.clock.sleep,
// so the step is a process; $.clock.sleep only where none runs (then the budget lasts a
// few steps). done() must not wait for a server reading: the ticker takes them.
async function waitUntil($: EngineInterface, next: WaitNext, done: () => Promise<boolean>): Promise<'met' | 'aborted' | 'budget'> {
  waitingAgents += 1
  try {
    while (!(await done())) {
      if (next.signal.aborted) return 'aborted'
      if ((next.budget?.remainingMs ?? Number.POSITIVE_INFINITY) < WAIT_BUDGET_MARGIN_MS) return 'budget'
      if (!(await sleepStep($))) {
        try {
          await $.clock.sleep(WAIT_STEP_MS, { signal: next.signal })
        } catch {
          return 'aborted'
        }
      }
    }
    return 'met'
  } finally {
    waitingAgents -= 1
  }
}

// A reading whose window has reset since it was taken: rate limits come with the
// responses, so while the model pauses the last reading stays the one before the reset.
function readingIsStale(r: { resetsAt?: string }, now: number): boolean {
  return r.resetsAt !== undefined && Date.parse(r.resetsAt) <= now
}

function describeSettings(): string {
  const ct = compactThresholdSetting()
  const parsed = parseThreshold(ct)
  const isDefault = settings?.compactThreshold === undefined && ct === DEFAULT_COMPACT_THRESHOLD
  const compact =
    ct === 'off' ? 'off (declined)' : parsed ? `${fmtThreshold(parsed)}${isDefault ? ' (default)' : ''}` : 'not set (blocks remind you to ask)'
  const pause = (k: PauseKind) => (pauseAt(k) > 0 ? fmtPercent(pauseAt(k)) : 'off')
  const lines = [
    'CTM settings:',
    `- intervalMinutes: ${intervalMinutes()} (work and idle updates)`,
    `- compactThreshold: ${compact}`,
    `- fiveHourPauseAt: ${pause('five_hour')}`,
    `- sevenDayPauseAt: ${pause('seven_day')}`,
    `- modelPauseAt: ${pause('model')} (the weekly limit of the model you run on, where the account has one)`,
    `- fallbackModel: ${
      fallbackModelSetting() === 'off'
        ? 'off (past that limit the blocks ask you to switch or pause)'
        : `${fallbackModelSetting()}${settings?.fallbackModel === undefined && fallbackModelSetting() === DEFAULT_FALLBACK_MODEL ? ' (default)' : ''} – past that limit CTM switches the session to it at the end of the turn, and back once the limit has room again`
    }`,
    ...(fallback ? [`- model fallback now: on ${fallback.to} instead of ${fallback.from} (the ${limitName(fallback.kind)})`] : []),
    `- briefing: ${
      composed
        ? 'in the system prompt'
        : stepped
          ? 'in the blocks – prompt.compose does not reach CTM here (an organization manages Claude Code; an administrator can make CTM one of its own plugins)'
          : 'not known yet (no model request so far)'
    }`,
  ]
  if (agentPauseAt.size > 0) {
    lines.push(
      `- subagents' own pause thresholds: ${[...agentPauseAt].map(([a, own]) => `${a}: ${describeAgentLimits(own)}`).join('; ')}`,
    )
  }
  if (watches.size > 0) {
    lines.push(
      `- limit wake-ups armed: ${[...watches.values()].map(w => `${limitName(w.kind)} below ${fmtPercent(w.below)}`).join(', ')}`,
    )
  }
  return lines.join('\n')
}

type SettingsChange = {
  intervalMinutes?: unknown
  compactThreshold?: unknown
  fiveHourPauseAt?: unknown
  sevenDayPauseAt?: unknown
  modelPauseAt?: unknown
  fallbackModel?: unknown
}

// Applies what is given (null = back to the default); returns an error or null.
async function changeSettings($: EngineInterface, change: SettingsChange): Promise<string | null> {
  const next: Settings = { ...(await ensureSettings($)), pauseAt: { ...(settings?.pauseAt ?? {}) } }

  if (change.intervalMinutes === null) delete next.intervalMinutes
  else if (change.intervalMinutes !== undefined) {
    const n = Number(change.intervalMinutes)
    if (!Number.isFinite(n) || n < 1) return `intervalMinutes must be a number from 1 to ${MAX_INTERVAL_MINUTES}.`
    next.intervalMinutes = clampInterval(n)
  }

  if (change.compactThreshold === null || change.compactThreshold === 'default') delete next.compactThreshold
  else if (change.compactThreshold !== undefined) {
    const raw = String(change.compactThreshold).trim().toLowerCase()
    if (raw === 'off') next.compactThreshold = 'off'
    else {
      const t = parseThreshold(raw)
      if (!t) return 'compactThreshold must be tokens (e.g. 300k or 300000), a percent of the window (e.g. 30%), "off" or null.'
      next.compactThreshold = fmtThreshold(t)
    }
  }

  for (const [key, kind] of [
    ['fiveHourPauseAt', 'five_hour'],
    ['sevenDayPauseAt', 'seven_day'],
    ['modelPauseAt', 'model'],
  ] as const) {
    const v = change[key]
    if (v === null || v === 'default') delete next.pauseAt![kind]
    else if (v !== undefined) {
      const n = v === 'off' ? 0 : Number(String(v).replace('%', ''))
      if (!Number.isFinite(n) || n < 0 || n > 100) return `${key} must be a percent from 1 to 100, "off" (0) or null.`
      next.pauseAt![kind] = n
    }
  }
  if (Object.keys(next.pauseAt!).length === 0) delete next.pauseAt

  if (change.fallbackModel === null || change.fallbackModel === 'default') delete next.fallbackModel
  else if (change.fallbackModel !== undefined) {
    const raw = String(change.fallbackModel).trim()
    const off = ['off', 'aus', 'none', ''].includes(raw.toLowerCase())
    if (!off && !isModelName(raw)) return `fallbackModel must be a model alias or full model ID (see ${T_MODELS}), "off" or null.`
    next.fallbackModel = off ? 'off' : raw
  }

  await saveSettings($, next)
  return null
}

// Right after a change: the settings plus the current block, so a threshold that is
// already passed shows at once (as a ⚑ line), not only with the next block.
async function settingsAnswer($: EngineInterface, changed: boolean): Promise<string> {
  const block = await report($, changed ? 'settings changed' : 'settings')
  const passed = block.split('\n').filter(l => l.startsWith('⚑') && !l.includes('No compact threshold set'))
  const head = passed.length > 0 && changed
    ? 'Saved. ATTENTION: a threshold you just set is already passed – see the ⚑ lines below and act on them.'
    : changed
      ? 'Saved. No threshold is passed right now.'
      : ''
  return [head, describeSettings(), '', block].filter((x, i) => i > 0 || x).join('\n')
}

// A notice for the person; must never get in the way of the actual work.
function toast($: EngineInterface, text: string): void {
  void Promise.resolve()
    .then(() => $.ui.toast(text))
    .catch(() => undefined)
}

function fmtTokens(n: number): string {
  const abs = Math.abs(n)
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (abs >= 10_000) return `${Math.round(n / 1000)}k`
  if (abs >= 1_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`
  return String(n)
}

function fmtSigned(n: number, fmt: (n: number) => string): string {
  return n > 0 ? `+${fmt(n)}` : n < 0 ? `-${fmt(-n)}` : '±0'
}

// 4 h 37 min, 5 d 17 h, 50 min, <1 min
function fmtDuration(ms: number): string {
  const m = Math.round(Math.abs(ms) / MINUTE)
  if (m < 1) return '<1 min'
  if (m < 60) return `${m} min`
  const h = Math.floor(m / 60)
  return h < 48 ? `${h} h ${m % 60} min` : `${Math.floor(h / 24)} d ${h % 24} h`
}

function fmtIn(ms: number): string {
  return ms <= 0 ? 'now' : `in ${fmtDuration(ms)}`
}

// Span between two shown clock times. Both are cut to the minute first, the way
// they are printed, so "06:43 … 06:46" always reads "3 min" and never "4 min".
function fmtSpan(from: number, to: number): string {
  return fmtDuration((Math.floor(to / MINUTE) - Math.floor(from / MINUTE)) * MINUTE)
}

function fmtPercent(n: number): string {
  return `${Math.round(n * 10) / 10}%`
}

// One time zone everywhere. Order: userConfig `timeZone`, the TZ variable,
// /etc/localtime or /etc/timezone (Linux, macOS, containers), the system's Intl
// zone, else UTC. Resolved once per load of the mod.
function isValidTimeZone(tz: string): boolean {
  if (!tz) return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
    return true
  } catch {
    return false
  }
}

async function safe<T>(fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fn()
  } catch {
    return undefined
  }
}

async function ensureTimeZone($: EngineInterface): Promise<string> {
  if (timeZone !== null) return timeZone
  const candidates: (string | undefined)[] = [configuredTimeZone]
  candidates.push((await safe(() => $.env.get('TZ')))?.replace(/^:/, ''))
  const localtime = await safe(() => $.fs.stat('/etc/localtime', { resolve: true }))
  candidates.push(localtime?.realPath?.match(/zoneinfo\/(.+)$/)?.[1])
  candidates.push((await safe(() => $.fs.read('/etc/timezone')))?.trim())
  try {
    candidates.push(Intl.DateTimeFormat().resolvedOptions().timeZone)
  } catch {
    // no system zone from Intl
  }
  timeZone = candidates.map(c => c?.trim() ?? '').find(isValidTimeZone) ?? 'UTC'
  return timeZone
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

type LocalTime = { date: string; year: string; monthDay: string; time: string; weekday: string; offset: string }

function localTime(ms: number): LocalTime {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timeZone ?? 'UTC',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'longOffset',
  }).formatToParts(new Date(ms))
  const get = (type: string) => parts.find(p => p.type === type)?.value ?? '??'
  const year = get('year')
  const monthDay = `${get('month')}-${get('day')}`
  return {
    date: `${year}-${monthDay}`,
    year,
    monthDay,
    time: `${get('hour')}:${get('minute')}`,
    weekday: WEEKDAYS[new Date(Date.UTC(+year, +get('month') - 1, +get('day'))).getUTCDay()] ?? '???',
    offset: get('timeZoneName').replace(/^GMT$/, 'GMT+00:00').replace(/^GMT/, 'UTC'),
  }
}

// The header's full stamp: Thu 2026-10-08 08:22 Europe/Berlin (UTC+02:00)
function fmtStamp(ms: number): string {
  const t = localTime(ms)
  return `${t.weekday} ${t.date} ${t.time} ${timeZone ?? 'UTC'} (${t.offset})`
}

// Any other time, relative to the header's: 13:00 the same day, "Wed 10-14 02:00" on
// another, with the year when that differs, and with the offset when it differs (DST).
function fmtClock(ms: number, ref: number): string {
  const t = localTime(ms)
  const r = localTime(ref)
  let s = t.date === r.date ? t.time : `${t.weekday} ${t.year === r.year ? t.monthDay : t.date} ${t.time}`
  if (t.offset !== r.offset) s += ` (${t.offset})`
  return s
}

const LIMIT_NAMES: Record<string, string> = {
  five_hour: '5-hour limit',
  seven_day: '7-day limit',
  spend_limit: 'Spend limit',
}

function limitName(kind: string): string {
  if (kind.startsWith(SCOPED)) return `7-day ${kind.slice(SCOPED.length)} limit`
  return LIMIT_NAMES[kind] ?? kind
}

// ---------------------------------------------------------------- Deltas

// Every figure carries one delta against the previous report the same recipient got:
// the context in tokens, each limit in points. Nothing is compared across more than
// that one window.
function limitDelta(before: LimitReading | undefined, now: LimitReading, at: number): string | null {
  if (!before) return null
  const resetBetween =
    before.resetsAt !== null &&
    now.resetsAt !== null &&
    Math.abs(Date.parse(now.resetsAt) - Date.parse(before.resetsAt)) > MINUTE &&
    Date.parse(before.resetsAt) <= at
  if (resetBetween) {
    return `Δ window reset at ${fmtClock(Date.parse(before.resetsAt as string), at)} (was ${fmtPercent(before.percent)})`
  }
  const points = Math.round((now.percent - before.percent) * 10) / 10
  return points === 0 ? 'Δ ±0' : `Δ ${fmtSigned(points, String)} pt${Math.abs(points) === 1 ? '' : 's'}`
}

// "at 13:00" the same day, "Wed 10-14 at 02:00" on another
function fmtAt(ms: number, ref: number): string {
  const s = fmtClock(ms, ref)
  const i = s.lastIndexOf(' ', s.indexOf(':'))
  return i < 0 ? `at ${s}` : `${s.slice(0, i)} at ${s.slice(i + 1)}`
}

// ---------------------------------------------------------------- Server readings

// The host fills $.session.usage().rateLimits only from the headers of model responses:
// while the session is idle that reading stays frozen, usage elsewhere on the account
// stays unseen, and right after /login to another account it is the old account's. So
// the limits come from a second, short-lived `claude` asked for the account's usage
// meter – the SDK's get_usage request, the fetch /usage does. It sends nothing to a
// model and costs no tokens (about 3 s). The endpoint answers 429 when asked too often:
// a reading is taken only once the newest one at hand is USAGE_GAP_MS old, and a failure
// backs off. Whichever is newer counts, the server's reading or the host's own.
//
// A hook never waits for a reading another hook or the ticker started: only the hook's
// own $ calls stop its budget clock, so waiting on someone else's child process spends
// the budget, and a hook still running 5 s past it counts toward a runaway – two in a row
// and the engine replaces the hooks worker, whose fresh copy of the module has lost every
// armed wake-up that lived only in its variables. So the
// ticker (no budget) takes the readings anything waits on; a hook takes one itself only
// for a block the person or the model asked for, and only when none is in flight.

// The engine's global config (~/.claude.json), found as the engine finds it: an older
// install's <$CLAUDE_CONFIG_DIR or ~/.claude>/.config.json while that holds anything,
// else $CLAUDE_CONFIG_DIR/.claude.json or the home folder's (os.homedir(): USERPROFILE
// on Windows, also where a shell sets HOME) – .claude-custom-oauth.json with a custom
// OAuth URL.
async function configFile($: EngineInterface): Promise<string | null> {
  if (configPath !== undefined) return configPath
  const home = await safe(() => $.env.get('HOME'))
  const profile = await safe(() => $.env.get('USERPROFILE'))
  const isWindows = (await safe(() => $.env.get('OS'))) === 'Windows_NT'
  const homeDir = (isWindows ? profile || home : home || profile)?.replace(/[\\/]+$/, '')
  const configDir = (await safe(() => $.env.get('CLAUDE_CONFIG_DIR')))?.replace(/[\\/]+$/, '')
  const suffix = (await safe(() => $.env.get('CLAUDE_CODE_CUSTOM_OAUTH_URL'))) ? '-custom-oauth' : ''
  const dir = configDir || homeDir
  const current = dir ? `${dir}/.claude${suffix}.json` : null
  const legacyDir = configDir || (homeDir ? `${homeDir}/.claude` : null)
  const legacy = legacyDir ? `${legacyDir}/.config.json` : null
  const st = legacy ? await safe(() => $.fs.stat(legacy)) : undefined
  const isLegacy = st?.kind === 'file' && (st.size > 0 || !current || !(await safe(() => $.fs.stat(current))))
  configPath = isLegacy ? legacy : current
  return configPath
}

// The engine's global config, parsed; null where it cannot be read (missing, over
// $.fs.read's 4 MiB, not JSON).
async function readConfig($: EngineInterface): Promise<Record<string, any> | null> {
  const path = await configFile($)
  if (!path) return null
  const text = await safe(() => $.fs.read(path))
  try {
    const config = typeof text === 'string' ? JSON.parse(text) : null
    return config && typeof config === 'object' ? config : null
  } catch {
    return null
  }
}

// The person's own settings file (the source `user`): <$CLAUDE_CONFIG_DIR or ~/.claude>/settings.json.
async function userSettingsFile($: EngineInterface): Promise<string | null> {
  const home = await safe(() => $.env.get('HOME'))
  const profile = await safe(() => $.env.get('USERPROFILE'))
  const isWindows = (await safe(() => $.env.get('OS'))) === 'Windows_NT'
  const homeDir = (isWindows ? profile || home : home || profile)?.replace(/[\\/]+$/, '')
  const configDir = (await safe(() => $.env.get('CLAUDE_CONFIG_DIR')))?.replace(/[\\/]+$/, '')
  const dir = configDir || (homeDir ? `${homeDir}/.claude` : null)
  return dir ? `${dir}/settings.json` : null
}

async function readJsonObject($: EngineInterface, path: string): Promise<Record<string, unknown> | null> {
  const text = await safe(() => $.fs.read(path))
  try {
    const value = typeof text === 'string' ? JSON.parse(text) : null
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch {
    return null
  }
}

// A default of the person's while CTM's commands run, as the store keeps it for every
// session of the machine (key: STORE_DEFAULT + the settings key): the value the settings
// file held before the first of those commands started (has: the key was there), and who
// runs one now – a holder each, with the time of its last beat (ms).
type HeldDefault = { has: boolean; was?: unknown; holders: Record<string, number> }
type UserDefault = { has: boolean; was: unknown }

function asHeldDefault(value: unknown): HeldDefault | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const v = value as Record<string, unknown>
  const holders = v.holders
  if (typeof v.has !== 'boolean' || !holders || typeof holders !== 'object' || Array.isArray(holders)) return null
  const beats: Record<string, number> = {}
  for (const [id, at] of Object.entries(holders)) if (typeof at === 'number' && Number.isFinite(at)) beats[id] = at
  return { has: v.has, ...(v.has ? { was: v.was } : {}), holders: beats }
}

// The holders whose last beat is fresh: one that crashed, or whose hooks worker was
// replaced mid-command, falls out after DEFAULT_HOLD_MS.
function liveHolders(held: HeldDefault | null, now: number, without?: string): Record<string, number> {
  const live: Record<string, number> = {}
  for (const [id, at] of Object.entries(held?.holders ?? {})) if (id !== without && now - at < DEFAULT_HOLD_MS) live[id] = at
  return live
}

let defaultHolds = 0

// Joins the sessions whose command may save `key` in the person's settings file, and
// answers the person's own default: while another session holds it, the one that session
// read – the file may show what its /model just saved, which is not the person's choice –
// else the file's, read between the store's read and a write that lands only if nobody
// joined or left meanwhile. isHeld: this session is a holder now (releaseDefault ends it).
// null: the store cannot be used or the file cannot be read; the caller reads the file alone.
async function holdDefault(
  $: EngineInterface,
  path: string,
  key: string,
  me: string,
): Promise<{ value: UserDefault; isHeld: boolean } | null> {
  let theirs: UserDefault | null = null
  for (let i = 0; i < DEFAULT_TRIES; i++) {
    const read = await safe(() => $.store.get(STORE_DEFAULT + key, { isVersioned: true }))
    const now = await safe(() => $.clock.now())
    if (!read || typeof read.version !== 'number' || now === undefined) break
    const held = asHeldDefault(read.value)
    const live = liveHolders(held, now)
    let value: UserDefault
    if (held && Object.keys(live).length > 0) {
      value = { has: held.has, was: held.was }
      theirs = value
    } else {
      const file = await readJsonObject($, path)
      if (!file) return null
      value = { has: key in file, was: file[key] }
    }
    const next: HeldDefault = { has: value.has, ...(value.has ? { was: value.was } : {}), holders: { ...live, [me]: now } }
    const set = await safe(() => $.store.set(STORE_DEFAULT + key, next, { ifVersion: read.version }))
    if (!set) break
    if (set.isSet) return { value, isHeld: true }
  }
  return theirs ? { value: theirs, isHeld: false } : null
}

// A holder's beat while its command runs: the engine can keep /model waiting for minutes
// (queued behind a turn, or at "Switch model?"). Where the entry is gone – the others took
// this holder for dead – it is put back with the value this holder goes by.
async function beatDefault($: EngineInterface, key: string, me: string, value: UserDefault): Promise<void> {
  for (let i = 0; i < DEFAULT_TRIES; i++) {
    const read = await safe(() => $.store.get(STORE_DEFAULT + key, { isVersioned: true }))
    const now = await safe(() => $.clock.now())
    if (!read || typeof read.version !== 'number' || now === undefined) return
    const held = asHeldDefault(read.value) ?? { has: value.has, ...(value.has ? { was: value.was } : {}), holders: {} }
    const next: HeldDefault = { ...held, holders: { ...liveHolders(held, now), [me]: now } }
    const set = await safe(() => $.store.set(STORE_DEFAULT + key, next, { ifVersion: read.version }))
    if (!set || set.isSet) return
  }
}

// Ends this session's hold; the last holder takes the entry away, so the next command
// reads the settings file again – and with it what the person changed since.
async function releaseDefault($: EngineInterface, key: string, me: string): Promise<void> {
  for (let i = 0; i < DEFAULT_TRIES; i++) {
    const read = await safe(() => $.store.get(STORE_DEFAULT + key, { isVersioned: true }))
    const now = await safe(() => $.clock.now())
    if (!read || typeof read.version !== 'number' || now === undefined) return
    const held = asHeldDefault(read.value)
    if (!held || !(me in held.holders)) return
    const others = liveHolders(held, now, me)
    const done =
      Object.keys(others).length > 0
        ? (await safe(() => $.store.set(STORE_DEFAULT + key, { ...held, holders: others }, { ifVersion: read.version })))?.isSet
        : (await safe(() => $.store.delete(STORE_DEFAULT + key, { ifVersion: read.version })))?.isDeleted
    if (done !== false) return
  }
}

// Runs one of the engine's commands that CTM means for this session only and puts back
// what it saved in the person's settings file as their default for new sessions: in an
// interactive session `/model <name>` answers "Set model to … and saved as your default
// for new sessions" and writes `model` there, `/effort` can save the level. Only the keys
// named, only where the command changed them; a file CTM cannot read or parse stays as it is.
// "Before" is the same for every session whose command runs at the same time (holdDefault):
// read alone, a second session would take what the first one's command just saved for the
// person's default and put that back. Where the store cannot be used, the file read before
// the command stands in, as it did before 0.18.4.
async function keepUserDefaults<T>(
  $: EngineInterface,
  keys: readonly string[],
  run: () => Promise<T>,
): Promise<{ result: T; restored: { key: string; was: unknown }[] }> {
  const path = await userSettingsFile($)
  if (!path) return { result: await run(), restored: [] }
  const me = `${(await safe(() => $.session.id())) ?? ''}:${(await safe(() => $.clock.now())) ?? 0}:${++defaultHolds}`
  const before = new Map<string, UserDefault>()
  const held: string[] = []
  for (const key of keys) {
    const hold = await holdDefault($, path, key, me)
    if (!hold) continue
    before.set(key, hold.value)
    if (hold.isHeld) held.push(key)
  }
  if (before.size < keys.length) {
    const file = await readJsonObject($, path)
    for (const key of keys) if (file && !before.has(key)) before.set(key, { has: key in file, was: file[key] })
  }
  let timer: { cancel: () => void } | null = null
  let isRunning = true
  const beat = async (): Promise<void> => {
    timer = null
    for (const key of held) if (isRunning) await beatDefault($, key, me, before.get(key) as UserDefault)
    if (isRunning) timer = $.clock.after(DEFAULT_BEAT_MS, () => void beat())
  }
  if (held.length > 0) timer = $.clock.after(DEFAULT_BEAT_MS, () => void beat())
  try {
    const result = await run()
    const after = before.size > 0 ? await readJsonObject($, path) : null
    if (!after) return { result, restored: [] }
    const changed = keys.filter(key => {
      const b = before.get(key)
      return b !== undefined && JSON.stringify(after[key]) !== (b.has ? JSON.stringify(b.was) : undefined)
    })
    if (changed.length === 0) return { result, restored: [] }
    const kept: Record<string, unknown> = { ...after }
    for (const key of changed) {
      const b = before.get(key) as UserDefault
      if (b.has) kept[key] = b.was
      else delete kept[key]
    }
    try {
      await $.fs.write(path, `${JSON.stringify(kept, null, 2)}\n`)
    } catch {
      return { result, restored: [] }
    }
    return { result, restored: changed.map(key => ({ key, was: (before.get(key) as UserDefault).has ? (before.get(key) as UserDefault).was : undefined })) }
  } finally {
    isRunning = false
    ;(timer as { cancel: () => void } | null)?.cancel()
    for (const key of held) await releaseDefault($, key, me)
  }
}

function keptDefaultsNote(restored: { key: string; was: unknown }[]): string {
  if (restored.length === 0) return ''
  const list = restored.map(r => (r.was === undefined ? `${r.key}: none, removed again` : `${r.key}: ${JSON.stringify(r.was)}`)).join(', ')
  return ` The engine also saved it as the default for new sessions; CTM put the previous default back (${list}).`
}

// The signed-in account, as ~/.claude.json names it; null where it cannot be read
// (no claude.ai login, or the file cannot be read).
async function readAccount($: EngineInterface): Promise<string | null> {
  const id = (await readConfig($))?.oauthAccount?.accountUuid
  return typeof id === 'string' && id ? id : null
}

// Whether the session itself runs on the API key in the environment, which the host
// picks this way: -p and the SDK take it as it is (not under VS Code), a session with a
// person at the prompt only once they let it – ~/.claude.json keeps the last 20
// characters of each key they did. undefined where that cannot be read.
async function sessionUsesKey($: EngineInterface, key: string): Promise<boolean | undefined> {
  if (!interactive && (await safe(() => $.env.get('CLAUDE_CODE_ENTRYPOINT'))) !== 'claude-vscode') return true
  const config = await readConfig($)
  if (!config) return undefined
  const approved = config.customApiKeyResponses?.approved
  return Array.isArray(approved) && approved.includes(key.trim().slice(-20))
}

// True when the account changed since the last look (a /login to another one): the
// host's own reading and every delta then belong to the old account. A look that reads
// no account keeps the one known: an unreadable file is no switch.
async function checkAccount($: EngineInterface): Promise<boolean> {
  const now = await readAccount($)
  if (now === null) return false
  const before = account
  account = now
  if (before === undefined || before === null || before === now) return false
  accountSwitchedAt = await $.clock.now()
  usageFailures = 0
  usageBackoffUntil = 0
  for (const [k, p] of previousReport) previousReport.set(k, { ...p, limits: {} })
  return true
}

// Whether the host's own reading is the account's since the last switch once the response
// to a request sent at `sentAt` came: the request went out after the switch, and none
// sent before it came back since or is still out – its headers, under the old account,
// would put that one's numbers back.
function isNewAccount(sentAt: number): boolean {
  if (sentAt < accountSwitchedAt || sentAt < oldStepBackAt) return false
  for (const s of stepsOut.values()) if (s < accountSwitchedAt) return false
  return true
}

// An ISO time or epoch seconds / milliseconds -> ms; null when it is none.
function parseTime(v: unknown): number | null {
  const ms = typeof v === 'number' ? (v < 1e12 ? v * 1000 : v) : typeof v === 'string' ? Date.parse(v) : Number.NaN
  return Number.isFinite(ms) ? ms : null
}

// Why the server is not read in this session at all, or null: nothing here changes while
// the process runs.
// - The usage meter is traffic Claude Code counts as nonessential. Where the person turned
//   that off, the child would read it only with the setting undone, and send everything
//   else nonessential with it.
// - An apiKeyHelper in the settings: the session runs on its key, not on the claude.ai
//   login, which the child – reading no settings – would read the limits of. The engine
//   counts the helper everywhere but in the desktop app, a local agent and a remote
//   session, where the host's login wins – unless the host hands in auth of its own (the
//   3p desktop app, CLAUDE_CODE_HOST_AUTH_ENV_VAR) without managing the provider.
async function serverOff($: EngineInterface): Promise<string | null> {
  if (await safe(() => $.env.get('CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC'))) {
    return 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC is set, and the usage meter is nonessential traffic'
  }
  if (!(await safe(() => $.settings.read({ key: 'apiKeyHelper' })))) return null
  const entrypoint = (await safe(() => $.env.get('CLAUDE_CODE_ENTRYPOINT'))) ?? ''
  const hosted = !!(await safe(() => $.env.get('CLAUDE_CODE_REMOTE'))) || ['claude-desktop', 'claude-desktop-3p', 'local-agent'].includes(entrypoint)
  const helperCounts =
    !hosted ||
    ((!!(await safe(() => $.env.get('CLAUDE_CODE_HOST_AUTH_ENV_VAR'))) || entrypoint === 'claude-desktop-3p') &&
      !(await safe(() => $.env.get('CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST'))))
  return helperCounts ? 'the session runs on an apiKeyHelper, which has no rate limits to read' : null
}

type UsageAnswer = { limits: ServerLimit[] } | { error: string; final?: boolean }

async function fetchUsage($: EngineInterface): Promise<UsageAnswer> {
  const exe = (await safe(() => $.env.get('CLAUDE_CODE_EXECPATH'))) || 'claude'
  // -p would take a key from the environment over the claude.ai login the session runs
  // on, and answer that there are no rate limits.
  const key = (await safe(() => $.env.get('ANTHROPIC_API_KEY')))?.trim()
  const usesKey = key ? await sessionUsesKey($, key) : true
  if (usesKey === undefined) {
    return { error: 'the global config cannot be read, so it is not known whether the session runs on ANTHROPIC_API_KEY' }
  }
  const dropKey = !usesKey
  try {
    const r = await $.process.run(
      [
        exe,
        '-p',
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--verbose',
        '--no-session-persistence',
        '--strict-mcp-config',
        '--setting-sources', // no settings: no plugins or hooks of the user's or the project's (no second CTM)
        '',
      ],
      {
        stdin: `${JSON.stringify({ type: 'control_request', request_id: 'ctm', request: { subtype: 'get_usage', skip_behaviors: true } })}\n`,
        env: dropKey ? { ANTHROPIC_API_KEY: '' } : {},
        timeoutMs: USAGE_TIMEOUT_MS,
      },
    )
    refusedBy(r)
    const answer = parseUsage(r.stdout, await $.clock.now())
    if ('error' in answer && answer.error === 'no answer' && r.exitCode !== 0) {
      const why = r.stderr.trim().split('\n')[0]?.slice(0, 200)
      return { error: `the second claude exited with ${r.exitCode}${why ? `: ${why}` : ''}` }
    }
    return answer
  } catch (err) {
    return { error: errorText(err) }
  }
}

// control_response.response.response.rate_limits.five_hour|seven_day = { utilization,
// resets_at }. An answer from the engine's cache (its fetch failed, e.g. 429) has no
// rate_limits.limits[], and seven_day_breakdown.as_of is the server time of the body:
// both are checked, or old numbers would pass as fresh. rate_limits_available false is
// a login without rate limits; rate_limits null beside it true is a fetch that failed
// with nothing cached (429, network) – worth another try after the usual back-off.
function parseUsage(stdout: string, now: number): UsageAnswer {
  for (const line of stdout.split('\n')) {
    if (!line.includes('"control_response"')) continue
    let res: Record<string, any> | undefined
    try {
      res = JSON.parse(line)?.response
    } catch {
      continue // not the line we are after
    }
    if (res?.subtype === 'error') return { error: String(res.error ?? 'the request failed') }
    const body = res?.response
    if (!body || typeof body !== 'object') continue
    const rl = body.rate_limits
    if (body.rate_limits_available === false) return { error: 'this login has no rate limits to read', final: true }
    if (!rl || typeof rl !== 'object') return { error: 'the server was not reached (or answered 429), and nothing was cached' }
    const asOf = parseTime(rl.seven_day_breakdown?.as_of)
    if (!Array.isArray(rl.limits) || (asOf !== null && now - asOf > USAGE_MAX_AGE_MS)) {
      return { error: 'only a cached answer – the server was not reached (or answered 429)' }
    }
    const limits: ServerLimit[] = []
    for (const kind of ['five_hour', 'seven_day'] as const) {
      const x = rl[kind]
      if (!x || typeof x.utilization !== 'number' || !Number.isFinite(x.utilization)) continue
      const reset = parseTime(x.resets_at)
      limits.push({ kind, percentUsed: x.utilization, ...(reset !== null ? { resetsAt: new Date(reset).toISOString() } : {}) })
    }
    if (limits.length === 0) return { error: 'the answer holds no 5-hour or 7-day limit' }
    return { limits: [...limits, ...scopedLimits(rl)] }
  }
  return { error: 'no answer' }
}

// The weekly limits that count one model only (e.g. Fable), each beside the 7-day limit
// with a percentage of its own: rate_limits.limits[] names them as { kind: 'weekly_scoped',
// percent, resets_at, scope: { model: { display_name } } }, rate_limits.model_scoped[] as
// { display_name, utilization, resets_at } – read where limits[] names none.
function scopedLimits(rl: Record<string, any>): ServerLimit[] {
  const out: ServerLimit[] = []
  const add = (name: unknown, percent: unknown, resetsAt: unknown) => {
    const n = typeof name === 'string' ? name.replace(/\s+/g, ' ').trim().slice(0, 40) : ''
    if (!n || typeof percent !== 'number' || !Number.isFinite(percent) || out.some(l => l.kind === SCOPED + n)) return
    const reset = parseTime(resetsAt)
    out.push({ kind: SCOPED + n, percentUsed: percent, ...(reset !== null ? { resetsAt: new Date(reset).toISOString() } : {}) })
  }
  for (const l of Array.isArray(rl.limits) ? rl.limits : []) {
    if (l?.kind === 'weekly_scoped') add(l.scope?.model?.display_name, l.percent, l.resets_at)
  }
  if (out.length === 0) for (const m of Array.isArray(rl.model_scoped) ? rl.model_scoped : []) add(m?.display_name, m?.utilization, m?.resets_at)
  return out
}

// Takes a server reading unless one was tried too recently or a failure holds it back;
// `demand` (the model asked, or the account changed) waits less. A reading already in
// flight is waited for only with `join` – by the ticker, which has no budget to spend.
// Never throws.
async function refreshLimits($: EngineInterface, { demand = false, join = false } = {}): Promise<void> {
  if (usageFetch) return join ? usageFetch : undefined
  if (usageOff === undefined) usageOff = await serverOff($)
  if (usageOff) return
  const now = await $.clock.now()
  if (now < usageBackoffUntil || now - lastUsageTryAt < (demand ? USAGE_DEMAND_GAP_MS : USAGE_GAP_MS)) return
  lastUsageTryAt = now
  const run = async () => {
    await checkAccount($)
    const forAccount = account ?? null
    const r = await fetchUsage($)
    const at = await $.clock.now()
    if ('limits' in r) {
      // Dated when it was asked for, so the next one is due USAGE_GAP_MS after this one.
      serverReading = { at: now, account: forAccount, limits: r.limits }
      usageFailures = 0
      usageBackoffUntil = 0
      usageError = null
      return
    }
    usageFailures += 1
    usageError = r.error
    usageBackoffUntil = at + (r.final ? USAGE_BACKOFF_MAX_MS : Math.min(USAGE_BACKOFF_MAX_MS, USAGE_BACKOFF_MS * 2 ** (usageFailures - 1)))
  }
  usageFetch = run()
    .catch(() => undefined)
    .finally(() => {
      usageFetch = null
    })
  return usageFetch
}

// For the status tool's refresh: a line on why there is no fresh reading, '' when there is.
async function refreshOnDemand($: EngineInterface): Promise<string> {
  if (usageFetch) return 'No fresh reading yet: one is being taken from the server right now – ask again in a few seconds.'
  const tried = lastUsageTryAt
  const had = serverReading
  await refreshLimits($, { demand: true })
  if (usageOff) return `No reading from the server in this session: ${usageOff}.`
  if (serverReading !== had) return ''
  const now = await $.clock.now()
  if (lastUsageTryAt !== tried) return `No fresh reading from the server: ${usageError ?? 'no answer'}.`
  if (now < usageBackoffUntil) {
    return `No fresh reading from the server: the last attempt failed (${usageError ?? 'no answer'}); next try possible ${fmtIn(usageBackoffUntil - now)}.`
  }
  return `No fresh reading from the server: the last one was asked for ${fmtDuration(now - tried)} ago (at most every ${USAGE_DEMAND_GAP_MS / 1000} s).`
}

// The rate limits to go by, per limit the newest reading: the server's for this account
// when its numbers are newer than the last model response (they may come from a snapshot
// up to USAGE_SNAPSHOT_MS old), else the host's own (which come with every response, so
// while the model works they are the newest); either fills in what the other does not name. After a switch to another account the host's own belong to
// the old one until the next response, so they are left out.
function limitsNow(own: readonly RateLimit[], now: number): RateLimit[] {
  const out: RateLimit[] = accountSwitchedAt > lastResponseAt ? [] : [...own]
  const s = serverReading
  if (!s || s.account !== (account ?? null)) return out
  const newer = s.at - USAGE_SNAPSHOT_MS > lastResponseAt
  const old = now - s.at >= USAGE_GAP_MS // a newer one failed or is held back
  for (const l of s.limits) {
    const i = out.findIndex(x => x.kind === l.kind)
    if (i >= 0 && !newer) continue
    const r: RateLimit = old ? { ...l, asOf: s.at } : { ...l }
    if (i >= 0) out[i] = r
    else out.push(r)
  }
  return out
}

// When the newest reading at hand was taken: the server's for this account, or the last
// response's – unless that one belongs to the account before a switch.
function newestReadingAt(): number {
  const s = serverReading && serverReading.account === (account ?? null) ? serverReading.at : Number.NEGATIVE_INFINITY
  return Math.max(s, accountSwitchedAt > lastResponseAt ? Number.NEGATIVE_INFINITY : lastResponseAt)
}

// Before a block the person or the model asked for (a prompt, status, arming a wake-up):
// a server reading of the hook's own once the newest at hand is USAGE_GAP_MS old –
// never one already in flight.
async function refreshForBlock($: EngineInterface): Promise<void> {
  if (usageFetch || (await $.clock.now()) - newestReadingAt() < USAGE_GAP_MS) return
  await refreshLimits($)
}

// A model's own limit comes with no response, only with a server reading: while the model
// works (a response within SCOPED_GAP_MS) and the account has one, the ticker reads the
// server again once its last reading is SCOPED_GAP_MS old; in between the line says "as of".
function scopedDue(now: number): boolean {
  const s = serverReading
  if (!s || s.account !== (account ?? null) || !s.limits.some(l => l.kind.startsWith(SCOPED))) return false
  return now - lastResponseAt < SCOPED_GAP_MS && now - s.at >= SCOPED_GAP_MS
}

// The ticker's server reading: for what waits on the limits – a wake-up check or an idle
// update about to run, a subagent inside limit_wakeup – once the newest reading at hand
// is USAGE_GAP_MS old. While the model works, every response brings the host's own anyway.
async function refreshWhileWaited($: EngineInterface): Promise<void> {
  const now = await $.clock.now()
  if (scopedDue(now)) return refreshLimits($, { join: true })
  if (waitingAgents === 0 && !watchDue(now) && !idleDue(now)) return
  if (now - newestReadingAt() < USAGE_GAP_MS) return
  await refreshLimits($, { join: true })
}

// ---------------------------------------------------------------- The report

// `recipient` is whoever reads this block ('main' or a subagent's id); deltas are
// measured against the previous report that same recipient got. It takes no server
// reading itself: the callers that may wait for one take it first.
async function report($: EngineInterface, reason: string, recipient = 'main', { noBrief = false } = {}): Promise<string> {
  await ensureTimeZone($)
  await ensureSettings($)
  const now = await $.clock.now()
  const u = await $.session.usage({ breakdown: 'summary' })
  const prev = previousReport.get(recipient)
  const canSwitch = recipient === 'main' && (await switcherPresent($, now))
  const c = u.context
  const threshold = c.breakdown?.autoCompactThreshold
  const brief = recipient === 'main' && !noBrief && briefingDue(c.tokens, prev?.contextTokens)

  const window = prev
    ? `Δ = change since previous report ${fmtAt(prev.at, now)}, ${fmtSpan(prev.at, now)} ago`
    : 'first report, no change (Δ) yet'
  const lines = [`[CTM · ${fmtStamp(now)} · ${reason} · ${window}]`]

  // Context
  let ctx = `Context window: ${c.tokens === undefined ? '?' : fmtTokens(c.tokens)} of ${fmtTokens(c.window)} tokens used`
  if (c.percent !== undefined) ctx += ` (${c.percent}%)`
  if (c.tokens !== undefined && prev?.contextTokens != null) {
    ctx += `, Δ ${fmtSigned(c.tokens - prev.contextTokens, fmtTokens)}`
  }
  if (threshold !== undefined) {
    ctx += ` · auto-compact at ${fmtTokens(threshold)}`
    if (c.tokens !== undefined) ctx += ` (${fmtTokens(Math.max(0, threshold - c.tokens))} left)`
  }
  lines.push(ctx)

  // Compact threshold: a reminder past it; while unset, now and then a nudge to ask.
  // Only the main agent can compact, so subagents get neither.
  const notes: string[] = []
  if (recipient === 'main') {
    const setting = compactThresholdSetting()
    const t = parseThreshold(setting)
    if (t && c.tokens !== undefined && c.tokens >= thresholdTokens(t, c.window)) {
      notes.push(
        `Compact threshold passed (${fmtTokens(c.tokens)} ≥ ${fmtThreshold(t)}): if your task allows it, compact at the ` +
          `next clean point (${T_RESET}) – a smaller context keeps the 5-hour and 7-day limits from growing needlessly. ` +
          'Do not break off critical work for it.',
      )
    } else if (!t && setting !== 'off' && now - lastNagAt >= NAG_EVERY_MS) {
      lastNagAt = now
      notes.push(
        `No compact threshold set. When it fits, ask the user whether to set one (e.g. 300k tokens or 30% of the window) ` +
          `and save it with ${T_SETTINGS} – or compactThreshold "off" if they do not want one.`,
      )
    }
  }

  // Rate limits
  const limits: Record<string, LimitReading> = {}
  const marks: string[] = []
  const rateLimits = limitsNow(u.rateLimits, now)
  if (rateLimits.length > 0) {
    for (const r of rateLimits) {
      const reading = { percent: r.percentUsed, resetsAt: r.resetsAt ?? null }
      limits[r.kind] = reading
      const stale = readingIsStale(r, now)
      let line = `${limitName(r.kind)}: ${fmtPercent(r.percentUsed)} used`
      const d = prev ? limitDelta(prev.limits[r.kind], reading, now) : null
      if (d) line += `, ${d}`
      if (r.resetsAt) {
        const at = Date.parse(r.resetsAt)
        line += stale
          ? ` · window reset ${fmtAt(at, now)} – this reading is from before, it is lower now`
          : ` · resets ${fmtAt(at, now)} (in ${fmtSpan(now, at)})`
      }
      if (r.asOf !== undefined) line += ` · as of ${fmtClock(r.asOf, now)}`
      lines.push(line)
    }
    const agent = recipient === 'main' ? undefined : recipient
    const hasScoped = !agent && rateLimits.some(r => r.kind.startsWith(SCOPED))
    const model = hasScoped ? await sessionModel($) : null
    for (const p of pastMarks(rateLimits, now, agent, model)) {
      notes.push(pauseNote(p, now, agent, canSwitch, p.pause === 'model' && model ? fallbackTarget(model, now) : null))
      marks.push(p.kind)
    }
  } else if (accountSwitchedAt > lastResponseAt) {
    lines.push(
      'Rate limits: account switched – no reading for the new account yet (it comes with the server reading or the ' +
        'first response to a request sent after the switch, once none from before it is out)',
    )
  } else {
    lines.push('Rate limits: not reported (not signed in with a subscription, or no response yet)')
  }
  for (const w of recipient === 'main' ? watches.values() : []) {
    if (!notes.some(n => n.startsWith(limitName(w.kind)))) {
      const gone = !rateLimits.some(r => r.kind === w.kind)
      notes.push(
        `Wake-up armed: ${limitName(w.kind)} below ${fmtPercent(w.below)}` +
          (gone && w.resetsAt !== null
            ? ` (no current reading; its window ${w.resetsAt <= now ? 'reset' : 'resets'} ${fmtAt(w.resetsAt, now)}).`
            : '.'),
      )
    }
  }
  if (recipient === 'main' && fallback) {
    lines.push(
      `Model fallback: on ${fallback.to} instead of ${fallback.from} since ${fmtAt(fallback.at, now)} – CTM switches ` +
        `back once the ${limitName(fallback.kind)} is below ${fmtPercent(fallback.mark)} again. Mark your decisions and ` +
        `changes with "${fallbackTag(fallback.to)}" meanwhile.`,
    )
  }
  if (recipient === 'main' && fallbackNote) {
    lines.push(fallbackNote)
    fallbackNote = null
  }
  for (const n of notes) lines.push(`⚑ ${n}`)

  if (idle) {
    lines.push(
      `Idle updates: on${idle.until === null ? '' : ` until ${fmtClock(idle.until, now)}`} ` +
        `(turn off with ${T_IDLE} enabled=false)`,
    )
  }

  previousReport.set(recipient, { at: now, contextTokens: c.tokens ?? null, limits, marks })
  if (!brief) return lines.join('\n')
  briefed = true
  if (!toldNoCompose) {
    toldNoCompose = true
    toast($, 'CTM: plugins are kept out of the system prompt here (organization-managed Claude Code) – the CTM briefing comes with the blocks instead')
  }
  return [BRIEFING_HEAD, INFO, '', ...lines].join('\n')
}

// Whether the main agent's next block carries the briefing: where a model request went out
// without CTM's prompt.compose hook running, once – and again once the context started
// over (a compaction shrinks it to under half; /clear resets `briefed`).
function briefingPending(): boolean {
  return !composed && stepped && !briefed
}

function briefingDue(tokens: number | undefined, before: number | null | undefined): boolean {
  if (composed || !stepped) return false
  if (briefed && tokens !== undefined && before != null && before >= 20_000 && tokens < before / 2) briefed = false
  return !briefed
}

// A pause mark passed that the recipient's last block did not ask to pause for: the next
// tool result carries a block at once, not only at the interval.
async function newlyPastMark($: EngineInterface, recipient: string, now: number): Promise<boolean> {
  const u = await $.session.usage()
  const told = previousReport.get(recipient)?.marks ?? []
  const limits = limitsNow(u.rateLimits, now)
  const agent = recipient === 'main' ? undefined : recipient
  const model = !agent && limits.some(r => r.kind.startsWith(SCOPED)) ? await sessionModel($) : null
  return pastMarks(limits, now, agent, model).some(p => !told.includes(p.kind))
}

// What a block says past a pause mark – a request, never a hard stop: the main agent
// pauses and arms a wake-up; a subagent cannot end its turn and be woken, so it waits
// inside the wake-up call.
function pauseNote(p: PastMark, now: number, agent?: string, canSwitch = false, fallbackTo: string | null = null): string {
  const name = limitName(p.kind)
  const what = p.own
    ? `your ${agent && p.pause !== 'model' && agentPauseAt.get(agent)?.[p.pause] !== undefined ? 'own ' : ''}pause threshold ${fmtPercent(p.mark)}`
    : `the built-in safety threshold ${fmtPercent(p.mark)} (always active, not configurable – a fallback on top ` +
      'of any pause threshold you set)'
  const resets = p.resetsAt !== null ? ` (the window resets ${fmtAt(p.resetsAt, now)})` : ''
  if (agent) {
    return (
      `${name} at ${fmtPercent(p.percent)} ≥ ${what}: please pause – a request, not a hard stop. First finish ` +
      'anything that must not be left half-done, then at that clean point call ' +
      `${T_WAKEUP} (limit "${p.kind}"): for a subagent it waits inside the call until the limit is back below${resets}, ` +
      'then you carry on.'
    )
  }
  const w = watches.get(p.kind)
  if (w) return `${name} is past ${what}; wake-up armed for below ${fmtPercent(w.below)} – stay paused until then.`
  if (p.pause === 'model') {
    // Only this model runs out: the work can go on with another model, or on another account.
    const model = p.kind.slice(SCOPED.length)
    const elsewhere = canSwitch
      ? ` or on another of the user's accounts whose ${model} limit has room (${T_SWITCHER_ACCOUNTS} shows each account's; ${T_SWITCHER_SWITCH} switches)`
      : ''
    if (fallbackTo) {
      return (
        `${name} at ${fmtPercent(p.percent)} ≥ ${what}: this is the weekly limit of the model you run on${resets}. CTM ` +
        `switches this session to ${fallbackTo} by itself at the end of this turn (automatic fallback). At the next clean ` +
        'point – after anything that must not be left half-done – end your turn; you then get a message and decide ' +
        `whether to carry on with ${fallbackTo} or to wait for this limit. (Only if the user wants this session to stay ` +
        `on its model: fallbackModel "off" in ${T_SETTINGS} stops the switch.)`
      )
    }
    return (
      `${name} at ${fmtPercent(p.percent)} ≥ ${what}: this is the weekly limit of the model you run on${resets} – the other ` +
      `models have their own room. At the next clean point carry on with another model (${T_MODELS} lists them, ${T_SWITCH} ` +
      `switches – not if the user told you to stay on this one)${elsewhere}. If neither is possible, pause: finish ` +
      `anything that must not be left half-done, then call ${T_WAKEUP} (limit "model") and end your turn; you will be ` +
      'woken once it is back below.'
    )
  }
  const instead = canSwitch
    ? ` Before that: ${T_SWITCHER_ACCOUNTS} shows whether another of the user's accounts has room – if one has and ` +
      `you may switch, switch to it (${T_SWITCHER_SWITCH}) at that clean point and carry on instead of pausing.`
    : ''
  return (
    `${name} at ${fmtPercent(p.percent)} ≥ ${what}: please pause your work at the next clean point – first finish ` +
    `anything that must not be left half-done, then call ${T_WAKEUP} (limit "${p.kind}") and end your turn; you ` +
    `will be woken once it is back below${resets}.${instead}`
  )
}

// Whether the account-switcher plugin's tools are listed, looked up at most once a minute.
async function switcherPresent($: EngineInterface, now: number): Promise<boolean> {
  if (switcher && now - switcher.at < SWITCHER_CHECK_MS) return switcher.present
  const tools = await safe(() => $.tool.list())
  switcher = { at: now, present: Boolean(tools?.some(t => t.name === T_SWITCHER_SWITCH)) }
  return switcher.present
}

// ---------------------------------------------------------------- Models

type ModelInfo = {
  current: string | null
  effort: string | null
  ultracode: boolean | null
  remote: RemoteState | null
  setting: string | null
  options: string[]
  catalog: CatalogEntry[] | null
  locked: boolean
}

// The current model as /model shows it, and the choices of the /config Model row
// (aliases; a full model id works as well). Each part is null/empty where the host
// has nothing to say.
async function modelInfo($: EngineInterface, withCatalog = true): Promise<ModelInfo> {
  const current = (await safe(() => $.session.model())) ?? null
  const row = (await safe(() => $.config.list()))?.find(r => r.key === 'model')
  const cat = withCatalog ? await getCatalog($) : null
  const options = [...(row?.options ?? [])]
  for (const c of cat ?? []) if (!options.includes(c.value)) options.push(c.value)
  return {
    current,
    effort: await currentEffort($),
    ultracode: lastUltracode,
    remote: await remoteStatus($),
    setting: row?.value === undefined ? null : String(row.value),
    options,
    catalog: cat,
    locked: (row as { isLocked?: boolean } | undefined)?.isLocked === true,
  }
}

function fmtLevels(levels: string[] | undefined): string {
  if (!levels || levels.length === 0) return 'no effort levels'
  return levels.length > 2 ? `effort ${levels[0]}–${levels[levels.length - 1]}` : `effort ${levels.join('/')}`
}

function describeModels(m: ModelInfo): string {
  const lines = [
    'CTM models:',
    `- Current model (main agent): ${m.current ?? 'unknown'}`,
    `- Current effort: ${m.effort ?? 'unknown (the model may have no effort levels)'}`,
    `- Ultracode: ${m.ultracode === null ? 'not changed by CTM in this session (the system reminders say whether it is on)' : m.ultracode ? 'on' : 'off'}`,
    `- Remote Control: ${describeRemote(m.remote)}`,
  ]
  if (m.setting !== null) lines.push(`- Model setting: ${m.setting}`)
  if (m.catalog) {
    lines.push('- Available (alias → model: what it is good for), as Claude Code describes them:')
    for (const c of m.catalog) {
      const extras = [fmtLevels(c.supportedEffortLevels), c.supportsFastMode ? 'fast mode' : null].filter(Boolean)
      const target = c.resolvedModel && c.resolvedModel !== c.value ? ` → ${c.resolvedModel}` : ''
      lines.push(`  - ${c.value}${target}: ${c.description ?? c.displayName ?? ''} (${extras.join(', ')})`)
    }
    const more = m.options.filter(o => !m.catalog!.some(c => c.value === o))
    lines.push(`  Also accepted: ${more.length > 0 ? `${more.join(', ')}, ` : ''}or a full model ID (e.g. claude-…).`)
  } else {
    lines.push(
      m.options.length > 0
        ? `- Available: ${m.options.join(', ')} – or a full model ID (e.g. claude-…).`
        : '- Available: the host lists none; aliases like sonnet, opus, haiku or a full model ID usually work.',
    )
  }
  if (m.locked) lines.push('- The Model setting is locked by a policy: a switch may be refused.')
  lines.push(
    `Switch with ${T_SWITCH} (at the end of your turn, with a resumePrompt). It is for this session only; the ` +
      'prompt cache is rebuilt on the new model, so combine it with a compact or clear when the context is large. ' +
      `Effort: ${T_EFFORT}. Ultracode: ${T_ULTRACODE}.`,
  )
  return lines.join('\n')
}

// A model id or alias: no spaces, nothing odd. The engine decides whether it exists.
function isModelName(s: string): boolean {
  return /^[A-Za-z0-9][\w.:\/@-]*(\[\w+\])?$/.test(s) && s.length <= 200
}

// The engine's own model list, as the /model picker shows it: alias, the model it
// stands for, a line on what it is good for, its effort levels. No plugin call hands
// it out, so CTM asks a second, short-lived `claude` for it – the SDK's initialize
// request, which sends nothing to a model and costs no tokens (about 2 s). Kept for
// 15 minutes; null where that does not work (the list falls back to the bare aliases).
type CatalogEntry = {
  value: string
  resolvedModel?: string
  displayName?: string
  description?: string
  supportedEffortLevels?: string[]
  supportsFastMode?: boolean
}

async function fetchCatalog($: EngineInterface): Promise<CatalogEntry[] | null> {
  const exe = (await safe(() => $.env.get('CLAUDE_CODE_EXECPATH'))) || 'claude'
  const r = await safe(() =>
    $.process.run(
      [exe, '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence'],
      {
        stdin: `${JSON.stringify({ type: 'control_request', request_id: 'ctm', request: { subtype: 'initialize' } })}\n`,
        timeoutMs: CATALOG_TIMEOUT_MS,
      },
    ),
  )
  return r ? parseCatalog(r.stdout) : null
}

function parseCatalog(stdout: string): CatalogEntry[] | null {
  for (const line of stdout.split('\n')) {
    if (!line.includes('"control_response"')) continue
    try {
      const models = JSON.parse(line)?.response?.response?.models
      if (!Array.isArray(models)) continue
      const entries = models.filter(m => m && typeof m.value === 'string') as CatalogEntry[]
      return entries.length > 0 ? entries : null
    } catch {
      // not the line we are after
    }
  }
  return null
}

async function getCatalog($: EngineInterface): Promise<CatalogEntry[] | null> {
  const now = await $.clock.now()
  if (!catalog || now - catalog.at >= CATALOG_TTL_MS) catalog = { at: now, list: fetchCatalog($) }
  return catalog.list
}

// The current effort: what the main loop's last request carried; before the first
// one, the level the session started with.
async function currentEffort($: EngineInterface): Promise<string | null> {
  return lastEffort ?? ((await safe(() => $.env.get('CLAUDE_EFFORT'))) || null)
}

// Does the model exist and may this session use it? Aliases the host lists exist; any
// other name gets a one-token test request, resolved and allowlist-checked like
// --model: the API answers 404 model_not_found for a name it does not know, and the
// engine refuses a model a policy blocks. Only a call cut short leaves it open (null):
// the switch itself still checks.
async function checkModel($: EngineInterface, model: string, options: string[]): Promise<{ check: string; error: string | null }> {
  if (options.includes(model)) return { check: 'listed in the /config Model row', error: null }
  const check = `a one-token test request to "${model}"`
  try {
    const r = await $.model.complete({ model, prompt: 'Reply with: ok', maxTokens: 1, timeoutMs: CHECK_TIMEOUT_MS })
    refusedBy(r)
    if (r.isAnswered || r.reason !== 'api-error') return { check, error: null }
    const status = (r as { status?: number }).status
    const kind = (r as { error?: string }).error
    return { check, error: `the API answered ${[status, kind].filter(x => x !== undefined).join(' ') || 'with an error'}` }
  } catch (err) {
    return { check, error: `the engine refused it: ${errorText(err)}` }
  }
}

// CTM's own /model as $.state keeps it for this session, while it is fresh; null: none
// runs. A reload of the mod, or a hooks worker the engine replaces, starts the module
// over: the copy that answers PreModelSwitch need not be the one that asked for the switch.
async function keptOwnSwitch($: EngineInterface): Promise<KeptOwnSwitch | null> {
  const kept = (await safe(() => $.state.get(OWN_SWITCH)))?.value as Partial<KeptOwnSwitch> | undefined
  if (!kept || typeof kept.model !== 'string' || typeof kept.at !== 'number') return null
  const session = await sessionId($)
  if (kept.session !== session) return null
  const age = ((await safe(() => $.clock.now())) ?? Number.POSITIVE_INFINITY) - kept.at
  if (!(age >= 0 && age <= OWN_SWITCH_HOLDS_MS)) return null
  return { session, model: kept.model, at: kept.at, seen: (kept.seen as OwnSwitchSeen | null | undefined) ?? null }
}

async function saveOwnSwitch($: EngineInterface, model: string | null, at: number): Promise<void> {
  const kept: KeptOwnSwitch = { session: await sessionId($), model, at, seen: null }
  await safe(() => $.state.set(OWN_SWITCH, kept))
}

// Is this PreModelSwitch the switch CTM asked for? The engine names what was asked for
// as typed (requested_model, an alias in lower case) – or what it put in its place – and
// the id it resolved it to (to_model).
function isOwnSwitch(asked: string, e: { requested_model?: string | null; to_model?: string }): boolean {
  const want = asked.trim().toLowerCase()
  const requested = (e.requested_model ?? '').trim().toLowerCase()
  const to = (e.to_model ?? '').trim().toLowerCase()
  if (!want) return false
  if (requested === want || to === want) return true
  const alias = want.replace(/\[\w+\]$/, '')
  return alias !== '' && (requested.replace(/\[\w+\]$/, '') === alias || to.includes(alias))
}

// What the hook saw of CTM's own switch, for the note when the engine asked the person
// all the same. The engine raises the hook once per pair of models it weighs (the
// current permission mode's and plan mode's): the first answer that is not "allow" stays.
async function sawOwnSwitch($: EngineInterface, seen: OwnSwitchSeen): Promise<void> {
  const keep = (was: OwnSwitchSeen | null) => (was && was.answer !== 'allow' ? was : seen)
  if (ownSwitch !== null) {
    ownSwitchSeen = keep(ownSwitchSeen)
    return
  }
  const kept = await keptOwnSwitch($) // a fresh copy of the module answers: the asking copy reads it there
  if (kept) await safe(() => $.state.set(OWN_SWITCH, { ...kept, seen: keep(kept.seen) }))
}

// The tmux pane the environment names; null outside tmux, or with nobody at the
// prompt (such a session inherits the variables of whatever started it).
async function namedPane($: EngineInterface): Promise<string | null> {
  if (!interactive) return null
  const pane = (await safe(() => $.env.get('TMUX_PANE'))) ?? ''
  return /^%\d+$/.test(pane) && (await safe(() => $.env.get('TMUX'))) ? pane : null
}

// Prints the terminal of the process this module runs in: the first one up the line of
// parents that has a terminal at all (a child the engine starts may have none).
const OWN_TTY =
  'p=$PPID; n=0; while [ "$p" -gt 1 ] && [ "$n" -lt 8 ]; do set -- $(ps -o ppid= -o tty= -p "$p"); case "$2" in ""|"?"|"??"|"-") ;; *) echo "$2"; exit 0 ;; esac; p=${1:-0}; n=$((n+1)); done; exit 1'

// Is that pane the terminal this session is drawn in? Whatever was started from a pane
// inherits its variables (an editor with terminals of its own, say), and an id may name
// another pane once the tmux server started anew. Only the pane whose terminal is this
// process's own is CTM's to look at and to press a key in; in doubt it is not.
async function isOwnPane($: EngineInterface, pane: string): Promise<boolean> {
  const tty = async (argv: string[]): Promise<string> => {
    const ran = await safe(() => $.process.run(argv, { timeoutMs: TMUX_TIMEOUT_MS }))
    return ran?.exitCode === 0 ? ran.stdout.trim().replace(/^\/dev\//, '') : ''
  }
  const ofPane = await tty(['tmux', 'display-message', '-p', '-t', pane, '#{pane_tty}'])
  return /^[\w/]+$/.test(ofPane) && ofPane === (await tty(['sh', '-c', OWN_TTY]))
}

// The engine's "Switch model?" question about a warm prompt cache, exactly as it stands
// at the end of the screen with the cursor on Yes. Not the one a PreModelSwitch hook
// asked for ("A PreModelSwitch hook asked you to confirm"): that one is the person's.
const SWITCH_QUESTION =
  /^Your next response will be slower and use more tokens This conversation is cached for the current model\. Switching to .+ means the full history gets re-read\. ❯ 1\. Yes, switch to .+ 2\. No, go back(?: Enter to confirm · Esc to cancel)?$/

function isSwitchQuestion(screen: string): boolean {
  const lines = screen.split('\n').map(line => line.trim()).filter(Boolean)
  const head = lines.lastIndexOf('Switch model?')
  return head >= 0 && SWITCH_QUESTION.test(lines.slice(head + 1).join(' ').replace(/\s+/g, ' '))
}

type SwitchWatch = {
  stop: () => void
  isAsked: boolean // the question stood on the screen
  confirms: number // how often CTM pressed Enter on it
  isTold: boolean // the person was told the switch waits
}

// Watches CTM's own /model while it runs. The PreModelSwitch hook confirms the switch,
// so the engine should not ask; where it asks all the same, nobody may be there to
// answer and the session stands still. No engine call answers that question, so:
// in tmux – the last resort, and the only place CTM can press a key – it looks at its
// own pane and presses Enter when exactly that question is open; anywhere else, and
// where that did not help or the screen shows something else, it tells the person (a
// toast and a notification).
function watchOwnSwitch($: EngineInterface, model: string, startedAt: number): SwitchWatch {
  let timer: { cancel: () => void } | null = null
  let stopped = false
  let isMine: boolean | null = null // the pane the environment names is this session's; asked once
  const watch: SwitchWatch = {
    stop: () => {
      stopped = true
      timer?.cancel()
      timer = null
      if (watch.isTold) void safe(() => $.ui.cancelNotify(SWITCH_NOTICE))
    },
    isAsked: false,
    confirms: 0,
    isTold: false,
  }
  const look = async (): Promise<void> => {
    timer = null
    if (stopped) return
    const waited = ((await safe(() => $.clock.now())) ?? startedAt) - startedAt
    const named = await namedPane($)
    if (named && isMine === null) isMine = await isOwnPane($, named)
    const pane = named && isMine ? named : null
    let isOpen: boolean | null = null // null: CTM cannot look
    if (pane) {
      const shot = await safe(() => $.process.run(['tmux', 'capture-pane', '-p', '-t', pane], { timeoutMs: TMUX_TIMEOUT_MS }))
      if (shot?.exitCode === 0) isOpen = isSwitchQuestion(shot.stdout)
    }
    if (stopped) return
    if (isOpen) watch.isAsked = true
    if (isOpen && pane && watch.confirms < SWITCH_CONFIRMS_MAX) {
      const key = await safe(() => $.process.run(['tmux', 'send-keys', '-t', pane, 'Enter'], { timeoutMs: TMUX_TIMEOUT_MS }))
      if (key?.exitCode === 0) watch.confirms += 1
    } else if (!watch.isTold && waited >= SWITCH_TELL_AFTER_MS && (isOpen || !busy)) {
      // Open and Enter did not close it, or something else on the screen (another wording,
      // a hook's question), or nothing to look at. While a turn runs the command is only queued.
      watch.isTold = true
      const text = `CTM: the switch to ${model} has waited ${Math.round(waited / 1000)} s – if "Switch model?" is open, press Enter to confirm it`
      toast($, text)
      void safe(() => $.ui.notify(text, { title: 'CTM', key: SWITCH_NOTICE }))
    }
    if (stopped || (watch.isTold && (!pane || watch.confirms >= SWITCH_CONFIRMS_MAX))) return
    timer = $.clock.after(waited >= SWITCH_LOOK_SLOW_AFTER_MS ? SWITCH_LOOK_SLOW_MS : SWITCH_LOOK_EVERY_MS, () => void look())
  }
  timer = $.clock.after(SWITCH_LOOK_FIRST_MS, () => void look())
  return watch
}

// One more sentence for the note where the engine asked "Switch model?" all the same:
// how it got answered, and what CTM's hook saw – what a report of it needs.
function askedNote(watch: SwitchWatch, seen: OwnSwitchSeen | null, waitedMs: number): string {
  if (!watch.isAsked && !watch.isTold) return ''
  const seconds = Math.round(waitedMs / 1000)
  const what = watch.isAsked
    ? `The engine asked "Switch model?" all the same; ${watch.confirms > 0 ? `CTM pressed Enter on it through tmux, and the switch took ${seconds} s` : `it waited ${seconds} s for a person`}.`
    : `The switch waited ${seconds} s, most likely at the engine's "Switch model?" question, until a person answered it.`
  const names = seen ? `requested_model ${JSON.stringify(seen.requested)}, to_model "${seen.to}", source ${seen.source}` : ''
  const why =
    seen === null
      ? 'the engine did not call CTM\'s PreModelSwitch hook for it'
      : seen.answer === 'allow'
        ? `CTM's PreModelSwitch hook allowed it (${names})`
        : seen.answer === 'beneath'
          ? `a hook beneath CTM's asked or blocked (${names})`
          : `CTM's PreModelSwitch hook did not take it for its own (${names})`
  return ` ${what} What CTM saw: ${why}. Tell the person – it is worth a report with this note.`
}

// Switches through /model <name> – for this session only – and checks the outcome: the
// command answers "Set model to …" on success, and a name it does not know or a policy
// refusal leaves the model as it was. While it runs, the classic.PreModelSwitch hook
// confirms this switch, so the engine's "Switch model?" question (a warm prompt cache)
// does not wait for a person, and watchOwnSwitch stands by where it comes all the same;
// where the engine saves the model as the default for new sessions, keepUserDefaults
// puts the person's own default back.
async function switchModel($: EngineInterface, model: string): Promise<{ ok: boolean; note: string }> {
  const before = (await safe(() => $.session.model())) ?? null
  const ran: { watch: SwitchWatch | null; seen: OwnSwitchSeen | null; ms: number } = { watch: null, seen: null, ms: 0 }
  const { result: text, restored } = await keepUserDefaults($, ['model'], async () => {
    const startedAt = (await safe(() => $.clock.now())) ?? 0
    ownSwitch = model
    ownSwitchSeen = null
    await saveOwnSwitch($, model, startedAt)
    ran.watch = watchOwnSwitch($, model, startedAt)
    try {
      const r = await $.command.run({ command: 'model', args: model })
      refusedBy(r)
      return (r.text ?? '').trim()
    } catch (err) {
      return errorText(err)
    } finally {
      ran.watch.stop()
      ran.seen = ownSwitchSeen ?? (await keptOwnSwitch($))?.seen ?? null
      ran.ms = ((await safe(() => $.clock.now())) ?? startedAt) - startedAt
      ownSwitch = null
      ownSwitchSeen = null
      await saveOwnSwitch($, null, 0)
    }
  })
  const after = (await safe(() => $.session.model())) ?? null
  const ok = /^set model to\b/i.test(text) || (before !== null && after !== null && after !== before)
  const asked = ran.watch ? askedNote(ran.watch, ran.seen, ran.ms) : ''
  if (ok) {
    return {
      ok,
      note: `[CTM] Your model was switched as you scheduled: now ${after ?? model}${before && before !== after ? ` (was ${before})` : ''}.${keptDefaultsNote(restored)}${asked}`,
    }
  }
  return {
    ok,
    note:
      `[CTM] The switch to model "${model}" you scheduled failed. Command: /model ${model} – the engine answered: ` +
      `${text ? `"${text}"` : 'nothing'}. You are still on ${after ?? before ?? 'the previous model'}. ` +
      `See ${T_MODELS} for what is available.${asked}`,
  }
}

// Sets the effort through /effort <level> – for this session only – and checks the
// answer: "Set effort level to …" / "Effort level set to …" on success.
async function setEffort($: EngineInterface, level: string): Promise<{ ok: boolean; note: string; ultracodeOff?: boolean }> {
  const before = await currentEffort($)
  const { result: text, restored } = await keepUserDefaults($, ['effortLevel', 'modelSettings'], async () => {
    try {
      const r = await $.command.run({ command: 'effort', args: level })
      refusedBy(r)
      return (r.text ?? '').trim()
    } catch (err) {
      return errorText(err)
    }
  })
  if (/^(set effort level to|effort level set to)\b/i.test(text)) {
    if (level !== 'auto') lastEffort = level
    else lastEffort = null
    // Where the engine turns Ultracode off with an effort change, its answer says so.
    const offToo = /·\s*ultracode off\b/i.test(text)
    if (offToo) lastUltracode = false
    return {
      ok: true,
      note: `[CTM] Your effort was set as you scheduled: now ${level}${before && before !== level ? ` (was ${before})` : ''}.${keptDefaultsNote(restored)}`,
      ultracodeOff: offToo,
    }
  }
  return {
    ok: false,
    note:
      `[CTM] The effort change to "${level}" you scheduled failed. Command: /effort ${level} – the engine answered: ` +
      `${text ? `"${text}"` : 'nothing'}. Your effort is unchanged${before ? ` (${before})` : ''}.`,
  }
}

// Turns Ultracode on or off through /effort ultracode on|off – for this session only –
// and checks the answer: "Ultracode on (this session only): …" / "Ultracode off. …" on
// success. Where it is not available (dynamic workflows off, a model without it) the
// engine says so and changes nothing.
async function setUltracode($: EngineInterface, on: boolean): Promise<{ ok: boolean; note: string }> {
  const args = `ultracode ${on ? 'on' : 'off'}`
  let text = ''
  try {
    const r = await $.command.run({ command: 'effort', args })
    refusedBy(r)
    text = (r.text ?? '').trim()
  } catch (err) {
    text = errorText(err)
  }
  if ((on ? /^ultracode on\b/i : /^ultracode off\b/i).test(text)) {
    lastUltracode = on
    return { ok: true, note: `[CTM] Ultracode was turned ${on ? 'on' : 'off'} as you scheduled.` }
  }
  return {
    ok: false,
    note:
      `[CTM] Turning Ultracode ${on ? 'on' : 'off'} as you scheduled failed. Command: /effort ${args} – the engine ` +
      `answered: ${text ? `"${text}"` : 'nothing'}. Ultracode is unchanged.`,
  }
}

// Remote Control through /remote-control. Bare, it connects when off; while connected it
// opens a dialog (Disconnect · Show QR code · Continue) that nobody answers for a plugin –
// the person finds it on their screen and Remote Control stays on. `/remote-control off`
// disconnects without a dialog and says so where it is off already, so off always goes with
// that word. On has no word of its own: it runs bare, and only where the command list does
// not say Remote Control is on already. The engine offers plugins no way to read the state
// but the command list; where that cannot be read, CTM goes by the answer, and where an
// older engine took the command as a toggle and went the other way, it runs it again to
// put it back. An answer that says neither – refused by policy, not available here, not
// signed in, a dialog – comes back verbatim, and Remote Control is taken as unchanged.
function remoteAnswer(text: string): 'on' | 'off' | null {
  // Wordings as the engine has them, e.g. "Remote Control is disabled by your organization's
  // policy.", "… is not available inside a cloud session.", "… could not verify the signed-in
  // account", "… denied: …", "… asks for a one-time confirmation …, and this session can't show it".
  if (/\b(not available|disabled|unavailable|only available|must be logged in|not logged in|failed|failure|error|denied|invalid|unexpected|cannot|can't|can\u2019t|could not|couldn't|unable)\b/i.test(text)) return null
  if (/\bdisconnect(ed|ing)?\b|\bnot connected\b|\b(turned|is now|now|is|already) off\b|\bstopped\b/i.test(text)) return 'off'
  if (/\b(connected|connecting|active|enabled|ready|running|started|turned on|is now on)\b|claude\.ai\/code/i.test(text)) return 'on'
  return null
}

// Remote Control's state, as the engine shows it in the command list: while it is connected
// /remote-control is described as "Disconnect Remote Control". 'unavailable': no such
// command in this session; null: the list could not be read.
type RemoteState = 'on' | 'off' | 'unavailable'
async function remoteStatus($: EngineInterface): Promise<RemoteState | null> {
  try {
    const list = (await $.command.list()) as unknown as { name?: string; description?: string }[] | { deny?: string }
    if (!Array.isArray(list)) return null
    const cmd = list.find(c => c?.name === 'remote-control' || c?.name === '/remote-control')
    if (!cmd) return 'unavailable'
    const state = /^\s*disconnect\b/i.test(cmd.description ?? '') ? 'on' : 'off'
    lastRemoteControl = state === 'on'
    return state
  } catch {
    return null
  }
}

function describeRemote(state: RemoteState | null): string {
  if (state === 'on') return 'on (connected – the session can be followed from the phone or claude.ai/code)'
  if (state === 'off') return 'off'
  if (state === 'unavailable') return 'not available in this session (no /remote-control command here)'
  return `unknown – the command list could not be read${lastRemoteControl === null ? '' : `; CTM last saw it ${lastRemoteControl ? 'on' : 'off'}`}`
}

// `args`: "off" to disconnect; "" the bare command, which connects when off.
async function runRemoteControl($: EngineInterface, args = ''): Promise<{ text: string; state: 'on' | 'off' | null }> {
  let text = ''
  try {
    const r = await $.command.run(args ? { command: 'remote-control', args } : { command: 'remote-control' })
    refusedBy(r)
    text = (r.text ?? '').trim()
  } catch (err) {
    text = errorText(err)
  }
  return { text, state: remoteAnswer(text) }
}

async function setRemoteControl($: EngineInterface, on: boolean): Promise<{ ok: boolean; note: string }> {
  const want = on ? 'on' : 'off'
  const args = on ? '' : 'off'
  const typed = args ? `/remote-control ${args}` : '/remote-control'
  const failed = (text: string, extra = '') =>
    `[CTM] Turning Remote Control ${want} as you scheduled failed. Command: ${typed} – the engine answered: ` +
    `${text ? `"${text}"` : 'nothing'}.${extra} Tell the user if they asked for it.`
  // The engine answered nothing and Remote Control is still on: it opened its dialog.
  const dialog = (text: string) =>
    text ? '' : ' The engine may have opened its Remote Control dialog instead: the user can pick "Disconnect this session" there, or close it with Esc.'
  // A command run for a plugin may come back without the line it printed.
  const said = (text: string) => (text ? ` The engine answered: "${text}"` : '')
  const before = await remoteStatus($)
  if (before === want) {
    return { ok: true, note: `[CTM] Remote Control was already ${want}; nothing to do.` }
  }
  const first = await runRemoteControl($, args)
  // Where the command list can be read it is the witness: as asked, or unchanged (failed).
  if (before === 'on' || before === 'off') {
    const after = await remoteStatus($)
    if (after === want) {
      lastRemoteControl = on
      return { ok: true, note: `[CTM] Remote Control was turned ${want} as you scheduled.${said(first.text)}` }
    }
    if (after === before) return { ok: false, note: failed(first.text, ` Remote Control is still ${before}.${before === 'on' ? dialog(first.text) : ''}`) }
  }
  if (first.state === null) return { ok: false, note: failed(first.text, ' Remote Control is taken as unchanged.') }
  if (first.state === want) {
    lastRemoteControl = on
    return { ok: true, note: `[CTM] Remote Control ${/\balready\b/i.test(first.text) ? `was already ${want}; it stays ${want}` : `was turned ${want} as you scheduled`}.${said(first.text)}` }
  }
  // It was already as asked, and an engine that takes the command as a toggle went the
  // other way: put it back.
  const back = await runRemoteControl($, args)
  if (back.state === want) {
    lastRemoteControl = on
    return { ok: true, note: `[CTM] Remote Control was already ${want}; it stays ${want}.${said(back.text)}` }
  }
  lastRemoteControl = first.state === 'on'
  return {
    ok: false,
    note: failed(
      back.text,
      ` Remote Control was already ${want}; the first ${typed} turned it ${first.state} ("${first.text}"), and turning it back failed – it is now likely ${first.state}.`,
    ),
  }
}

// ---------------------------------------------------------------- Reset (runs after the turn)

function describeJob(job: {
  mode: Mode | null
  model: string | null
  effort: string | null
  ultracode: boolean | null
  remoteControl: boolean | null
}): string {
  return [
    job.mode,
    job.model ? `model switch to ${job.model}` : null,
    job.effort ? `effort ${job.effort}` : null,
    job.ultracode === null ? null : `Ultracode ${job.ultracode ? 'on' : 'off'}`,
    job.remoteControl === null ? null : `Remote Control ${job.remoteControl ? 'on' : 'off'}`,
  ]
    .filter(Boolean)
    .join(' + ')
}

async function resetMessage($: EngineInterface, job: PendingReset, note: string): Promise<string> {
  // The briefing is in the system prompt, which a compact and a clear leave as it is: saying
  // it again here only makes the message long. Where prompt.compose does not reach CTM (see
  // `composed`) the message carries it, as the blocks do.
  const brief = !composed
  if (brief) briefed = true
  const model = (await safe(() => $.session.model())) ?? null
  const effort = await currentEffort($)
  return [
    note,
    ...(model
      ? [`Current model: ${model}${effort ? `, effort ${effort}` : ''}${lastUltracode === null ? '' : `, Ultracode ${lastUltracode ? 'on' : 'off'}`}`]
      : []),
    '',
    ...(brief ? [INFO, ''] : []),
    '--- Your resume prompt ---',
    job.resumePrompt,
    '',
    await report($, `after ${describeJob(job)}`, 'main', { noBrief: true }),
  ].join('\n')
}

// Not every host offers every call: a headless session (-p, the SDK, cloud sessions)
// refuses $.session.compact, and a slash command can only run through $.command.run
// (never as a submitted prompt). So a compact the engine refuses falls back to the
// /compact command, and a clear always runs as the /clear command. The resume prompt
// goes out only once the engine confirms the reset – session.compact resolved, or
// session.end with reason "clear" – otherwise the model is told the reset failed.
// A model switch always runs as /model <name>, after the reset if there is one.

// A host or hook can refuse an engine call by rejecting it or by answering { deny }.
function refusedBy(result: unknown): void {
  const deny = (result as { deny?: unknown } | null | undefined)?.deny
  if (typeof deny === 'string') throw new Error(deny)
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function finishReset($: EngineInterface, job: PendingReset, note: string): void {
  awaiting = null
  awaitTimer?.cancel()
  awaitTimer = null
  $.clock.after(RESET_DELAY_MS, () => void deliverResume($, job, note))
}

async function deliverResume($: EngineInterface, job: PendingReset, note: string): Promise<void> {
  if (job.model) {
    const sw = await switchModel($, job.model)
    if (!sw.ok) toast($, `CTM: model switch failed – ${job.model}`)
    note = note ? `${note}\n${sw.note}` : sw.note
  }
  let ultracodeOff = false // the effort change turned Ultracode off
  if (job.effort) {
    const ef = await setEffort($, job.effort)
    ultracodeOff = ef.ultracodeOff === true
    if (!ef.ok) toast($, `CTM: effort change failed – ${job.effort}`)
    note = note ? `${note}\n${ef.note}` : ef.note
    if (ef.ultracodeOff && job.ultracode === null) {
      note += `\n[CTM] The engine turned Ultracode off with the effort change (${T_ULTRACODE} turns it on again).`
    }
  }
  if (job.ultracode !== null) {
    const uc = await setUltracode($, job.ultracode)
    if (!uc.ok) toast($, `CTM: Ultracode ${job.ultracode ? 'on' : 'off'} failed`)
    const fix = !uc.ok && ultracodeOff ? uc.note.replace('Ultracode is unchanged.', 'Ultracode is off: the effort change before it turned it off.') : uc.note
    note = note ? `${note}\n${fix}` : fix
  }
  if (job.remoteControl !== null) {
    const rc = await setRemoteControl($, job.remoteControl)
    if (!rc.ok) toast($, `CTM: Remote Control ${job.remoteControl ? 'on' : 'off'} failed`)
    note = note ? `${note}\n${rc.note}` : rc.note
  }
  const now = await $.clock.now()
  if (job.mode || job.model) lastResetAt = now
  if (job.effort) lastEffortAt = now
  if (job.ultracode !== null) lastUltracodeAt = now
  lastSent.set('main', now)
  await $.prompt.submit({ text: await resetMessage($, job, note) })
}

async function failReset($: EngineInterface, job: PendingReset, message: string): Promise<void> {
  if (awaiting === job) awaiting = null
  awaitTimer?.cancel()
  awaitTimer = null
  toast($, `CTM: ${job.mode} failed – ${message}`)
  const rest = [
    job.model ? `model switch to "${job.model}"` : null,
    job.effort ? `effort change to "${job.effort}"` : null,
    job.ultracode === null ? null : `Ultracode ${job.ultracode ? 'on' : 'off'}`,
    job.remoteControl === null ? null : `Remote Control ${job.remoteControl ? 'on' : 'off'}`,
  ]
    .filter(Boolean)
    .join(' and ')
  const skipped = rest ? ` The ${rest} was skipped as well.` : ''
  await $.prompt.submit({
    text: `[CTM] The ${job.mode} you scheduled failed (${message}). The conversation is unchanged; carry on as usual.${skipped}\n\n--- Your resume prompt ---\n${job.resumePrompt}`,
  })
}

// Runs /compact or /clear as a command and waits for the engine's confirmation.
async function runAsCommand($: EngineInterface, job: PendingReset & { mode: Mode }): Promise<void> {
  awaiting = job
  awaitTimer?.cancel()
  const timeout = job.mode === 'compact' ? COMPACT_CONFIRM_MS : CLEAR_CONFIRM_MS
  awaitTimer = $.clock.after(timeout, () => {
    if (awaiting === job) void failReset($, job, `no confirmation that /${job.mode} ran within ${fmtDuration(timeout)}`)
  })
  const before = job.mode === 'compact' ? await messageCount($) : null
  try {
    refusedBy(await $.command.run({ command: job.mode, args: job.mode === 'compact' ? (job.instructions ?? '') : '' }))
  } catch (err) {
    if (awaiting === job) await failReset($, job, errorText(err))
    return
  }
  if (before !== null && before > 0) $.clock.after(COMPACT_POLL_MS, () => void confirmByShrink($, job, before))
}

async function messageCount($: EngineInterface): Promise<number | null> {
  const m = await safe(() => $.session.messages())
  return Array.isArray(m) ? m.length : null
}

// The session.compact hook confirms a /compact run as a command. Where that event does not
// reach CTM (an organization that manages Claude Code passes it over the plugins a person
// installed), the confirmation is measured instead: the conversation the engine holds
// shrinks once the compact ran.
async function confirmByShrink($: EngineInterface, job: PendingReset, before: number): Promise<void> {
  if (awaiting !== job) return
  const now = await messageCount($)
  if (now !== null && now < before) {
    finishReset($, job, '[CTM] Your conversation was compacted as you scheduled.')
    return
  }
  $.clock.after(COMPACT_POLL_MS, () => void confirmByShrink($, job, before))
}

async function runReset($: EngineInterface): Promise<void> {
  const job = pending
  if (!job) return
  if (busy) return // a new turn is already running: try again at its turn.complete
  pending = null

  if (job.mode === null) return deliverResume($, job, '') // a model, effort, Ultracode and/or Remote Control change alone
  if (job.mode === 'clear') return runAsCommand($, { ...job, mode: job.mode })

  try {
    const res = await $.session.compact({ instructions: job.instructions ?? undefined })
    refusedBy(res)
    if (res.skip) toast($, `CTM: compact refused – ${res.skip}`)
    finishReset(
      $,
      job,
      res.skip
        ? `[CTM] The compact you scheduled was refused: ${res.skip}. The conversation is unchanged.`
        : '[CTM] Your conversation was compacted as you scheduled.',
    )
  } catch {
    await runAsCommand($, { ...job, mode: job.mode }) // e.g. headless: compaction runs as the /compact command there
  }
}

// ---------------------------------------------------------------- Idle updates

// Sends one of CTM's own prompts (a wake-up, an idle update); throws when it did not enter.
// The engine answers { drop } rather than rejecting – a hook's or settings hook's block, a
// host limit, or the hold after the person stopped the session (until they send input) –
// and then no turn starts that would clear `busy`. The reason is told once per reason.
async function submitOwn($: EngineInterface, what: string, text: string): Promise<void> {
  const r = await $.prompt.submit({ text })
  const drop = (r as { drop?: unknown } | undefined)?.drop
  if (typeof drop === 'string') {
    if (drop !== lastDrop) toast($, `CTM: ${what} held back – ${drop}; it is tried again at the next check`)
    lastDrop = drop
    throw new Error(drop)
  }
  lastDrop = null
}

// An idle update is due: on, not expired, the model idle, an interval since the last block.
function idleDue(now: number): boolean {
  if (!idle || busy || pending || awaiting || (idle.until !== null && now >= idle.until)) return false
  return now - Math.max(lastSent.get('main') ?? 0, lastTurnEndAt) >= intervalMs()
}

async function idleTick($: EngineInterface): Promise<void> {
  if (!idle || busy || pending || awaiting) return
  const now = await $.clock.now()
  if (idle.until !== null && now >= idle.until) {
    idle = null
    await saveIdle($)
    toast($, 'CTM: idle updates expired')
    return
  }
  if (!idleDue(now)) return
  lastSent.set('main', now)
  busy = true // until turn.start / turn.complete take over
  try {
    await submitOwn($, 'idle update', await report($, 'idle update'))
  } catch {
    busy = false // no turn was started: the next interval tries again
  }
}

// ---------------------------------------------------------------- Limit wake-ups

// Is the limit back below the watch's mark? A reading from before its window's reset
// counts as below: no new reading comes while the model pauses. So does no reading at
// all once the reset the watch knows of has passed – the host drops a limit whose
// window has ended – and a reading that names no reset time then.
function watchMet(w: LimitWatch, r: { percentUsed: number; resetsAt?: string } | undefined, now: number): string | null {
  const knownReset = w.resetsAt !== null && w.resetsAt <= now ? `its window reset ${fmtAt(w.resetsAt, now)}` : null
  if (!r) return knownReset
  if (!r.resetsAt) return r.percentUsed < w.below ? `it is at ${fmtPercent(r.percentUsed)}` : knownReset
  w.resetsAt = Date.parse(r.resetsAt)
  if (readingIsStale(r, now)) return `its window reset ${fmtAt(w.resetsAt, now)}`
  if (r.percentUsed < w.below) return `it is at ${fmtPercent(r.percentUsed)}`
  return null
}

// A wake-up check is due: a wake-up armed, the model idle, and an interval since the last
// check or a known window reset passed since.
function watchDue(now: number): boolean {
  if (watches.size === 0 || busy || pending || awaiting) return false
  const resetPassed = [...watches.values()].some(w => w.resetsAt !== null && w.resetsAt > lastWatchCheckAt && w.resetsAt <= now)
  return resetPassed || now - lastWatchCheckAt >= intervalMs()
}

// Checks the armed wake-ups once per interval, and right when a known window reset has
// passed – only while the model is idle: a wake-up starts a turn. It goes by the readings
// at hand; the ticker has taken a server reading first where one was due.
async function watchTick($: EngineInterface): Promise<void> {
  const now = await $.clock.now()
  if (!watchDue(now)) return
  const u = await $.session.usage({ breakdown: 'summary' })
  if (busy || pending || awaiting) return // a turn started meanwhile: the check stays due
  lastWatchCheckAt = now
  const limits = limitsNow(u.rateLimits, now)
  const fired: LimitWatch[] = []
  const met: string[] = []
  const notes: string[] = []
  let moved = false
  let backWhy: string | null = null // the wake-up for the limit the session fell back from
  for (const w of [...watches.values()]) {
    const before = w.resetsAt
    const why = watchMet(w, limits.find(r => r.kind === w.kind), now)
    if (w.resetsAt !== before) moved = true
    if (!why) continue
    watches.delete(w.kind)
    fired.push(w)
    met.push(`the ${limitName(w.kind)} is below ${fmtPercent(w.below)} again (${why})`)
    if (w.note) notes.push(w.note)
    if (fallback && w.kind === fallback.kind) backWhy = why
  }
  if (fired.length === 0) {
    if (moved) await saveWatches($) // the reset time it learned survives a reload too
    return
  }
  // Back on the old model before the model is woken: it carries on where it wanted to.
  const back = backWhy ? await switchBack($, backWhy) : ''
  lastSent.set('main', now)
  busy = true // until turn.start / turn.complete take over
  await saveWatches($)
  try {
    const parts = [`[CTM] Limit wake-up: ${met.join('; ')}. You can carry on with your work.`]
    if (back) parts.push(back)
    if (notes.length > 0) parts.push('', '--- Your note ---', ...notes)
    parts.push('', await report($, 'limit wake-up'))
    await submitOwn($, 'limit wake-up', parts.join('\n'))
    toast($, `CTM: limit wake-up – ${met.join('; ')}`)
  } catch {
    // No turn was started: keep the wake-ups, the next check sends them again.
    for (const w of fired) if (!watches.has(w.kind)) watches.set(w.kind, w)
    await saveWatches($)
    busy = false
  }
}

// ---------------------------------------------------------------- The model fallback

function fallbackModelSetting(): string {
  return settings?.fallbackModel ?? configFallbackModel
}

// What the fallback model marks its decisions and changes with, for the old model to check.
function fallbackTag(model: string): string {
  return `[fallback: ${model}]`
}

// The model a session on `model` falls back to past that model's own weekly limit; null
// where the fallback is off, would be the same model, or failed a short while ago. A
// session on a 1M-context variant keeps that variant.
function fallbackTarget(model: string, now: number): string | null {
  const name = fallbackModelSetting()
  if (!name || name === 'off' || now - fallbackFailedAt < FALLBACK_RETRY_MS) return null
  if (model.toLowerCase().includes(name.replace(/\[\w+\]$/, '').toLowerCase())) return null
  return /\[1m\]$/i.test(model) && !/\[\w+\]$/.test(name) ? `${name}[1m]` : name
}

async function saveFallback($: EngineInterface): Promise<void> {
  const kept: KeptFallback = { session: await sessionId($), fallback: fallback ? { ...fallback } : null }
  await safe(() => $.state.set(FALLBACK, kept))
}

async function setFallback($: EngineInterface, next: Fallback | null): Promise<void> {
  fallback = next
  await saveFallback($)
}

// Whether the limit a fallback waits on has room again: below the mark it passed, or its
// window reset – as a wake-up goes by.
function fallbackFree(f: Fallback, readings: readonly RateLimit[], now: number): string | null {
  const w: LimitWatch = { kind: f.kind, below: f.mark, note: '', resetsAt: f.resetsAt }
  const why = watchMet(w, readings.find(r => r.kind === f.kind), now)
  f.resetsAt = w.resetsAt
  return why
}

// Back to the model the session ran on before the fallback; returns the line for the model.
async function switchBack($: EngineInterface, why: string): Promise<string> {
  const f = fallback
  if (!f) return ''
  const sw = await switchModel($, f.from)
  const now = await sessionModel($)
  const at = await $.clock.now()
  await setFallback($, null)
  if (sw.ok) {
    toast($, `CTM: back on ${now ?? f.from} – the ${limitName(f.kind)} has room again`)
    return (
      `[CTM] The ${limitName(f.kind)} has room again (${why}): CTM switched this session back from ${f.to} to ` +
      `${now ?? f.from}. If work was done on ${f.to} since the automatic fallback ${fmtAt(f.at, at)}, check it briefly ` +
      `before you go on: the decisions and changes it marked with "${fallbackTag(f.to)}" (in the status or notes file, ` +
      'in its answers) and what it changed (e.g. git log and diff since then). Put right what is wrong, then carry on.'
    )
  }
  toast($, `CTM: the switch back to ${f.from} failed`)
  return (
    `[CTM] The ${limitName(f.kind)} has room again (${why}), but the switch back to ${f.from} failed. You are on ` +
    `${now ?? f.to}; ${T_SWITCH} switches when you want to.`
  )
}

// What the model is told right after the automatic fallback (or a failed attempt at it).
async function fallbackMessage(
  $: EngineInterface,
  p: PastMark,
  from: string,
  to: string | null,
  target: string,
  failed: boolean,
  now: number,
): Promise<string> {
  const resets = p.resetsAt !== null ? `; the window resets ${fmtAt(p.resetsAt, now)} (in ${fmtSpan(now, p.resetsAt)})` : ''
  const head =
    `[CTM] Automatic model fallback: the ${limitName(p.kind)} is at ${fmtPercent(p.percent)} ` +
    `(≥ ${p.own ? 'your pause threshold' : 'the built-in safety threshold'} ${fmtPercent(p.mark)}${resets}).`
  const canSwitch = await switcherPresent($, now)
  const lines = to
    ? [
        `${head} This session now runs on ${to} instead of ${from}.${failed ? ' Your last request did not go through: pick up where it stopped.' : ''}`,
        'Look at what you are working on and what is still open – your task, its notes or status file, the conversation – and decide:',
        `- ${to} can do it well: carry on now.`,
        `- It is so complex that you would rather leave it to ${from}: first finish anything that must not be left ` +
          `half-done, then call ${T_WAKEUP} with limit "model" and end your turn. CTM wakes you once the limit has room ` +
          `again and switches you back to ${from} first.`,
        ...(canSwitch
          ? [
              `- Or, where you may switch accounts: another of the user's accounts whose ${p.kind.slice(SCOPED.length)} limit ` +
                `has room (${T_SWITCHER_ACCOUNTS} shows it); after ${T_SWITCHER_SWITCH}, ${T_SWITCH} takes you back to ${from}.`,
            ]
          : []),
        `If you carry on, CTM switches back to ${from} by itself once the limit has room again. If the user told you to ` +
          `stay on ${from}, tell them and wait as above.`,
        `While you run on ${to}, mark every decision you take and every change you make with "${fallbackTag(to)}" – in ` +
          `the task's status or notes file where it has one, else in your answers – so ${from} can check them when it ` +
          'takes over again.',
      ]
    : [
        `${head} CTM tried to switch this session to ${target}, but that failed – you are still on ${from}.` +
          `${failed ? ' Your last request did not go through.' : ''}`,
        `Carry on with another model (${T_MODELS} lists them, ${T_SWITCH} switches)${canSwitch ? ' or on another account' : ''}, ` +
          `or pause: finish anything that must not be left half-done, then call ${T_WAKEUP} (limit "model") and end your turn.`,
      ]
  return [...lines, '', await report($, 'model fallback')].join('\n')
}

// At the end of a main-agent turn. Past the weekly limit of the model it runs on, the
// session switches to the fallback model and the model is told, so it decides whether to
// carry on there or to wait for the limit. On the fallback, it switches back once that
// limit has room again – silently: the next block says so. A turn the API ended (the
// limit ran out mid-turn) takes a fresh server reading first.
async function autoFallback($: EngineInterface, failed: boolean): Promise<void> {
  if (busy || pending || awaiting) return
  if (failed) await refreshLimits($, { demand: true })
  const model = await sessionModel($)
  if (!model || busy) return
  await ensureSettings($)
  const now = await $.clock.now()
  const readings = limitsNow((await $.session.usage()).rateLimits, now)
  if (fallback) {
    if (model !== fallback.to) return setFallback($, null) // switched by hand: CTM leaves it be
    if (watches.has(fallback.kind)) return // the wake-up switches back when it fires
    const why = fallbackFree(fallback, readings, now)
    if (why) fallbackNote = await switchBack($, why)
    else await saveFallback($)
    return
  }
  const past = pastMarks(readings, now, undefined, model).find(p => p.pause === 'model')
  const target = past ? fallbackTarget(model, now) : null
  if (!past || !target) return
  const sw = await switchModel($, target)
  const to = await sessionModel($)
  const switched = sw.ok && to !== null && to !== model
  if (switched) await setFallback($, { from: model, to: to!, kind: past.kind, mark: past.mark, resetsAt: past.resetsAt, at: now })
  else fallbackFailedAt = now
  toast($, switched ? `CTM: ${limitName(past.kind)} at ${fmtPercent(past.percent)} – switched to ${to}` : `CTM: automatic fallback to ${target} failed`)
  lastSent.set('main', now)
  busy = true // until turn.start / turn.complete take over
  try {
    await submitOwn($, 'model fallback', await fallbackMessage($, past, model, switched ? to : null, target, failed, now))
  } catch {
    busy = false
  }
}

// While the session is idle on the fallback: once the limit's known reset has passed, a
// server reading, and back to the old model if it has room – no turn starts for it.
async function fallbackTick($: EngineInterface): Promise<void> {
  const f = fallback
  if (!f || busy || pending || awaiting || watches.has(f.kind) || f.resetsAt === null) return
  const now = await $.clock.now()
  if (now < f.resetsAt || now - lastFallbackCheckAt < intervalMs()) return
  lastFallbackCheckAt = now
  if (now - newestReadingAt() >= USAGE_GAP_MS) await refreshLimits($, { join: true })
  if (busy || fallback !== f) return
  if ((await sessionModel($)) !== f.to) return setFallback($, null)
  const at = await $.clock.now()
  const why = fallbackFree(f, limitsNow((await $.session.usage()).rateLimits, at), at)
  if (why) fallbackNote = await switchBack($, why)
}

// ---------------------------------------------------------------- The ticker

// Every IDLE_TICK_MS: the server reading something waits on, then the wake-up checks
// and the idle updates – one after the other, so a wake-up marks the model busy before an
// idle update could follow it. One tick at a time; the heartbeat goes on even while one
// still runs.
async function tick($: EngineInterface): Promise<void> {
  lastTickAt = await $.clock.now()
  if (ticking) return
  ticking = true
  try {
    await refreshWhileWaited($)
    await watchTick($)
    await fallbackTick($)
    await idleTick($)
    // The pane's figures move with the readings and the clock.
    if (paneOpened) await refreshPane($)
  } catch {
    // the next tick tries again
  } finally {
    ticking = false
  }
}

// The ticker runs from session.start, which the engine raises again in a fresh copy of
// the module – a reload of the mod, or a hooks worker it replaced (a crash, a runaway
// plugin): such a copy starts over, its variables and timers gone, so it takes the armed
// wake-ups and idle updates back from $.state. Every other hook makes sure as well, in
// case the timer was dropped. Never throws.
async function ensureRunning($: EngineInterface): Promise<void> {
  try {
    if (!restored) {
      restored = true
      await restoreState($)
    } else if (resave) {
      resave = false // /clear gave the session a new id: keep them under it
      await saveWatches($)
      await saveIdle($)
      await saveFallback($)
    }
    const now = await $.clock.now()
    if (ticker && now - lastTickAt < TICK_DEAD_MS) return
    ticker?.cancel()
    lastTickAt = now
    ticker = $.clock.every(IDLE_TICK_MS, () => void tick($))
  } catch {
    // the next hook tries again
  }
}

const WAKEUPS = { plugin: 'ctm', key: 'wakeups' } as const
const IDLE_UPDATES = { plugin: 'ctm', key: 'idleUpdates' } as const
const BRIEFING = { plugin: 'ctm', key: 'briefing' } as const
const FALLBACK = { plugin: 'ctm', key: 'fallback' } as const
const OWN_SWITCH = { plugin: 'ctm', key: 'ownSwitch' } as const

async function sessionId($: EngineInterface): Promise<string> {
  return (await safe(() => $.session.id())) ?? ''
}

async function saveWatches($: EngineInterface): Promise<void> {
  const kept: KeptWakeups = { session: await sessionId($), watches: [...watches.values()].map(w => ({ ...w })) }
  await safe(() => $.state.set(WAKEUPS, kept))
}

async function saveIdle($: EngineInterface): Promise<void> {
  const kept: KeptIdleUpdates = { session: await sessionId($), idle: idle ? { ...idle } : null }
  await safe(() => $.state.set(IDLE_UPDATES, kept))
}

// What the previous copy of the module kept for this session – only this session's;
// what this copy already holds wins. Taken back, they start from now: the turn that may
// be running went to the old copy, so the first check and idle update wait an interval.
async function restoreState($: EngineInterface): Promise<void> {
  const session = await sessionId($)
  const kept = (await safe(() => $.state.get(WAKEUPS)))?.value as Partial<KeptWakeups> | undefined
  let any = false
  if (watches.size === 0 && kept?.session === session && Array.isArray(kept.watches)) {
    for (const w of kept.watches as Partial<LimitWatch>[]) {
      if (!w || typeof w.kind !== 'string' || !(isLimitKind(w.kind) || w.kind.startsWith(SCOPED)) || typeof w.below !== 'number') continue
      watches.set(w.kind, {
        kind: w.kind,
        below: w.below,
        note: typeof w.note === 'string' ? w.note : '',
        resetsAt: typeof w.resetsAt === 'number' ? w.resetsAt : null,
      })
      any = true
    }
  }
  const keptIdle = (await safe(() => $.state.get(IDLE_UPDATES)))?.value as Partial<KeptIdleUpdates> | undefined
  if (idle === null && keptIdle?.session === session && keptIdle.idle && typeof keptIdle.idle === 'object') {
    const until = keptIdle.idle.until
    idle = { until: typeof until === 'number' ? until : null }
    any = true
  }
  if (any) {
    const now = await $.clock.now()
    lastWatchCheckAt = now
    lastTurnEndAt = Math.max(lastTurnEndAt, now)
  }
  // A copy that came in mid-session may see no prompt.compose for a while (the engine
  // need not render the system prompt anew): what an earlier copy saw still holds.
  const keptBriefing = (await safe(() => $.state.get(BRIEFING)))?.value as Partial<KeptBriefing> | undefined
  if (keptBriefing?.session === session && keptBriefing.composed === true) composed = true
  // The session runs on the fallback model still: the switch back stays due.
  const keptFallback = (await safe(() => $.state.get(FALLBACK)))?.value as Partial<KeptFallback> | undefined
  const f = keptFallback?.session === session ? (keptFallback.fallback as Partial<Fallback> | null | undefined) : null
  if (fallback === null && f && typeof f.from === 'string' && typeof f.to === 'string' && typeof f.kind === 'string' && typeof f.mark === 'number') {
    fallback = { from: f.from, to: f.to, kind: f.kind, mark: f.mark, resetsAt: typeof f.resetsAt === 'number' ? f.resetsAt : null, at: typeof f.at === 'number' ? f.at : 0 }
  }
}

// A subagent's settings call: only its own pause thresholds, which apply to it alone.
async function changeAgentLimits($: EngineInterface, agent: string, change: SettingsChange): Promise<string> {
  const others = (['intervalMinutes', 'compactThreshold', 'modelPauseAt', 'fallbackModel'] as const).filter(k => k in change)
  if (others.length > 0) {
    return (
      `CTM: ${others.join(', ')} ${others.length > 1 ? 'are' : 'is'} the main agent's to set; a subagent can set only ` +
      'its own fiveHourPauseAt / sevenDayPauseAt.'
    )
  }
  const own = { ...(agentPauseAt.get(agent) ?? {}) }
  for (const [key, kind] of [
    ['fiveHourPauseAt', 'five_hour'],
    ['sevenDayPauseAt', 'seven_day'],
  ] as const) {
    if (!(key in change)) continue
    const v = change[key]
    if (v === null || v === 'default') delete own[kind]
    else {
      const n = v === 'off' ? 0 : Number(String(v).replace('%', ''))
      if (!Number.isFinite(n) || n < 0 || n > 100) return `CTM: ${key} must be a percent from 1 to 100, "off" (0) or null.`
      own[kind] = n
    }
  }
  if (Object.keys(own).length > 0) agentPauseAt.set(agent, own)
  else agentPauseAt.delete(agent)
  lastSent.set(agent, await $.clock.now())
  const mine = agentPauseAt.get(agent)
  return [
    mine ? `Your own pause thresholds: ${describeAgentLimits(mine)}.` : 'You follow the common pause thresholds.',
    '',
    await report($, 'settings', agent),
  ].join('\n')
}

// ---------------------------------------------------------------- The /ctm pane

// One page: the context and every limit as a bar with its mark, then the settings, each a
// field (Enter saves) with − and + beside it; mobile draws no fields, so − and + are its way.
const PANE = 'ctm'
const PANE_COLUMNS = 80
const PANE_MAX_ROWS = 34
const PANE_KEYS: Record<PaneSettingKey, keyof SettingsChange> = {
  interval: 'intervalMinutes',
  compact: 'compactThreshold',
  pause5h: 'fiveHourPauseAt',
  pause7d: 'sevenDayPauseAt',
  pausemodel: 'modelPauseAt',
}
const PANE_PAUSE = { pause5h: 'five_hour', pause7d: 'seven_day', pausemodel: 'model' } as const
const COMPACT_STEP = 50_000
// − below this turns a pause threshold off; + from off starts here.
const PAUSE_LOWEST = 50
const PAUSE_FIRST = 90

type Lang = 'en' | 'de'
const EN = {
  title: 'CTM – context and limits',
  opened: 'CTM pane opened: the figures with their marks, and the settings to change. /ctm show prints the settings as text.',
  asOf: (at: string) => `Figures as of ${at}`,
  context: 'Context',
  contextDetail: (used: string, window: string) => `${used} of ${window} tokens`,
  compactAt: (t: string) => `compact reminder from ${t}`,
  compactOff: 'no compact reminder',
  autoAt: (t: string) => `auto-compact at ${t}`,
  fiveHour: '5-hour',
  sevenDay: '7-day',
  modelLimit: (m: string) => `${m} (7-day)`,
  resets: (at: string, inn: string) => `resets ${at} (in ${inn})`,
  resetSince: (at: string) => `window reset ${at} – the figure is from before`,
  asOfShort: (at: string) => `as of ${at}`,
  pauseFrom: (p: string) => `pause from ${p}`,
  safety: (p: string) => `safety net ${p}`,
  otherModel: "another model's limit – it does not hold this session back",
  noLimits: 'Limits: no reading yet (right after an account switch, or not signed in with a subscription).',
  settings: 'Settings',
  settingsHint: 'Enter saves · "default" goes back to the default · "off" turns it off · − and + step it',
  settingsHintMobile: 'Step a value with − and +, or type e.g. /ctm pause5h 90 · /ctm compact 300k · /ctm interval 5.',
  interval: 'Update interval',
  compact: 'Compact threshold',
  pause5h: 'Pause at 5-hour',
  pause7d: 'Pause at 7-day',
  pausemodel: 'Pause at model limit',
  minutes: (n: number) => `${n} min`,
  unitMinutes: 'min',
  defaultMark: '(default)',
  isDefault: (s: string) => `${s} (default)`,
  off: 'off',
  offSafety: (p: string) => `off (safety net ${p})`,
  notSet: 'not set',
  save: 'save',
  readAnew: 'Read the limits anew',
  reading: 'Reading the limits from the server …',
  read: 'Limits read anew.',
  saved: (what: string) => `Saved: ${what}.`,
  notSaved: (err: string) => `Not saved: ${err}`,
  unchanged: (what: string) => `Unchanged: ${what}.`,
}
const DE: typeof EN = {
  title: 'CTM – Kontext und Limits',
  opened: 'CTM-Pane geöffnet: die Werte mit ihren Marken und die Einstellungen zum Ändern. /ctm show gibt die Einstellungen als Text aus.',
  asOf: at => `Stand ${at}`,
  context: 'Kontext',
  contextDetail: (used, window) => `${used} von ${window} Tokens`,
  compactAt: t => `Compact-Erinnerung ab ${t}`,
  compactOff: 'keine Compact-Erinnerung',
  autoAt: t => `Auto-Compact bei ${t}`,
  fiveHour: '5 Stunden',
  sevenDay: '7 Tage',
  modelLimit: m => `${m} (7 Tage)`,
  resets: (at, inn) => `Reset ${at} (in ${inn})`,
  resetSince: at => `Fenster ${at} zurückgesetzt – der Wert ist von vorher`,
  asOfShort: at => `Stand ${at}`,
  pauseFrom: p => `Pause ab ${p}`,
  safety: p => `Notbremse ${p}`,
  otherModel: 'Limit eines anderen Modells – hält diese Sitzung nicht an',
  noLimits: 'Limits: noch kein Wert (gleich nach einem Kontowechsel, oder ohne Abo angemeldet).',
  settings: 'Einstellungen',
  settingsHint: 'Enter speichert · „default“ = zurück zum Standard · „aus“ schaltet ab · − und + ändern in Schritten',
  settingsHintMobile: 'Werte mit − und + ändern, oder z. B. /ctm pause5h 90 · /ctm compact 300k · /ctm interval 5 tippen.',
  interval: 'Intervall der Updates',
  compact: 'Compact-Schwelle',
  pause5h: 'Pause bei 5 Stunden',
  pause7d: 'Pause bei 7 Tagen',
  pausemodel: 'Pause bei Modell-Limit',
  minutes: n => `${n} Min.`,
  unitMinutes: 'Min.',
  defaultMark: '(Standard)',
  isDefault: s => `${s} (Standard)`,
  off: 'aus',
  offSafety: p => `aus (Notbremse ${p})`,
  notSet: 'nicht gesetzt',
  save: 'speichern',
  readAnew: 'Limits neu lesen',
  reading: 'Lese die Limits vom Server …',
  read: 'Limits neu gelesen.',
  saved: what => `Gespeichert: ${what}.`,
  notSaved: err => `Nicht gespeichert: ${err}`,
  unchanged: what => `Unverändert: ${what}.`,
}
const PANE_TEXT: Record<Lang, typeof EN> = { en: EN, de: DE }
const DE_DAYS: Record<string, string> = { Sun: 'So', Mon: 'Mo', Tue: 'Di', Wed: 'Mi', Thu: 'Do', Fri: 'Fr', Sat: 'Sa' }

const EMPTY_PANE: PaneView = { at: '', bars: [], noLimits: '', settings: [], last: '', lastFailed: false }
const paneView = atom({ plugin: 'ctm', key: 'pane' } as const, EMPTY_PANE, { shape: 'pane-1' })
let paneLang: Lang = 'en'
let paneOpened = false // the pane was drawn in this session: the ticker keeps its figures current
let paneLast = { text: '', failed: false }
// The engine empties a field on Enter and keeps it so while the same field is drawn: after a
// save the field is drawn anew (a new key), holding the value saved.
const paneFieldGen = new Map<PaneSettingKey, number>()
const fieldKey = (key: PaneSettingKey) => `set:${key}${paneFieldGen.get(key) ? `:${paneFieldGen.get(key)}` : ''}`

function langOf(v: unknown): Lang | null {
  const s = String(v ?? '').trim().toLowerCase()
  if (!s || s === 'c' || s === 'posix' || s.startsWith('c.')) return null
  return s.startsWith('de') || s.startsWith('german') ? 'de' : 'en'
}

// Claude Code's language setting, else the locale.
async function resolvePaneLang($: EngineInterface): Promise<Lang> {
  const setting = await safe(() => $.settings.read({ key: 'language' }))
  const chosen = langOf(typeof setting === 'string' ? setting : '')
  if (chosen) return chosen
  for (const v of [await safe(() => $.env.get('LC_ALL')), await safe(() => $.env.get('LC_MESSAGES')), await safe(() => $.env.get('LANG'))]) {
    const l = langOf(v)
    if (l) return l
  }
  return 'en'
}

function paneClock(ms: number, ref: number): string {
  const s = fmtClock(ms, ref)
  return paneLang === 'de' ? s.replace(/^(Sun|Mon|Tue|Wed|Thu|Fri|Sat)\b/, d => DE_DAYS[d] ?? d) : s
}

function paneSettings(): PaneSetting[] {
  const t = PANE_TEXT[paneLang]
  const ct = compactThresholdSetting()
  const parsed = parseThreshold(ct)
  const compactShown = ct === 'off' ? t.off : parsed ? fmtThreshold(parsed) : t.notSet
  const pause = (key: keyof typeof PANE_PAUSE): PaneSetting => {
    const kind = PANE_PAUSE[key]
    const v = pauseAt(kind)
    const safetyNet = fmtPercent(FALLBACK_PAUSE_AT[kind])
    return {
      key,
      name: t[key],
      shown: v > 0 ? fmtPercent(v) : t.offSafety(safetyNet),
      raw: v > 0 ? String(v) : t.off,
      extra: v > 0 ? '%' : t.safety(safetyNet),
    }
  }
  const intervalDefault = settings?.intervalMinutes === undefined
  const compactDefault = settings?.compactThreshold === undefined && parsed !== null
  return [
    {
      key: 'interval',
      name: t.interval,
      shown: intervalDefault ? t.isDefault(t.minutes(intervalMinutes())) : t.minutes(intervalMinutes()),
      raw: String(intervalMinutes()),
      extra: intervalDefault ? t.isDefault(t.unitMinutes) : t.unitMinutes,
    },
    {
      key: 'compact',
      name: t.compact,
      shown: compactDefault ? t.isDefault(compactShown) : compactShown,
      raw: ct === 'off' ? t.off : parsed ? fmtThreshold(parsed) : '',
      extra: compactDefault ? t.defaultMark : ct !== 'off' && !parsed ? t.notSet : '',
    },
    pause('pause5h'),
    pause('pause7d'),
    pause('pausemodel'),
  ]
}

// What the pane draws, from the figures the blocks go by.
async function buildPane($: EngineInterface): Promise<PaneView> {
  const t = PANE_TEXT[paneLang]
  await ensureTimeZone($)
  await ensureSettings($)
  const now = await $.clock.now()
  const u = await $.session.usage({ breakdown: 'summary' })
  const c = u.context
  const clock = (ms: number) => paneClock(ms, now)
  const bars: PaneBar[] = []

  const ct = parseThreshold(compactThresholdSetting())
  const ctTokens = ct ? thresholdTokens(ct, c.window) : null
  const auto = c.breakdown?.autoCompactThreshold
  const percent = c.percent ?? (c.tokens !== undefined && c.window > 0 ? Math.round((c.tokens / c.window) * 100) : 0)
  bars.push({
    key: 'context',
    name: t.context,
    percent,
    text: c.tokens === undefined ? '?' : fmtPercent(percent),
    detail: [
      t.contextDetail(c.tokens === undefined ? '?' : fmtTokens(c.tokens), fmtTokens(c.window)),
      ct ? t.compactAt(fmtThreshold(ct)) : t.compactOff,
      ...(auto !== undefined ? [t.autoAt(fmtTokens(auto))] : []),
    ].join(' · '),
    mark: ctTokens !== null && c.window > 0 ? Math.min(100, (ctTokens / c.window) * 100) : 0,
    tone: ctTokens === null || c.tokens === undefined ? 'ok' : c.tokens >= ctTokens ? 'full' : c.tokens >= 0.8 * ctTokens ? 'high' : 'ok',
  })

  const rateLimits = limitsNow(u.rateLimits, now).filter(r => isLimitKind(r.kind) || r.kind.startsWith(SCOPED))
  const model = rateLimits.some(r => r.kind.startsWith(SCOPED)) ? await sessionModel($) : null
  for (const r of rateLimits) {
    const pause: PauseKind | null = isLimitKind(r.kind) ? r.kind : isLimitOfModel(r.kind, model) ? 'model' : null
    const own = pause ? pauseAt(pause) : 0
    const mark = pause ? (own > 0 ? own : FALLBACK_PAUSE_AT[pause]) : 0
    const stale = readingIsStale(r, now)
    const p = stale ? 0 : Math.max(0, Math.min(100, r.percentUsed))
    const parts: string[] = []
    if (r.resetsAt) {
      const at = Date.parse(r.resetsAt)
      parts.push(stale ? t.resetSince(clock(at)) : t.resets(clock(at), fmtSpan(now, at)))
    }
    parts.push(pause ? (own > 0 ? t.pauseFrom(fmtPercent(own)) : t.safety(fmtPercent(mark))) : t.otherModel)
    if (r.asOf !== undefined) parts.push(t.asOfShort(clock(r.asOf)))
    bars.push({
      key: r.kind,
      name: r.kind === 'five_hour' ? t.fiveHour : r.kind === 'seven_day' ? t.sevenDay : t.modelLimit(r.kind.slice(SCOPED.length)),
      percent: p,
      text: fmtPercent(r.percentUsed),
      detail: parts.join(' · '),
      mark,
      tone: mark ? (p >= mark ? 'full' : p >= mark - 10 ? 'high' : 'ok') : p >= FALLBACK_PAUSE_AT.model ? 'full' : p >= 80 ? 'high' : 'ok',
    })
  }

  return {
    at: clock(now),
    bars,
    noLimits: rateLimits.length === 0 ? t.noLimits : '',
    settings: paneSettings(),
    last: paneLast.text,
    lastFailed: paneLast.failed,
  }
}

// Writes the pane's figures; a write that changes nothing redraws nothing.
async function refreshPane($: EngineInterface): Promise<PaneView> {
  const view = await buildPane($)
  await update($, paneView, prev => (JSON.stringify(prev) === JSON.stringify(view) ? prev : view))
  return view
}

// Opens the pane; false where no surface draws one.
async function openPane($: EngineInterface): Promise<boolean> {
  paneLang = await resolvePaneLang($)
  paneLast = { text: '', failed: false }
  const view = await refreshPane($)
  const rows = Math.min(PANE_MAX_ROWS, 14 + 3 * view.bars.length + view.settings.length)
  const r = await safe(() => $.ui.open({ id: PANE, title: PANE_TEXT[paneLang].title, focus: true, closeOnEscape: true, rows, columns: PANE_COLUMNS }))
  if (r?.isPlaced === true) paneOpened = true
  return r?.isPlaced === true
}

// What − or + makes of a setting; undefined where it stays as it is.
function steppedValue(key: PaneSettingKey, dir: 1 | -1): unknown {
  if (key === 'interval') {
    const n = clampInterval(intervalMinutes() + dir)
    return n === intervalMinutes() ? undefined : n
  }
  if (key === 'compact') {
    const t = parseThreshold(compactThresholdSetting())
    if (!t) return dir > 0 ? DEFAULT_COMPACT_THRESHOLD : undefined
    if ('percent' in t) {
      const p = Math.min(100, Math.max(5, Math.round(t.percent / 5) * 5 + 5 * dir))
      return p === t.percent ? undefined : `${p}%`
    }
    const n = Math.max(COMPACT_STEP, Math.round(t.tokens / COMPACT_STEP) * COMPACT_STEP + COMPACT_STEP * dir)
    return n === t.tokens ? undefined : n
  }
  const v = pauseAt(PANE_PAUSE[key])
  if (v <= 0) return dir > 0 ? PAUSE_FIRST : undefined
  const n = v + dir
  if (n > 100) return undefined
  return n < PAUSE_LOWEST ? 'off' : n
}

// A change made in the pane: saved as /ctm saves it, said in the pane, and told to the
// model with a block, so a threshold it already passed shows at once.
async function paneChange($: EngineInterface, key: PaneSettingKey, value: unknown): Promise<void> {
  const t = PANE_TEXT[paneLang]
  const describe = () => {
    const s = paneSettings().find(x => x.key === key)
    return s ? `${s.name} ${s.shown}` : key
  }
  if (value === undefined) {
    paneLast = { text: t.unchanged(describe()), failed: false }
    await refreshPane($)
    return
  }
  const err = await changeSettings($, { [PANE_KEYS[key]]: value })
  paneLast = err ? { text: t.notSaved(err), failed: true } : { text: t.saved(describe()), failed: false }
  await refreshPane($)
  if (err) return
  const answer = await settingsAnswer($, true)
  lastSent.set('main', await $.clock.now())
  await safe(() =>
    $.session.append({ message: { type: 'user', content: [{ type: 'text', text: `[The user changed the CTM settings in the /ctm pane.]\n${answer}` }] } } as never),
  )
}

// What the person typed into a field: "default" goes back, "aus" is German for off.
function typedValue(raw: string): unknown {
  const v = raw.trim().toLowerCase()
  if (!v) return undefined
  if (v === 'default' || v === 'standard') return null
  if (v === 'aus') return 'off'
  return v.replace(/\s*(min\.?|minutes?|minuten)$/, '').replace(/\s+%$/, '%')
}

export const register: Register = (on, options) => {
  configIntervalMinutes = clampInterval(Number(options.intervalMinutes ?? 3) || 3)
  configCompactThreshold = String(options.compactThreshold ?? DEFAULT_COMPACT_THRESHOLD).trim().toLowerCase()
  const pct = (v: unknown) => Math.min(100, Math.max(0, Number(v ?? 0) || 0))
  configPauseAt = { five_hour: pct(options.fiveHourPauseAt), seven_day: pct(options.sevenDayPauseAt), model: pct(options.modelPauseAt) }
  const fb = String(options.fallbackModel ?? '').trim()
  configFallbackModel = !fb ? DEFAULT_FALLBACK_MODEL : ['off', 'aus', 'none'].includes(fb.toLowerCase()) || !isModelName(fb) ? 'off' : fb
  fallback = null
  fallbackNote = null
  fallbackFailedAt = Number.NEGATIVE_INFINITY
  lastFallbackCheckAt = Number.NEGATIVE_INFINITY
  settings = null
  lastNagAt = Number.NEGATIVE_INFINITY
  lastWatchCheckAt = 0
  watches.clear()
  agentPauseAt.clear()
  waitingAgents = 0
  ticker = null
  lastTickAt = Number.NEGATIVE_INFINITY
  ticking = false
  restored = false
  resave = false
  lastDrop = null
  sleeper = undefined
  composed = false
  stepped = false
  briefed = false
  toldNoCompose = false
  serverReading = null
  usageFetch = null
  lastUsageTryAt = Number.NEGATIVE_INFINITY
  usageFailures = 0
  usageBackoffUntil = 0
  usageError = null
  usageOff = undefined
  lastResponseAt = Number.NEGATIVE_INFINITY
  account = undefined
  accountSwitchedAt = Number.NEGATIVE_INFINITY
  interactive = false
  configPath = undefined
  ownSwitch = null
  ownSwitchSeen = null
  stepsOut = new Map()
  oldStepBackAt = Number.NEGATIVE_INFINITY
  switcher = null
  cooldownMs = Math.max(0, Number(options.resetCooldownMinutes ?? 10)) * MINUTE
  effortCooldownMs = Math.max(0, Number(options.effortCooldownMinutes ?? 10)) * MINUTE
  attachToPrompts = options.attachToPrompts !== false
  configuredTimeZone = String(options.timeZone ?? '')
  timeZone = null
  paneLang = 'en'
  paneOpened = false
  paneLast = { text: '', failed: false }
  paneFieldGen.clear()

  // ---------------------------------------------------------------- Session

  on('session.start', async ($, e, next) => {
    await $.tool.register({
      name: 'status',
      description:
        'CTM: Returns the current CTM block – context window fill and auto-compact threshold, the 5-hour and ' +
        '7-day rate limits with reset times, and how each changed since your previous CTM block. Once the ' +
        'newest reading of the limits is 3 min old they are read anew from the server first; refresh=true does so at once.',
      inputSchema: {
        type: 'object',
        properties: {
          refresh: {
            type: 'boolean',
            description:
              'true: read the 5-hour and 7-day limits anew from the server first (a few seconds, no tokens) – ' +
              'e.g. when a reading is marked "as of" or is from before its window reset. At most every 30 s.',
          },
        },
        additionalProperties: false,
      },
      isDeferred: false,
    })
    await $.tool.register({
      name: 'idle_updates',
      description:
        'CTM: Turns updates while you are idle on or off for this session. When on, you get the current ' +
        `figures at the update interval (default ${configIntervalMinutes} min; see ${T_SETTINGS}) even when you are ` +
        'doing nothing. ' +
        'WARNING: every idle update starts a new turn and uses quota. Only turn it on while you are waiting ' +
        'for something (e.g. a limit reset), and bound it with maxMinutes. While you work you get updates ' +
        'on tool results anyway.',
      inputSchema: {
        type: 'object',
        properties: {
          enabled: { type: 'boolean' },
          maxMinutes: { type: 'number', minimum: 1, description: 'Turns itself off after this. Omit = until turned off.' },
        },
        required: ['enabled'],
        additionalProperties: false,
      },
      isDeferred: false,
    })
    await $.tool.register({
      name: 'reset',
      description:
        'CTM: Schedules a compact or a clear of your conversation for the END of your current turn. Afterwards ' +
        'you automatically receive resumePrompt as a new message and continue with it. Finish your answer ' +
        'promptly after calling this.\n' +
        '- mode "compact": the conversation is summarized. "instructions" (required) tells the summarizer ' +
        'what it must keep.\n' +
        '- mode "clear": the conversation is deleted COMPLETELY; only resumePrompt survives.\n' +
        'The resumePrompt is the one thing you can rely on afterwards – a summary can lose details, a clear ' +
        'loses everything. Write it so a fresh you can carry on from it alone, structured as:\n' +
        '1. Next step: exactly what to continue with.\n' +
        '2. Key facts: goal, current state, decisions taken and why, open items, relevant files, paths, ' +
        'commands, IDs.\n' +
        '3. Rules: every important rule, constraint and preference you were given (by the user, CLAUDE.md, ' +
        'the task) – verbatim where the wording matters.\n' +
        'There is NO length limit on resumePrompt or instructions: be complete rather than short. Either put ' +
        'everything directly into the resumePrompt, or write the details to a file and give its exact path in ' +
        'the resumePrompt (with the next step and a pointer to read the file first). ' +
        `At least ${cooldownMs / MINUTE} minutes must pass between two resets. Main agent only.`,
      inputSchema: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['compact', 'clear'] },
          instructions: {
            type: 'string',
            description:
              'Required for compact, no length limit: what the summary must keep (goal, state, decisions, open ' +
              'items, files, rules).',
          },
          resumePrompt: {
            type: 'string',
            description:
              'Required, no length limit: the message you continue with after the reset – next step, key ' +
              'facts, and every important rule; or the next step plus the exact path of a file holding them.',
          },
        },
        required: ['mode', 'resumePrompt'],
        additionalProperties: false,
      },
      isDeferred: false,
    })
    await $.tool.register({
      name: 'settings',
      description:
        'CTM: Shows or changes the CTM settings (kept across sessions). Call without arguments to see them. ' +
        'Change them when the user asks or agrees, or on your own judgement where the user left it to you. ' +
        'null resets a setting to its default.\n' +
        `- intervalMinutes (1–${MAX_INTERVAL_MINUTES}): how often CTM blocks come while you work and, with idle ` +
        'updates on, while you are idle.\n' +
        '- compactThreshold: context size from which the blocks remind you to compact when your task allows it – ' +
        `tokens ("300k", 300000) or a percent of the window ("30%"); default ${DEFAULT_COMPACT_THRESHOLD}; "off" = the ` +
        'user does not want one.\n' +
        '- fiveHourPauseAt / sevenDayPauseAt (percent, "off"): from this usage on, the blocks ask you to pause ' +
        `and wait for the limit with ${T_WAKEUP}.\n` +
        '- modelPauseAt (percent, "off"): the same for the weekly limit of the model you run on (e.g. the "7-day Fable ' +
        'limit"), where the account has one – past it the blocks ask you to carry on with another model or account, or to pause.\n' +
        `- fallbackModel (alias or model ID, "off"; default ${DEFAULT_FALLBACK_MODEL}): past that limit CTM switches the ` +
        'session to this model at the end of the turn, and back once the limit has room again. "off" only when the user ' +
        'wants the session to stay on its model.\n' +
        'A subagent can set only its own fiveHourPauseAt / sevenDayPauseAt: they apply to it alone.',
      inputSchema: {
        type: 'object',
        properties: {
          intervalMinutes: { type: ['number', 'null'], minimum: 1, maximum: MAX_INTERVAL_MINUTES },
          compactThreshold: { type: ['string', 'number', 'null'], description: '"300k", 300000, "30%", "off" or null.' },
          fiveHourPauseAt: { type: ['number', 'string', 'null'], description: 'Percent 1–100, "off" or null.' },
          sevenDayPauseAt: { type: ['number', 'string', 'null'], description: 'Percent 1–100, "off" or null.' },
          modelPauseAt: { type: ['number', 'string', 'null'], description: 'Percent 1–100, "off" or null.' },
          fallbackModel: { type: ['string', 'null'], description: 'A model alias or full model ID, "off" or null.' },
        },
        additionalProperties: false,
      },
      isDeferred: false,
    })
    await $.tool.register({
      name: 'limit_wakeup',
      description:
        'CTM: Arms a wake-up for when a rate limit is back below a mark – after its window resets or once it ' +
        'drops. CTM checks at the update interval while you are idle and then sends you a message, so you can ' +
        'pause: first finish anything that must not be left half-done, then call this and end your turn. Use it when a block says a limit is past your pause threshold, ' +
        'or on your own ("wake me when the 5-hour window has reset"). One wake-up per limit; arming again ' +
        'replaces it, cancel=true removes it. From a subagent it waits right in the call instead and returns ' +
        'once the limit is back below – then carry on.',
      inputSchema: {
        type: 'object',
        properties: {
          limit: {
            type: 'string',
            enum: ['five_hour', 'seven_day', 'model'],
            description: '"model": the weekly limit of the model you run on (e.g. the "7-day Fable limit"); main agent only.',
          },
          belowPercent: {
            type: 'number',
            minimum: 1,
            maximum: 100,
            description:
              'Wake when usage is below this. Default: the pause threshold of that limit, else the built-in ' +
              'safety threshold (5-hour 95%, 7-day 97%, model 97%).',
          },
          note: { type: 'string', description: 'Optional: what to continue with, sent back with the wake-up.' },
          cancel: { type: 'boolean' },
        },
        required: ['limit'],
        additionalProperties: false,
      },
      isDeferred: false,
    })
    await $.tool.register({
      name: 'models',
      description:
        'CTM: Shows your current model and the models you can switch to (aliases such as sonnet, opus, haiku, ' +
        `their [1m] variants, or a full model ID). Switch with ${T_SWITCH}.`,
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      isDeferred: false,
    })
    await $.tool.register({
      name: 'switch_model',
      description:
        'CTM: Schedules a switch of your model for the END of your current turn – for this session only. ' +
        'Afterwards you automatically receive resumePrompt as a new message (with the model you now run on) and ' +
        'continue with it. Finish your answer promptly after calling this. ' +
        `See ${T_MODELS} for the current model and what is available.\n` +
        '- Use a smaller model (e.g. haiku, sonnet) for simple, routine work or when the limits run high, a larger ' +
        'one (e.g. opus) for hard problems.\n' +
        '- A switch rebuilds the prompt cache on the new model for the whole conversation. With a large context, ' +
        'combine it with reset "compact" (needs instructions) or "clear": the reset runs first, then the switch.\n' +
        '- If the host or a policy refuses the model, you stay on the current one and are told why, with your ' +
        'resumePrompt.\n' +
        `- Optional effort: set the effort for the new model in the same go (see ${T_EFFORT}).\n` +
        '- If the user told you to stay on a model, do not switch on your own.\n' +
        'Write the resumePrompt as for a reset: 1. next step, 2. key facts, 3. every important rule – no length ' +
        'limit; or the next step plus the exact path of a file holding the rest. ' +
        `Shares the ${cooldownMs / MINUTE}-minute minimum gap with ${T_RESET}. Main agent only.`,
      inputSchema: {
        type: 'object',
        properties: {
          model: { type: 'string', description: `An alias or full model ID, as ${T_MODELS} lists them.` },
          resumePrompt: {
            type: 'string',
            description:
              'Required, no length limit: the message you continue with after the switch – next step, key facts, ' +
              'and every important rule; or the next step plus the exact path of a file holding them.',
          },
          reset: {
            type: 'string',
            enum: ['compact', 'clear'],
            description: 'Optional: compact or clear the conversation first, then switch.',
          },
          instructions: {
            type: 'string',
            description: 'Required with reset "compact": what the summary must keep.',
          },
          effort: {
            type: 'string',
            enum: EFFORT_LEVELS,
            description: 'Optional: the effort level to set after the switch.',
          },
        },
        required: ['model', 'resumePrompt'],
        additionalProperties: false,
      },
      isDeferred: false,
    })
    await $.tool.register({
      name: 'set_effort',
      description:
        'CTM: Changes how long you think (your reasoning effort) from the END of your current turn on – for this ' +
        'session only – then you automatically get a message and carry on (with resumePrompt if you give one). ' +
        'Finish your answer promptly after calling this. ' +
        `See ${T_MODELS} for your current effort and the levels your model supports.\n` +
        '- Raise it (high, xhigh, max) when your solutions stay half-baked, you keep going in circles, or the ' +
        'problem turns out harder than it looked. Lower it (low, medium) for simple, routine work – it saves time ' +
        'and quota. "auto" hands the choice back to Claude Code.\n' +
        '- If the user told you to keep a certain effort, do not change it on your own.\n' +
        `At least ${effortCooldownMs / MINUTE} minutes between two effort changes. Main agent only.`,
      inputSchema: {
        type: 'object',
        properties: {
          level: { type: 'string', enum: EFFORT_LEVELS },
          resumePrompt: {
            type: 'string',
            description:
              'Optional: what to continue with once the new effort is in place. Your conversation stays as it is, ' +
              'so the next step is enough. Left out: you are told to carry on where you left off.',
          },
        },
        required: ['level'],
        additionalProperties: false,
      },
      isDeferred: false,
    })
    await $.tool.register({
      name: 'set_ultracode',
      description:
        'CTM: Turns Ultracode on or off from the END of your current turn on – for this session only – then you ' +
        'automatically get a message and carry on (with resumePrompt if you give one). Finish your answer promptly ' +
        'after calling this. Ultracode is the standing opt-in to multi-agent workflows: while it is on, you run a ' +
        'workflow for every substantive task. It does not depend on your effort; set that separately with ' +
        `${T_EFFORT}.\n` +
        '- Turn it on for work that gains from many agents: broad audits or reviews, migrations, research across ' +
        'many sources, hard problems that need independent attempts and adversarial checks.\n' +
        '- Turn it off for routine or conversational work, or when a limit runs high – workflows cost far more ' +
        'quota than working alone.\n' +
        '- If the user told you to keep Ultracode on or off, do not change it on your own.\n' +
        `At least ${effortCooldownMs / MINUTE} minutes between two Ultracode changes. Main agent only.`,
      inputSchema: {
        type: 'object',
        properties: {
          enabled: { type: 'boolean', description: 'true: Ultracode on; false: off.' },
          resumePrompt: {
            type: 'string',
            description:
              'Optional: what to continue with once Ultracode is on or off. Your conversation stays as it is, ' +
              'so the next step is enough. Left out: you are told to carry on where you left off.',
          },
        },
        required: ['enabled'],
        additionalProperties: false,
      },
      isDeferred: false,
    })
    await $.tool.register({
      name: 'remote_control_status',
      description:
        'CTM: Shows right now whether Remote Control is on (connected: the user can follow and steer this session ' +
        'from their phone or claude.ai/code), off, or not available in this session. Read-only; turn it on or off ' +
        `with ${T_REMOTE}.`,
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      isDeferred: false,
    })
    await $.tool.register({
      name: 'remote_control',
      description:
        'CTM: Turns Remote Control on or off at the END of your current turn – for this session only. Remote Control ' +
        'lets the user follow and steer this session from their phone or claude.ai/code. Afterwards you automatically ' +
        'get a message with the result and carry on (with resumePrompt if you give one). Finish your answer promptly ' +
        'after calling this.\n' +
        '- Use it when the user asks you to ("turn Remote Control off"), or when your instructions say to turn it on or ' +
        'off for certain work.\n' +
        '- If it fails (not available in this session, turned off by the organization, not signed in to claude.ai, ' +
        "...), the message gives the engine's answer verbatim: report it to the user and do not retry blindly.\n" +
        '- If Remote Control already is as asked, it stays so.\n' +
        'Joins a reset, model switch, effort or Ultracode change scheduled in the same turn and runs last. Main agent only.',
      inputSchema: {
        type: 'object',
        properties: {
          enabled: { type: 'boolean', description: 'true: Remote Control on; false: off.' },
          resumePrompt: {
            type: 'string',
            description:
              'Optional: what to continue with once Remote Control is on or off. Your conversation stays as it is, ' +
              'so the next step is enough. Left out: you are told to carry on where you left off.',
          },
        },
        required: ['enabled'],
        additionalProperties: false,
      },
      isDeferred: false,
    })
    await safe(() =>
      $.command.register({
        name: 'ctm',
        description:
          'CTM: /ctm opens a pane with the context, the limits and their marks, and the settings to change; ' +
          '/ctm show prints the settings · /ctm interval 5 · /ctm compact 300k|30%|off|default · ' +
          '/ctm pause5h 80|off|default · /ctm pause7d 90|off|default',
      }),
    )
    await ensureSettings($)
    ticker?.cancel()
    ticker = null
    interactive = e.isInteractive === true
    await ensureRunning($)
    await checkAccount($)
    return next(e)
  })

  // The model switch the model scheduled itself (switch_model) is its own decision:
  // confirmed here, so the engine does not stop at "Switch model? … the full history gets
  // re-read" with nobody there to answer. Only CTM's own /model while it runs; a settings
  // hook beneath that blocks or asks keeps its say.
  on('classic.PreModelSwitch', async ($, e, next) => {
    const asked = ownSwitch ?? (await keptOwnSwitch($))?.model ?? null
    if (asked === null) return next(e)
    const seen = { requested: e.requested_model ?? null, to: e.to_model, source: e.source }
    if (e.source !== 'command' || !isOwnSwitch(asked, e)) {
      await sawOwnSwitch($, { ...seen, answer: 'other' })
      return next(e)
    }
    const r = await next(e)
    if (r.block !== undefined || r.permissionDecision === 'deny' || r.permissionDecision === 'ask') {
      await sawOwnSwitch($, { ...seen, answer: 'beneath' })
      return r
    }
    await sawOwnSwitch($, { ...seen, answer: 'allow' })
    return { ...r, permissionDecision: 'allow', permissionDecisionReason: 'CTM: the model scheduled this switch itself (switch_model)' }
  })

  // /ctm – the person's own way to see and change the settings.
  on('command.run', { command: 'ctm' }, async ($, e) => {
    const [what = '', raw = ''] = e.args.trim().toLowerCase().split(/\s+/)
    const value = raw === 'default' ? null : raw
    const key = what === 'fallback' ? 'fallbackModel' : (PANE_KEYS as Record<string, keyof SettingsChange | undefined>)[what]
    if (what === 'show') {
      await ensureSettings($)
      return { text: describeSettings() }
    }
    if (what && (!key || raw === '')) {
      return {
        text:
          'Usage: /ctm (opens the pane) · /ctm show · /ctm interval 5 · /ctm compact 300k|30%|off|default · ' +
          '/ctm pause5h 80|off|default · /ctm pause7d 90|off|default · /ctm pausemodel 90|off|default · ' +
          '/ctm fallback opus|off|default',
      }
    }
    if (key) {
      const err = await changeSettings($, { [key]: value })
      if (err) return { text: `CTM: ${err}` }
      if (paneOpened) await safe(() => refreshPane($))
    } else {
      await ensureSettings($)
      // Alone it opens the pane; where no surface draws one, the settings as text.
      if (await openPane($)) return { text: PANE_TEXT[paneLang].opened }
      return { text: describeSettings() }
    }
    await refreshForBlock($)
    const answer = await settingsAnswer($, true)
    lastSent.set('main', await $.clock.now())
    return { text: answer, context: [`The user changed the CTM settings with /ctm.\n${answer}`] }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    // Mobile draws no text fields: − and + (or /ctm with a value) change the settings there.
    const Input = e.surface === 'mobile' ? null : $.ui.resolve(e).Input
    paneOpened = true
    const v = await read($, paneView)
    const t = PANE_TEXT[paneLang]
    const keyed = e.surface === 'terminal'
    const hint = (key: string) => (keyed ? [<Text dimColor>{` (${key})`}</Text>] : [])
    const columns = e.props.bodyColumns
    const nameWidth = Math.max(0, ...v.bars.map(b => b.name.length))
    const width = Math.max(8, Math.min(30, columns - nameWidth - 2 - 6))
    const TONE = { ok: 'success', high: 'warning', full: 'error' } as const
    // The used part in its tone, the rest dim, and ┃ where the mark sits.
    const bar = (b: PaneBar) => {
      const used = b.percent <= 0 ? 0 : Math.max(1, Math.min(width, Math.round((b.percent / 100) * width)))
      const markAt = b.mark > 0 ? Math.min(width - 1, Math.max(0, Math.round((b.mark / 100) * width) - 1)) : -1
      const out: ReturnType<typeof Text>[] = []
      const run = (from: number, to: number, filled: boolean) => {
        if (to > from) out.push(filled ? <Text color={TONE[b.tone]}>{'█'.repeat(to - from)}</Text> : <Text dimColor>{'░'.repeat(to - from)}</Text>)
      }
      if (markAt < 0) {
        run(0, used, true)
        run(used, width, false)
        return out
      }
      run(0, Math.min(used, markAt), true)
      run(Math.min(used, markAt), markAt, false)
      out.push(markAt < used ? <Text color={TONE[b.tone]} bold>{'┃'}</Text> : <Text>{'┃'}</Text>)
      run(markAt + 1, Math.max(used, markAt + 1), true)
      run(Math.max(used, markAt + 1), width, false)
      return out
    }
    const labelWidth = Math.max(0, ...v.settings.map(s => s.name.length))
    const step = (key: PaneSettingKey, dir: 1 | -1) => () => paneChange($, key, steppedValue(key, dir))
    const submit = (key: PaneSettingKey) => async (raw: string) => {
      paneFieldGen.set(key, (paneFieldGen.get(key) ?? 0) + 1)
      await paneChange($, key, typedValue(raw))
    }
    const refresh = async () => {
      paneLast = { text: t.reading, failed: false }
      await refreshPane($)
      const note = await refreshOnDemand($)
      paneLast = note ? { text: note, failed: true } : { text: t.read, failed: false }
      await refreshPane($)
    }
    return (
      <Box flexDirection="column">
        <Text dimColor>{t.asOf(v.at)}</Text>
        {v.bars.map(b => (
          <Box key={`bar:${b.key}`} flexDirection="column" marginTop={1}>
            <Text>
              <Text bold>{b.name.padEnd(nameWidth)}</Text>
              {'  '}
              {...bar(b)}
              {' '}
              {b.tone === 'ok' ? <Text>{b.text.padStart(5)}</Text> : <Text color={TONE[b.tone]}>{b.text.padStart(5)}</Text>}
            </Text>
            <Text dimColor wrap="wrap">{`  ${b.detail}`}</Text>
          </Box>
        ))}
        {...(v.noLimits ? [<Box key="no-limits" marginTop={1}><Text dimColor wrap="wrap">{v.noLimits}</Text></Box>] : [])}
        <Box flexDirection="column" marginTop={1}>
          <Text bold>{t.settings}</Text>
          <Text dimColor wrap="wrap">{Input ? t.settingsHint : t.settingsHintMobile}</Text>
        </Box>
        {v.settings.map(s => (
          <Box key={`setting:${s.key}`} flexDirection="row">
            <Button key={`down:${s.key}`} plain onPress={step(s.key, -1)}>{'[−]'}</Button>
            <Text>{' '}</Text>
            <Button key={`up:${s.key}`} plain onPress={step(s.key, 1)}>{'[+]'}</Button>
            <Text>{' '}</Text>
            {Input ? (
              <Box flexDirection="row">
                <Text>{`${s.name.padEnd(labelWidth)}  `}</Text>
                <Input key={fieldKey(s.key)} value={s.raw} submitLabel={t.save} onSubmit={submit(s.key)} />
              </Box>
            ) : (
              <Text>
                {s.name.padEnd(labelWidth)}
                {'  '}
                <Text bold>{s.shown}</Text>
              </Text>
            )}
            {Input && s.extra ? <Text dimColor>{` ${s.extra}`}</Text> : ''}
          </Box>
        ))}
        <Box flexDirection="column" marginTop={1}>
          <Box flexDirection="row">
            <Button key="refresh" hotkey="r" autoFocus onPress={refresh}>
              {t.readAnew}
              {...hint('r')}
            </Button>
          </Box>
          {v.last ? (
            <Text {...(v.lastFailed ? { color: 'error' as const } : {})} wrap="wrap" maxLines={3}>{`${v.lastFailed ? '✗' : '✓'} ${v.last}`}</Text>
          ) : (
            ''
          )}
        </Box>
      </Box>
    )
  })

  on('session.end', async ($, e, next) => {
    briefed = false // the context starts over
    if (e.reason === 'clear') {
      // /clear only ends the session formally; timer and state stay, kept under the new id.
      resave = true
    } else {
      // Another session takes its place in this process (/resume, a new login), or the
      // process ends: nothing of the one that ended may fire into the next. The next hook
      // takes that session's own wake-ups from $.state.
      ticker?.cancel()
      ticker = null
      watches.clear()
      idle = null
      busy = false
      pending = null
      awaiting = null
      awaitTimer?.cancel()
      awaitTimer = null
      agentPauseAt.clear()
      lastSent.clear()
      previousReport.clear()
      lastWatchCheckAt = 0
      restored = false
    }
    const r = await next(e)
    const job = awaiting
    if (e.reason === 'clear' && job?.mode === 'clear') {
      finishReset($, job, '[CTM] Your conversation was cleared completely as you scheduled.')
    }
    return r
  })

  // Confirms a /compact that CTM submitted as a prompt (headless hosts).
  on('session.compact', async ($, e, next) => {
    const r = await next(e)
    const job = awaiting
    if (job?.mode === 'compact' && e.trigger !== 'precompute' && !e.agentId) {
      finishReset(
        $,
        job,
        r.skip
          ? `[CTM] The compact you scheduled was refused: ${r.skip}. The conversation is unchanged.`
          : '[CTM] Your conversation was compacted as you scheduled.',
      )
    }
    return r
  })

  // Permanent briefing in the system prompt: there from the start, survives compact and clear.
  on('prompt.compose', async ($, e, next) => {
    if (!composed) {
      composed = true
      const kept: KeptBriefing = { session: await sessionId($), composed: true }
      await safe(() => $.state.set(BRIEFING, kept))
    }
    const r = await next(e)
    return { sections: [...r.sections, { id: 'ctm:info', text: INFO, scope: 'session' as const }] }
  }).catch(($, e, next) => next(e))

  // ---------------------------------------------------------------- Turns

  // Only the main loop's turns make it busy: a subagent's turn – a background one too,
  // after the main turn has ended – holds no wake-up or idle update back.
  on('turn.start', async ($, e, next) => {
    if (!e.agentId) busy = true
    await ensureRunning($)
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    await ensureRunning($)
    if (e.agentId) return r // a subagent's run does not end a turn of the main agent
    busy = false
    lastTurnEndAt = await $.clock.now()
    if (pending) {
      if (e.isAborted) {
        // Interrupted: the person is stepping in, so nothing fires on its own.
        toast($, `CTM: scheduled ${describeJob(pending)} dropped (turn interrupted)`)
        pending = null
      } else {
        $.clock.after(RESET_DELAY_MS, () => void runReset($))
      }
    } else if (!e.isAborted) {
      // Past the weekly limit of the model it runs on: the fallback model (and back).
      const failed = e.reason === 'error'
      $.clock.after(RESET_DELAY_MS, () => void safe(() => autoFallback($, failed)))
    }
    return r
  })

  // ---------------------------------------------------------------- The model's tools

  on('tool.call', { tool: T_STATUS }, async ($, e) => {
    await ensureRunning($)
    const recipient = e.agentId ?? 'main'
    let note = ''
    if ((e as unknown as { refresh?: unknown }).refresh === true) note = await refreshOnDemand($)
    else await refreshForBlock($)
    lastSent.set(recipient, await $.clock.now())
    const block = await report($, 'status request', recipient)
    return { result: note ? `${block}\n${note}` : block }
  }).catch(() => ({ deny: 'CTM: could not read the current figures.' }))

  on('tool.call', { tool: T_IDLE }, async ($, e) => {
    await ensureRunning($)
    const input = e as unknown as { enabled?: unknown; maxMinutes?: unknown }
    if (typeof input.enabled !== 'boolean') return { deny: 'CTM: "enabled" (true/false) is missing.' }
    if (!input.enabled) {
      idle = null
      await saveIdle($)
      return { result: 'CTM: idle updates OFF.' }
    }
    const max = typeof input.maxMinutes === 'number' && input.maxMinutes > 0 ? input.maxMinutes : null
    const now = await $.clock.now()
    idle = { until: max === null ? null : now + max * MINUTE }
    await saveIdle($)
    toast($, `CTM: idle updates on${max === null ? '' : ` for ${max} min`}`)
    return {
      result:
        `CTM: idle updates ON${max === null ? ' until turned off' : ` for ${max} min`}. ` +
        `Next update within ${intervalMinutes()} min, unless you are working then.`,
    }
  }).catch(() => ({ deny: 'CTM: could not switch idle updates.' }))

  on('tool.call', { tool: T_RESET }, async ($, e) => {
    if (e.agentId) return { deny: 'CTM: only the main agent may compact or clear.' }
    const input = e as unknown as { mode?: unknown; instructions?: unknown; resumePrompt?: unknown }
    const mode = input.mode
    if (mode !== 'compact' && mode !== 'clear') return { deny: 'CTM: "mode" must be "compact" or "clear".' }
    const resumePrompt = typeof input.resumePrompt === 'string' ? input.resumePrompt.trim() : ''
    if (resumePrompt.length < MIN_RESUME_CHARS) {
      return { deny: `CTM: no ${mode} without a meaningful resumePrompt (at least ${MIN_RESUME_CHARS} characters).` }
    }
    const instructions = typeof input.instructions === 'string' ? input.instructions.trim() : ''
    if (mode === 'compact' && instructions.length < MIN_INSTRUCTION_CHARS) {
      return {
        deny: `CTM: compact needs "instructions" (at least ${MIN_INSTRUCTION_CHARS} characters): what the summary must keep.`,
      }
    }
    const now = await $.clock.now()
    const wait = lastResetAt + cooldownMs - now
    if (wait > 0) return { deny: `CTM: the last reset was too recent. Next one possible ${fmtIn(wait)}.` }

    const replaced = pending !== null
    pending = { mode, model: null, effort: null, ultracode: pending?.ultracode ?? null, remoteControl: pending?.remoteControl ?? null, instructions: mode === 'compact' ? instructions : null, resumePrompt }
    toast($, `CTM: the model scheduled a ${mode} for the end of this turn`)
    return {
      result:
        `CTM: ${mode} scheduled for the end of this turn${replaced ? ' (replaces the reset or switch scheduled before)' : ''}. ` +
        'Finish your answer now; you will then receive your resume prompt.',
    }
  }).catch(() => ({ deny: 'CTM: could not schedule the reset.' }))

  on('tool.call', { tool: T_SETTINGS }, async ($, e) => {
    const input = e as unknown as SettingsChange
    const change: SettingsChange = {}
    for (const k of ['intervalMinutes', 'compactThreshold', 'fiveHourPauseAt', 'sevenDayPauseAt', 'modelPauseAt', 'fallbackModel'] as const) {
      if (k in input) change[k] = input[k]
    }
    await refreshForBlock($)
    if (e.agentId) return { result: await changeAgentLimits($, e.agentId, change) }
    const changed = Object.keys(change).length > 0
    if (changed) {
      const err = await changeSettings($, change)
      if (err) return { deny: `CTM: ${err}` }
      toast($, 'CTM: settings changed by the model')
    } else await ensureSettings($)
    lastSent.set(e.agentId ?? 'main', await $.clock.now())
    return { result: await settingsAnswer($, changed) }
  }).catch(() => ({ deny: 'CTM: could not read or save the settings.' }))

  on('tool.call', { tool: T_WAKEUP }, async ($, e, next) => {
    await ensureRunning($)
    const agent = e.agentId
    const input = e as unknown as { limit?: unknown; belowPercent?: unknown; note?: unknown; cancel?: unknown }
    const pause = input.limit
    if (!isLimitKind(pause) && pause !== 'model') return { deny: 'CTM: "limit" must be "five_hour", "seven_day" or "model".' }
    if (pause === 'model' && agent) {
      return { result: 'CTM: only the main agent can wait for the weekly limit of the model it runs on. End your work with a short report of where you stopped.' }
    }
    if (input.cancel === true) {
      if (agent) return { result: 'CTM: a subagent has no wake-up to remove – its wait ends with the call.' }
      const gone = [...watches.keys()].filter(k => (pause === 'model' ? k.startsWith(SCOPED) : k === pause))
      for (const k of gone) watches.delete(k)
      if (gone.length > 0) await saveWatches($)
      return { result: `CTM: ${gone.length > 0 ? 'wake-up removed' : 'no wake-up was armed'} for the ${pause === 'model' ? "model's own limit" : limitName(pause)}.` }
    }
    await ensureSettings($)
    const below =
      typeof input.belowPercent === 'number'
        ? input.belowPercent
        : pause === 'model' && fallback
          ? fallback.mark
          : pauseAtFor(pause, agent) > 0
          ? pauseAtFor(pause, agent)
          : FALLBACK_PAUSE_AT[pause]
    if (!(below > 0 && below <= 100)) return { deny: 'CTM: belowPercent must be from 1 to 100.' }
    await refreshForBlock($)
    const now = await $.clock.now()
    const u = await $.session.usage({ breakdown: 'summary' })
    const readings = limitsNow(u.rateLimits, now)
    // "model": the limit the readings name for the model the session runs on – on the
    // fallback, the one of the model it fell back from.
    const model = pause === 'model' ? await sessionModel($) : null
    const kind = pause === 'model' ? (fallback?.kind ?? readings.find(x => isLimitOfModel(x.kind, model))?.kind) : pause
    if (!kind) {
      return { deny: `CTM: the readings name no weekly limit of its own for the model you run on (${model ?? 'unknown'}) – it counts toward the 7-day limit only.` }
    }
    const r = readings.find(x => x.kind === kind)
    const watch: LimitWatch = {
      kind,
      below,
      note: typeof input.note === 'string' ? input.note.trim() : '',
      resetsAt: r?.resetsAt ? Date.parse(r.resetsAt) : null,
    }
    if (!r) return { deny: `CTM: no reading for the ${limitName(kind)} (not on a subscription, or no response yet).` }
    const already = watchMet(watch, r, now)
    if (already) return { result: `CTM: no need to wait – the ${limitName(kind)} is below ${fmtPercent(below)} already (${already}).` }
    if (agent) {
      // A subagent's turn ending is its end: it waits here instead.
      let why: string | null = null
      const done = await waitUntil($, next, async () => {
        const u2 = await $.session.usage()
        const at = await $.clock.now()
        why = watchMet(watch, limitsNow(u2.rateLimits, at).find(x => x.kind === kind), at)
        return why !== null
      })
      if (done === 'aborted') return { result: 'CTM: the wait was interrupted.' }
      if (done === 'budget' && sleeper === null) {
        // No process to wait in: another call would end as soon, a model request each time.
        return {
          result:
            `CTM: the ${limitName(kind)} is not below ${fmtPercent(below)} yet, and a subagent cannot wait inside ` +
            `${T_WAKEUP} on this host (no sleep process runs here). Finish what must not be left half-done, then end ` +
            'your work with a short report of where you stopped – the main agent can pause and be woken.' +
            (watch.note ? `\n--- Your note ---\n${watch.note}` : ''),
        }
      }
      if (done === 'budget') {
        return {
          result:
            `CTM: the ${limitName(kind)} is not below ${fmtPercent(below)} yet, and this wait had to end (a hook's time ` +
            `is bounded). Call ${T_WAKEUP} again (limit "${kind}") to wait on; do not start new work meanwhile.` +
            (watch.note ? `\n--- Your note ---\n${watch.note}` : ''),
        }
      }
      return {
        result:
          `CTM: the ${limitName(kind)} is below ${fmtPercent(below)} again (${why}). Carry on with your work.` +
          (watch.note ? `\n--- Your note ---\n${watch.note}` : ''),
      }
    }
    watches.set(kind, watch)
    await saveWatches($)
    lastWatchCheckAt = now
    toast($, `CTM: wake-up armed – ${limitName(kind)} below ${fmtPercent(below)}`)
    return {
      result:
        `CTM: wake-up armed for the ${limitName(kind)} below ${fmtPercent(below)} (now ${fmtPercent(r.percentUsed)}` +
        `${r.resetsAt ? `, window resets ${fmtAt(Date.parse(r.resetsAt), now)}` : ''}). CTM checks every ` +
        `${intervalMinutes()} min while you are idle. End your turn now; you will get a message when it is time ` +
        `to carry on${fallback && kind === fallback.kind ? `, and CTM switches you back to ${fallback.from} first` : ''}.`,
    }
  }).catch(() => ({ deny: 'CTM: could not arm the wake-up.' }))

  on('tool.call', { tool: T_MODELS }, async $ => {
    return { result: describeModels(await modelInfo($)) }
  }).catch(() => ({ deny: 'CTM: could not read the models.' }))

  on('tool.call', { tool: T_SWITCH }, async ($, e) => {
    if (e.agentId) return { deny: 'CTM: only the main agent may switch the model.' }
    const input = e as unknown as { model?: unknown; resumePrompt?: unknown; reset?: unknown; instructions?: unknown; effort?: unknown }
    const model = typeof input.model === 'string' ? input.model.trim() : ''
    if (!isModelName(model)) return { deny: `CTM: "model" must be an alias or a full model ID (see ${T_MODELS}).` }
    const mode = input.reset ?? null
    if (mode !== null && mode !== 'compact' && mode !== 'clear') return { deny: 'CTM: "reset" must be "compact", "clear" or left out.' }
    const effort = input.effort ?? null
    if (effort !== null && (typeof effort !== 'string' || !EFFORT_LEVELS.includes(effort))) {
      return { deny: `CTM: "effort" must be one of ${EFFORT_LEVELS.join(', ')} or left out.` }
    }
    const resumePrompt = typeof input.resumePrompt === 'string' ? input.resumePrompt.trim() : ''
    if (resumePrompt.length < MIN_RESUME_CHARS) {
      return { deny: `CTM: no model switch without a meaningful resumePrompt (at least ${MIN_RESUME_CHARS} characters).` }
    }
    const instructions = typeof input.instructions === 'string' ? input.instructions.trim() : ''
    if (mode === 'compact' && instructions.length < MIN_INSTRUCTION_CHARS) {
      return {
        deny: `CTM: reset "compact" needs "instructions" (at least ${MIN_INSTRUCTION_CHARS} characters): what the summary must keep.`,
      }
    }
    const now = await $.clock.now()
    const wait = lastResetAt + cooldownMs - now
    if (wait > 0) return { deny: `CTM: the last reset or model switch was too recent. Next one possible ${fmtIn(wait)}.` }

    // First: does the model exist (and may this session use it)? Only then is the switch scheduled.
    const info = await modelInfo($)
    const { check, error } = await checkModel($, model, info.options)
    if (error) {
      return {
        deny:
          `CTM: model "${model}" is not available – nothing was scheduled. Check: ${check}; ${error}. ` +
          `Available: ${info.options.length > 0 ? info.options.join(', ') : 'see ' + T_MODELS} – or a full model ID.`,
      }
    }

    const replaced = pending !== null
    const target = info.catalog?.find(c => c.value === model || c.resolvedModel === model)
    if (effort && effort !== 'auto' && target?.supportedEffortLevels && !target.supportedEffortLevels.includes(effort)) {
      return {
        deny: `CTM: ${model} does not support effort "${effort}" (it supports ${target.supportedEffortLevels.join(', ')}) – nothing was scheduled.`,
      }
    }
    pending = { mode, model, effort, ultracode: pending?.ultracode ?? null, remoteControl: pending?.remoteControl ?? null, instructions: mode === 'compact' ? instructions : null, resumePrompt }
    toast($, `CTM: the model scheduled a ${describeJob(pending)} for the end of this turn`)
    return {
      result:
        `CTM: model "${model}" checked (${check}). ` +
        `${describeJob(pending)} scheduled for the end of this turn (now on ${info.current ?? 'unknown'})` +
        `${replaced ? '; replaces the reset or switch scheduled before' : ''}.` +
        `${info.locked ? ' Note: the Model setting is locked by a policy – the switch may be refused.' : ''} ` +
        'Finish your answer now; you will then receive your resume prompt.',
    }
  }).catch(() => ({ deny: 'CTM: could not schedule the model switch.' }))

  on('tool.call', { tool: T_EFFORT }, async ($, e) => {
    if (e.agentId) return { deny: 'CTM: only the main agent may change its effort.' }
    const input = e as unknown as { level?: unknown; resumePrompt?: unknown }
    const level = input.level
    if (typeof level !== 'string' || !EFFORT_LEVELS.includes(level)) {
      return { deny: `CTM: "level" must be one of ${EFFORT_LEVELS.join(', ')}.` }
    }
    const now = await $.clock.now()
    const wait = lastEffortAt + effortCooldownMs - now
    if (wait > 0) return { deny: `CTM: the last effort change was too recent. Next one possible ${fmtIn(wait)}.` }

    const info = await modelInfo($)
    const own = info.catalog?.find(c => c.resolvedModel === info.current) ?? info.catalog?.find(c => c.value === info.current)
    if (level !== 'auto' && own?.supportedEffortLevels && !own.supportedEffortLevels.includes(level)) {
      return {
        deny: `CTM: your model ${info.current} does not support effort "${level}" (it supports ${own.supportedEffortLevels.join(', ')}).`,
      }
    }
    if (own && (!own.supportedEffortLevels || own.supportedEffortLevels.length === 0)) {
      return { deny: `CTM: your model ${info.current} has no effort levels.` }
    }
    const given = typeof input.resumePrompt === 'string' ? input.resumePrompt.trim() : ''
    const resumePrompt = given || 'Carry on with your task where you left off, now with the new effort.'

    const replaced = pending !== null
    // Joins a reset or model switch already scheduled for this turn; else stands alone.
    pending = pending
      ? { ...pending, effort: level, resumePrompt: given ? `${pending.resumePrompt}\n\n${given}` : pending.resumePrompt }
      : { mode: null, model: null, effort: level, ultracode: null, remoteControl: null, instructions: null, resumePrompt }
    toast($, `CTM: the model scheduled effort ${level} for the end of this turn`)
    return {
      result:
        `CTM: effort ${level} scheduled for the end of this turn (now ${info.effort ?? 'unknown'})` +
        `${replaced ? '; added to the reset or switch already scheduled' : ''}. ` +
        'Finish your answer now; you will then get a message to carry on.',
    }
  }).catch(() => ({ deny: 'CTM: could not schedule the effort change.' }))

  on('tool.call', { tool: T_ULTRACODE }, async ($, e) => {
    if (e.agentId) return { deny: 'CTM: only the main agent may turn Ultracode on or off.' }
    const input = e as unknown as { enabled?: unknown; resumePrompt?: unknown }
    const enabled = input.enabled
    if (typeof enabled !== 'boolean') return { deny: 'CTM: "enabled" must be true or false.' }
    const now = await $.clock.now()
    const wait = lastUltracodeAt + effortCooldownMs - now
    if (wait > 0) return { deny: `CTM: the last Ultracode change was too recent. Next one possible ${fmtIn(wait)}.` }
    const state = enabled ? 'on' : 'off'
    const given = typeof input.resumePrompt === 'string' ? input.resumePrompt.trim() : ''
    const resumePrompt = given || `Carry on with your task where you left off, now with Ultracode ${state}.`

    const replaced = pending !== null
    // Joins a reset, model switch or effort change already scheduled for this turn; else stands alone.
    pending = pending
      ? { ...pending, ultracode: enabled, resumePrompt: given ? `${pending.resumePrompt}\n\n${given}` : pending.resumePrompt }
      : { mode: null, model: null, effort: null, ultracode: enabled, remoteControl: null, instructions: null, resumePrompt }
    toast($, `CTM: the model scheduled Ultracode ${state} for the end of this turn`)
    return {
      result:
        `CTM: Ultracode ${state} scheduled for the end of this turn` +
        `${replaced ? '; added to the reset, switch or effort change already scheduled' : ''}. ` +
        'Finish your answer now; you will then get a message to carry on.',
    }
  }).catch(() => ({ deny: 'CTM: could not schedule the Ultracode change.' }))

  on('tool.call', { tool: T_REMOTE_STATUS }, async $ => {
    const state = await remoteStatus($)
    const scheduled = pending?.remoteControl ?? null
    return {
      result:
        `CTM Remote Control: ${describeRemote(state)}.` +
        (scheduled === null ? '' : ` Scheduled for the end of this turn: Remote Control ${scheduled ? 'on' : 'off'}.`),
    }
  }).catch(() => ({ deny: 'CTM: could not read the Remote Control status.' }))

  on('tool.call', { tool: T_REMOTE }, async ($, e) => {
    if (e.agentId) return { deny: 'CTM: only the main agent may turn Remote Control on or off.' }
    const input = e as unknown as { enabled?: unknown; resumePrompt?: unknown }
    const enabled = input.enabled
    if (typeof enabled !== 'boolean') return { deny: 'CTM: "enabled" must be true or false.' }
    const state = enabled ? 'on' : 'off'
    const given = typeof input.resumePrompt === 'string' ? input.resumePrompt.trim() : ''
    const resumePrompt = given || `Carry on with your task where you left off; tell the user how turning Remote Control ${state} went.`

    const replaced = pending !== null
    // Joins whatever is already scheduled for this turn; else stands alone.
    pending = pending
      ? { ...pending, remoteControl: enabled, resumePrompt: given ? `${pending.resumePrompt}\n\n${given}` : pending.resumePrompt }
      : { mode: null, model: null, effort: null, ultracode: null, remoteControl: enabled, instructions: null, resumePrompt }
    toast($, `CTM: the model scheduled Remote Control ${state} for the end of this turn`)
    return {
      result:
        `CTM: Remote Control ${state} scheduled for the end of this turn` +
        `${replaced ? '; added to what is already scheduled' : ''}. ` +
        'Finish your answer now; you will then get a message with the result to carry on.',
    }
  }).catch(() => ({ deny: 'CTM: could not schedule the Remote Control change.' }))

  // The main loop's effort, as each of its model requests carries it. A main step also
  // means a main turn runs – a fresh copy of the module may not have heard its start.
  on('turn.step', async function* ($, e, next) {
    if (!e.agentId) {
      busy = true
      if (e.effort !== undefined) lastEffort = String(e.effort)
    }
    const sentAt = await $.clock.now()
    const step = {}
    stepsOut.set(step, sentAt)
    try {
      const r = yield* next(e)
      if (!e.agentId) stepped = true
      // A response came: the host's own limit reading is from now – unless it may still
      // be the account's before a switch.
      if (r.stopReason !== null && isNewAccount(sentAt)) lastResponseAt = await $.clock.now()
      return r
    } finally {
      // Gone from stepsOut only once oldStepBackAt holds it, with no wait in between.
      const back = await safe(() => $.clock.now())
      stepsOut.delete(step)
      if (sentAt < accountSwitchedAt) oldStepBackAt = Math.max(oldStepBackAt, back ?? sentAt)
    }
  })

  // ---------------------------------------------------------------- Subagents

  // [CTM limits: 5h=70 7d=90] in a subagent's prompt: its own pause thresholds.
  on('agent.spawn', async ($, e, next) => {
    const m = LIMITS_MARK.exec(e.prompt)
    const own = m ? parseAgentLimits(m[1]!) : null
    if (!own) return next(e)
    const prompt =
      `${e.prompt.replace(LIMITS_MARK, '').trim()}\n\n(CTM: your own pause thresholds are ${describeAgentLimits(own)}. ` +
      `Past one, finish what must not be left half-done, then wait with ${T_WAKEUP}; the CTM blocks say when.)`
    const r = await next({ ...e, prompt })
    if (r.agentId) agentPauseAt.set(r.agentId, own)
    return r
  }).catch(($, e, next) => next(e))

  // ---------------------------------------------------------------- Figures while working

  // At most every interval – and at once when a pause mark is newly passed, or when the
  // briefing has to come with a block (see `composed`). It takes no
  // server reading: while the model works, every response brings a fresh one.
  on('tool.call', async ($, e, next) => {
    const r = await next(e)
    await ensureRunning($)
    if (r.deny !== undefined || String(e.tool).startsWith(PREFIX)) return r
    const recipient = e.agentId ?? 'main'
    const now = await $.clock.now()
    const due = now - (lastSent.get(recipient) ?? 0) >= intervalMs()
    const marked = !due && (await newlyPastMark($, recipient, now))
    if (!due && !marked && !(recipient === 'main' && briefingPending())) return r
    lastSent.set(recipient, now)
    return { ...r, context: [...(r.context ?? []), await report($, marked ? 'limit update' : 'work update', recipient)] }
  }).catch(($, e, next) => next(e))

  // ---------------------------------------------------------------- The person's prompts

  on('prompt.submit', async ($, e, next) => {
    await ensureRunning($)
    if (!attachToPrompts) return next(e)
    if (e.origin?.kind === 'plugin') return next(e) // our own wake-up and resume prompts carry the figures already
    if (await checkAccount($)) {
      if (!usageFetch) await refreshLimits($, { demand: true }) // a /login to another account
    } else await refreshForBlock($)
    lastSent.set('main', await $.clock.now())
    return next({ ...e, context: [...(e.context ?? []), await report($, 'prompt')] })
  }).catch(($, e, next) => next(e))
}
