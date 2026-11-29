export type LimitKind = 'five_hour' | 'seven_day'

// An armed limit wake-up. resetsAt: the window's last known reset (ms) – the host can
// drop a limit from its readings once that window has ended, and no new reading comes
// while the model pauses.
// kind: a LimitKind, or a model's own weekly limit as the readings name it
// ("seven_day_scoped:Fable").
export type LimitWatch = { kind: string; below: number; note: string; resetsAt: number | null }

// Idle updates while they are on; until: when they turn themselves off (ms), or null.
export type IdleWatch = { until: number | null }

// Kept in $.state, so a reload of the mod or a hooks worker the engine replaces does not
// lose them: both start the module over, its variables and timers gone. `session` is the
// id of the session they belong to: another session in the same process never takes them.
export type KeptWakeups = { session: string; watches: LimitWatch[] }
export type KeptIdleUpdates = { session: string; idle: IdleWatch | null }
// Whether CTM's prompt.compose hook ran in this session: where an organization that manages
// Claude Code keeps plugins out of the system prompt it never does, and the blocks carry the
// briefing instead. Kept so a fresh copy of the module does not take a quiet spell for that.
export type KeptBriefing = { session: string; composed: boolean }
// The automatic fallback: past the weekly limit of the model it ran on (kind, as the readings
// name it, e.g. "seven_day_scoped:Fable"), the session runs on `to` instead of `from` until
// that limit is below `mark` again or its window reset (resetsAt, ms; null: not known).
// at: when CTM switched (ms).
export type Fallback = { from: string; to: string; kind: string; mark: number; resetsAt: number | null; at: number }
export type KeptFallback = { session: string; fallback: Fallback | null }
// CTM's own /model while it runs (model; null: none runs), kept so the PreModelSwitch hook
// of a fresh copy of the module still knows the switch is CTM's. at: when CTM asked (ms).
// seen: what the hook saw of it – it allowed the switch, it took the switch for another
// one ('other'), or a hook beneath asked or blocked ('beneath'); null: the hook was not called.
export type OwnSwitchSeen = { requested: string | null; to: string; source: string; answer: 'allow' | 'other' | 'beneath' }
export type KeptOwnSwitch = { session: string; model: string | null; at: number; seen: OwnSwitchSeen | null }

// The /ctm pane: one bar for the context and one per limit, then the settings.
export type PaneTone = 'ok' | 'high' | 'full'
export type PaneBar = {
  // 'context', or the limit as the readings name it ('five_hour', 'seven_day_scoped:Fable').
  key: string
  name: string
  // 0–100: how full it is.
  percent: number
  // The figure beside the bar: "21%".
  text: string
  // The line under it: tokens and thresholds, or when it resets.
  detail: string
  // Where the pause or compact mark sits, in percent of the bar; 0: none.
  mark: number
  tone: PaneTone
}
export type PaneSettingKey = 'interval' | 'compact' | 'pause5h' | 'pause7d' | 'pausemodel'
export type PaneSetting = {
  key: PaneSettingKey
  name: string
  // As shown: "95%", "off (safety net 95%)", "350k (default)".
  shown: string
  // What the field holds: "95", "off", "350k".
  raw: string
  // Drawn dim after the field: the unit, "(default)", "safety net 95%"; '' none.
  extra: string
}
export type PaneView = {
  // "Sat 10:34": when the figures were taken.
  at: string
  bars: PaneBar[]
  // Instead of the limit bars where there is no reading.
  noLimits: string
  settings: PaneSetting[]
  // How the last action in the pane ended; '' none yet.
  last: string
  lastFailed: boolean
}

declare module 'claude-code' {
  interface PluginState {
    ctm: {
      wakeups: KeptWakeups
      idleUpdates: KeptIdleUpdates
      briefing: KeptBriefing
      fallback: KeptFallback
      ownSwitch: KeptOwnSwitch
      pane: Shaped<PaneView>
    }
  }
}
