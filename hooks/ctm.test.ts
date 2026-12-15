import { describe, expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

type Usage = {
  context: { tokens?: number; window: number; percent?: number }
  rateLimits: { kind: string; percentUsed: number; resetsAt?: string }[]
}

const USAGE: Usage = {
  context: { tokens: 84_000, window: 200_000, percent: 42 },
  rateLimits: [
    { kind: 'five_hour', percentUsed: 23.5, resetsAt: '2026-10-08T17:00:00.000Z' },
    { kind: 'seven_day', percentUsed: 41.2, resetsAt: '2026-10-12T09:00:00.000Z' },
  ],
}

// The world beneath the plugin: figures, compact, clear, queued prompts. Swap
// `usage.current` mid-test to make the figures move.
const MODEL_OPTIONS = ['default', 'sonnet', 'opus', 'haiku', 'sonnet[1m]', 'opus[1m]']
const MODEL_IDS: Record<string, string> = {
  default: 'claude-sonnet-5-5',
  sonnet: 'claude-sonnet-5-5',
  opus: 'claude-opus-5-5',
  haiku: 'claude-haiku-5-5',
  'claude-haiku-5-5': 'claude-haiku-5-5',
  fable: 'claude-fable-5-2',
  'claude-fable-5-2': 'claude-fable-5-2',
}

const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max']
// The engine's model list as a second `claude` answers the SDK's initialize request.
const CATALOG = [
  { value: 'default', resolvedModel: 'claude-sonnet-5-5', displayName: 'Default (recommended)', description: 'Sonnet 5.5 · Efficient for routine tasks', supportedEffortLevels: LEVELS },
  { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus', description: 'Opus 5.5 · Best for everyday, complex tasks', supportedEffortLevels: LEVELS, supportsFastMode: true },
  { value: 'haiku', resolvedModel: 'claude-haiku-5-5', displayName: 'Haiku', description: 'Haiku 5.5 · Fastest for quick answers', supportedEffortLevels: ['low', 'medium', 'high'] },
]
const INIT_STDOUT = [
  JSON.stringify({ type: 'system', subtype: 'ui_status', text: 'x' }),
  JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: 'ctm', response: { models: CATALOG } } }),
  '',
].join('\n')

// The account's usage meter as a second `claude` answers the SDK's get_usage request;
// `rateLimits` null: a login without rate limits; 'unreached': the fetch failed (429,
// network) with nothing cached – rate_limits null on a login that has them.
function usageStdout(rateLimits: unknown): string {
  const unreached = rateLimits === 'unreached'
  const response = {
    session: { total_cost_usd: 0 },
    rate_limits_available: unreached || rateLimits !== null,
    rate_limits: unreached ? null : rateLimits,
  }
  return [
    JSON.stringify({ type: 'system', subtype: 'ui_status', text: 'x' }),
    JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: 'ctm', response } }),
    '',
  ].join('\n')
}

type WorldOpts = {
  headless?: boolean
  lockedModel?: boolean
  refuseModel?: string
  blockedModel?: string
  catalog?: boolean
  refuseEffort?: string
  effort?: string
  refuseUltracode?: string
  remoteOn?: boolean // Remote Control connected at the start
  refuseRemote?: string // what /remote-control answers where it is not available
  noRemote?: boolean // no /remote-control command in this session
  remoteToggle?: boolean // an older engine: /remote-control is a toggle, whatever follows it
  remoteNoOff?: boolean // an engine that does not know "off": it opens its dialog while connected
  noCommandList?: boolean // $.command.list refused
  // As in a remote session: an effort change turns Ultracode off, and says so.
  effortTurnsUltracodeOff?: boolean
  // As an interactive session's /model does: it saves the model in this settings file
  // (the person's ~/.claude/settings.json, by path) as the default for new sessions.
  savesDefaultIn?: { path: string; files: Record<string, string> }
  // Runs while /model runs, before it answers: where the engine raises PreModelSwitch.
  duringModel?: () => Promise<void>
  // What `tmux capture-pane` shows of the session's own pane.
  screen?: () => string
  // The terminal tmux names for the pane, and the one the session's process has
  // (null: it cannot be told). Left out, they are the same terminal.
  paneTty?: string
  ownTty?: string | null
}

function world(on: On, initial: Usage = USAGE, opts: WorldOpts = {}) {
  const usage = { current: initial }
  const model = { current: 'claude-opus-5-5' }
  const seen = {
    compacts: [] as (string | undefined)[],
    commands: [] as string[],
    prompts: [] as string[],
    tools: [] as { name: string; description: string }[],
    usage,
    model,
    checks: [] as string[],
    spawns: [] as string[][],
    tmux: [] as string[][],
    // The questions whose terminal a pane is, and whose this process is.
    paneChecks: [] as string[][],
    toasts: [] as string[],
    notices: [] as string[],
    // What the usage meter answers (its rate_limits); undefined: the call fails.
    server: { current: undefined as unknown },
    usageFetches: [] as { argv: string[]; init: { stdin?: string; env?: Record<string, string> } }[],
    // While on, the engine takes no prompt (its queue is closed).
    refusePrompts: { on: false },
    // While set, the engine drops each prompt with this reason (it resolves { drop }).
    dropPrompts: { reason: null as string | null },
  }
  on('process.run', (_$, e) => {
    const { argv, init } = e as unknown as { argv: string[]; init?: { stdin?: string } }
    if (init?.stdin?.includes('"get_usage"')) {
      seen.usageFetches.push({ argv, init })
      const answer = seen.server.current
      return {
        value: answer === undefined ? { exitCode: 1, stdout: '', stderr: 'failed' } : { exitCode: 0, stdout: usageStdout(answer), stderr: '' },
      } as never
    }
    if (argv[0] === 'tmux' && argv[1] === 'display-message') {
      seen.paneChecks.push(argv)
      return { value: { exitCode: 0, stdout: `${opts.paneTty ?? '/dev/ttys007'}\n`, stderr: '' } } as never
    }
    if (argv[0] === 'sh' && argv[2]?.includes('ps -o ppid=')) {
      const tty = opts.ownTty === undefined ? 'ttys007' : opts.ownTty
      return { value: { exitCode: tty === null ? 1 : 0, stdout: tty === null ? '' : `${tty}   \n`, stderr: '' } } as never
    }
    if (argv[0] === 'tmux') {
      seen.tmux.push(argv)
      return { value: { exitCode: 0, stdout: argv[1] === 'capture-pane' ? (opts.screen?.() ?? '') : '', stderr: '' } } as never
    }
    seen.spawns.push(argv)
    return { value: { exitCode: opts.catalog ? 0 : 1, stdout: opts.catalog ? INIT_STDOUT : '', stderr: '' } } as never
  })
  // The effort the session started with (CLAUDE_EFFORT); left out, the time tests own env.get.
  if (opts.effort) on('env.get', (_$, e) => ({ value: (e as unknown as { name: string }).name === 'CLAUDE_EFFORT' ? opts.effort : undefined }) as never)
  on('session.model', () => ({ value: model.current }) as never)
  // The existence check: a one-token request; 404 for a name the API does not know.
  on('model.complete', (_$, e) => {
    seen.checks.push(e.model)
    if (opts.blockedModel === e.model) return { deny: `model "${e.model}" is not in the allowed models of your organization` }
    const zero = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
    return {
      value: MODEL_IDS[e.model]
        ? { isAnswered: true, text: 'ok', usage: zero }
        : { isAnswered: false, reason: 'api-error', status: 404, error: 'model_not_found', usage: zero },
    } as never
  })
  on('config.list', () =>
    ({
      value: [
        { key: 'theme', label: 'Theme', kind: 'choice', value: 'dark', options: ['dark', 'light'], provider: { plugin: 'engine', tier: 'core' } },
        {
          key: 'model',
          label: 'Model',
          kind: 'choice',
          value: 'Default (recommended)',
          options: MODEL_OPTIONS,
          provider: { plugin: 'engine', tier: 'core' },
          isLocked: opts.lockedModel === true,
        },
      ],
    }) as never,
  )
  on('session.usage', () => ({ value: usage.current }) as never)
  // Headless: the plugin's own first $.session.compact is refused, as such a host does.
  let refuseCompacts = opts.headless ? 1 : 0
  on('session.compact', (_$, e) => {
    if (refuseCompacts > 0) {
      refuseCompacts -= 1
      throw new Error('$.session.compact: not available in a headless (-p / SDK) session yet')
    }
    seen.compacts.push(e.instructions)
    return { messages: [{ role: 'user', text: 'summary', toolUses: [] }] } as never
  })
  on('command.run', async (_$, e) => {
    seen.commands.push(e.args ? `${e.command} ${e.args}` : e.command)
    if (e.command === 'effort') {
      const uc = /^ultracode (on|off)$/.exec(e.args)
      if (uc) {
        if (opts.refuseUltracode) return { text: opts.refuseUltracode }
        return { text: uc[1] === 'on' ? 'Ultracode on (this session only): …. Effort stays high.' : 'Ultracode off. Effort stays high.' }
      }
      if (opts.refuseEffort) return { text: opts.refuseEffort }
      return { text: `Set effort level to ${e.args} (this session only): …${opts.effortTurnsUltracodeOff ? ' · Ultracode off' : ''}` }
    }
    if (e.command === 'remote-control') {
      if (opts.refuseRemote) return { text: opts.refuseRemote }
      if (opts.remoteToggle) {
        // An older engine: connects when off, disconnects when on.
        opts.remoteOn = !opts.remoteOn
        return { text: opts.remoteOn ? 'Remote Control connected · claude.ai/code/session_x' : 'Remote Control disconnected' }
      }
      // As 2.1.347 answers: "off" disconnects or says it is off already; bare, it connects
      // when off and opens a dialog while connected (no text, nothing changes).
      if (/^(off|disconnect)$/.test(e.args.trim()) && !opts.remoteNoOff) {
        if (!opts.remoteOn) return { text: 'Remote Control is already off.' }
        opts.remoteOn = false
        return { text: 'Remote Control disconnected.' }
      }
      if (opts.remoteOn) return {}
      opts.remoteOn = true
      return { text: 'Remote Control connected · claude.ai/code/session_x' }
    }
    if (e.command === 'model') {
      // As /model answers: an unknown name or a policy refusal leaves the model as it was.
      if (opts.refuseModel) return { text: opts.refuseModel }
      const id = MODEL_IDS[e.args]
      if (!id) return { text: `Model '${e.args}' not found` }
      await opts.duringModel?.()
      model.current = id
      const saves = opts.savesDefaultIn
      if (saves) {
        const settings = JSON.parse(saves.files[saves.path] ?? '{}')
        saves.files[saves.path] = `${JSON.stringify({ ...settings, model: e.args }, null, 2)}\n`
        return { text: `Set model to \`${id}\` and saved as your default for new sessions` }
      }
      return { text: `Set model to \`${id}\` for this session only` }
    }
    return { text: '' }
  })
  on('command.list', () => {
    if (opts.noCommandList) throw new Error('$.command.list: not available')
    const list = [{ name: 'effort', description: 'Set effort level', source: 'built-in' }]
    if (!opts.noRemote) {
      list.push({
        name: 'remote-control',
        description: opts.remoteOn ? 'Disconnect Remote Control' : 'Control this session from your phone or claude.ai/code',
        source: 'built-in',
      })
    }
    return { value: list } as never
  })
  on('prompt.submit', (_$, e) => {
    if (seen.refusePrompts.on) throw new Error('the prompt queue is closed')
    if (seen.dropPrompts.reason) return { drop: seen.dropPrompts.reason } as never
    seen.prompts.push(e.text)
    return { text: e.text, context: e.context }
  })
  on('session.end', (_$, e) => ({ sessionId: e.sessionId }) as never)
  on('ui.toast', (_$, e) => {
    seen.toasts.push((e as unknown as { text: string }).text)
    return { value: undefined } as never
  })
  on('ui.notify', (_$, e) => {
    seen.notices.push((e as unknown as { text: string }).text)
    return { value: { isSent: true, channel: 'terminal_bell' } } as never
  })
  on('ui.cancelNotify', () => ({ value: { isCancelled: true } }) as never)
  on('tool.register', (_$, e) => {
    seen.tools.push({ name: e.name, description: e.description })
    return { value: { tool: `mcp__ctm__${e.name}` } } as never
  })
  return seen
}

const RESUME = 'Next step: continue with step 3 of the migration. Rules: never push to main.'
const INSTRUCTIONS = 'Keep the goal, the migration status and the open TODOs.'

const turn = { answer: '', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' } as never

async function status($: Engine, agentId?: string): Promise<string> {
  return String((await $.tool.call({ tool: 'mcp__ctm__status', ...(agentId ? { agentId } : {}) } as never)).result)
}

describe('reset', () => {
  test('refuses a clear without a resume prompt', async ($, on) => {
    world(on)
    const r = await $.tool.call({ tool: 'mcp__ctm__reset', mode: 'clear' } as never)
    expect(r.deny).toMatch(/resumePrompt/)
  })

  test('refuses a compact without instructions', async ($, on) => {
    world(on)
    const r = await $.tool.call({ tool: 'mcp__ctm__reset', mode: 'compact', resumePrompt: RESUME } as never)
    expect(r.deny).toMatch(/instructions/)
  })

  test('refuses subagents', async ($, on) => {
    world(on)
    const r = await $.tool.call({
      tool: 'mcp__ctm__reset',
      mode: 'clear',
      resumePrompt: RESUME,
      agentId: 'sub-1',
    } as never)
    expect(r.deny).toMatch(/main agent/)
  })

  test('compacts after the turn and sends the resume prompt', async ($, on) => {
    const seen = world(on)
    const clock = mock.clock(on, { now: 1_000_000 })
    on('turn.complete', () => ({ text: '' }) as never)

    const r = await $.tool.call({
      tool: 'mcp__ctm__reset',
      mode: 'compact',
      instructions: INSTRUCTIONS,
      resumePrompt: RESUME,
    } as never)
    expect(r.deny).toBeUndefined()
    expect(seen.compacts).toEqual([])

    await $.turn.complete(turn)
    await clock.advance(2_000)

    expect(seen.compacts).toEqual([INSTRUCTIONS])
    expect(seen.prompts.length).toBe(1)
    expect(seen.prompts[0]).toContain(RESUME)
    expect(seen.prompts[0]).toContain('[CTM] Your conversation was compacted')
    expect(seen.prompts[0]).toContain('5-hour limit: 23.5% used · resets ')
    // prompt.compose did not reach CTM in this world: the message carries the briefing.
    expect(seen.prompts[0]).toContain('# CTM – Context and Token Manager')
  })

  test('the message after a reset does not repeat the briefing the system prompt holds', async ($, on) => {
    const seen = world(on)
    const clock = mock.clock(on, { now: 1_000_000 })
    on('turn.complete', () => ({ text: '' }) as never)
    on('prompt.compose', () => ({ sections: [] }) as never)
    const composed = await $.prompt.compose({ model: 'm', promptModel: 'm', surfaces: [], tools: [], outputStyle: null, traits: [] } as never)
    expect(JSON.stringify(composed)).toContain('# CTM – Context and Token Manager')

    await $.tool.call({ tool: 'mcp__ctm__reset', mode: 'compact', instructions: INSTRUCTIONS, resumePrompt: RESUME } as never)
    await $.turn.complete(turn)
    await clock.advance(2_000)

    expect(seen.prompts.length).toBe(1)
    expect(seen.prompts[0]).toContain('[CTM] Your conversation was compacted')
    expect(seen.prompts[0]).toContain(`--- Your resume prompt ---\n${RESUME}`)
    expect(seen.prompts[0]).toMatch(/\n\[CTM · .* · after compact · /)
    expect(seen.prompts[0]).not.toContain('# CTM – Context and Token Manager')
    expect(seen.prompts[0]).not.toContain('mcp__ctm__limit_wakeup:')
  })

  test('clears through /clear and then enforces the cooldown', async ($, on) => {
    const seen = world(on)
    const clock = mock.clock(on, { now: 1_000_000 })
    on('turn.complete', () => ({ text: '' }) as never)

    await $.tool.call({ tool: 'mcp__ctm__reset', mode: 'clear', resumePrompt: RESUME } as never)
    await $.turn.complete(turn)
    await clock.advance(1_000)
    expect(seen.commands).toEqual(['clear'])
    expect(seen.prompts).toEqual([]) // not before the engine confirms the clear

    await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } } as never)
    await clock.advance(1_000)
    expect(seen.prompts[0]).toContain('[CTM] Your conversation was cleared completely as you scheduled.')
    expect(seen.prompts[0]).toContain(RESUME)

    const again = await $.tool.call({ tool: 'mcp__ctm__reset', mode: 'clear', resumePrompt: RESUME } as never)
    expect(again.deny).toMatch(/too recent/)
  })

  test('has no length limit on resume prompt or instructions', async ($, on) => {
    const seen = world(on)
    const clock = mock.clock(on, { now: 1_000_000 })
    on('turn.complete', () => ({ text: '' }) as never)
    const long = `Next step: go on.\n${'Key fact. '.repeat(20_000)}`
    const r = await $.tool.call({
      tool: 'mcp__ctm__reset',
      mode: 'compact',
      instructions: long,
      resumePrompt: long,
    } as never)
    expect(r.deny).toBeUndefined()
    await $.turn.complete(turn)
    await clock.advance(2_000)
    expect(seen.compacts[0]?.length).toBe(long.trim().length)
    expect(seen.prompts[0]).toContain(long.trim())
  })

  test('the reset tool tells the model there is no length limit and how to structure the prompt', async ($, on) => {
    const seen = world(on)
    on('session.start', () => ({ cwd: '/' }) as never)
    mock.clock(on, { now: 0 })
    await $.session.start({ cwd: '/' } as never)
    const reset = seen.tools.find(t => t.name === 'reset')
    expect(reset?.description).toContain('NO length limit')
    expect(reset?.description).toMatch(/Next step[\s\S]*Key facts[\s\S]*Rules/)
    expect(reset?.description).toMatch(/write the details to a file and give its exact path/)
  })

  test('an interrupted turn drops the scheduled reset', async ($, on) => {
    const seen = world(on)
    const clock = mock.clock(on, { now: 1_000_000 })
    on('turn.complete', () => ({ text: '' }) as never)

    await $.tool.call({ tool: 'mcp__ctm__reset', mode: 'clear', resumePrompt: RESUME } as never)
    await $.turn.complete({ ...(turn as object), isAborted: true, reason: 'aborted' } as never)
    await clock.advance(5_000)
    expect(seen.commands).toEqual([])
    expect(seen.prompts).toEqual([])
  })
})

describe('reset in a headless host', () => {
  test('compact falls back to the /compact command and resumes once it ran', async ($, on) => {
    const seen = world(on, USAGE, { headless: true })
    const clock = mock.clock(on, { now: 1_000_000 })
    on('turn.complete', () => ({ text: '' }) as never)

    await $.tool.call({
      tool: 'mcp__ctm__reset',
      mode: 'compact',
      instructions: INSTRUCTIONS,
      resumePrompt: RESUME,
    } as never)
    await $.turn.complete(turn)
    await clock.advance(1_000)
    expect(seen.commands).toEqual([`compact ${INSTRUCTIONS}`])
    expect(seen.prompts).toEqual([])

    // The engine runs that /compact.
    await $.session.compact({
      trigger: 'manual',
      instructions: INSTRUCTIONS,
      messages: [{ role: 'user', text: 'hi', toolUses: [] }],
    } as never)
    await clock.advance(1_000)
    expect(seen.prompts.length).toBe(1)
    expect(seen.prompts[0]).toContain('[CTM] Your conversation was compacted as you scheduled.')
    expect(seen.prompts[0]).toContain(RESUME)
  })

  test('where session.compact does not reach CTM, the shrunk conversation confirms the /compact', async ($, on) => {
    const seen = world(on, USAGE, { headless: true })
    const held = { count: 12 }
    on('session.messages', () => ({ value: Array.from({ length: held.count }, () => ({ role: 'user', text: 'x', toolUses: [] })) }) as never)
    const clock = mock.clock(on, { now: 1_000_000 })
    on('turn.complete', () => ({ text: '' }) as never)
    await $.tool.call({ tool: 'mcp__ctm__reset', mode: 'compact', instructions: INSTRUCTIONS, resumePrompt: RESUME } as never)
    await $.turn.complete(turn)
    await clock.advance(1_000)
    expect(seen.commands).toEqual([`compact ${INSTRUCTIONS}`])
    await clock.advance(10_000)
    expect(seen.prompts).toEqual([]) // not compacted yet
    held.count = 2 // the engine ran it; its session.compact event passed CTM by
    await clock.advance(6_000)
    expect(seen.prompts.length).toBe(1)
    expect(seen.prompts[0]).toContain('[CTM] Your conversation was compacted as you scheduled.')
    expect(seen.prompts[0]).toContain(RESUME)
  })

  test('without confirmation it reports the failure', async ($, on) => {
    const seen = world(on)
    const clock = mock.clock(on, { now: 1_000_000 })
    on('turn.complete', () => ({ text: '' }) as never)

    await $.tool.call({ tool: 'mcp__ctm__reset', mode: 'clear', resumePrompt: RESUME } as never)
    await $.turn.complete(turn)
    await clock.advance(1_000)
    expect(seen.commands).toEqual(['clear'])
    await clock.advance(2 * 60_000)
    expect(seen.prompts.length).toBe(1)
    expect(seen.prompts[0]).toContain('[CTM] The clear you scheduled failed (no confirmation that /clear ran within 2 min)')
    expect(seen.prompts[0]).toContain(RESUME)
  })
})

describe('figures', () => {
  test('attaches to tool results at most every 3 minutes', async ($, on) => {
    world(on)
    const clock = mock.clock(on, { now: 10 * 60_000 })
    on('tool.call', { tool: 'Read' }, () => ({ result: 'content' }) as never)

    const first = await $.tool.call({ tool: 'Read', file_path: '/a' } as never)
    expect(first.context?.join('\n')).toContain('Context window: 84k of 200k tokens used (42%)')

    const second = await $.tool.call({ tool: 'Read', file_path: '/a' } as never)
    expect(second.context).toBeUndefined()

    await clock.advance(3 * 60_000)
    const third = await $.tool.call({ tool: 'Read', file_path: '/a' } as never)
    expect(third.context?.join('\n')).toContain('[CTM')
  })

  test('status returns the figures', async ($, on) => {
    world(on)
    mock.clock(on, { now: 0 })
    const r = await status($)
    expect(r).toContain('7-day limit: 41.2% used · resets')
    expect(r).not.toContain('cost')
  })

  test('attaches the figures to the person’s prompts', async ($, on) => {
    world(on)
    mock.clock(on, { now: 0 })
    const r = await $.prompt.submit({ text: 'go on' } as never)
    expect(r.context?.join('\n')).toContain('Context window: 84k of 200k')
  })

  test('idle updates wake the model only when turned on', async ($, on) => {
    const seen = world(on)
    const clock = mock.clock(on, { now: 10 * 60_000 })
    on('session.start', () => ({ cwd: '/' }) as never)
    await $.session.start({ cwd: '/' } as never)

    await clock.advance(10 * 60_000)
    expect(seen.prompts).toEqual([])

    await $.tool.call({ tool: 'mcp__ctm__idle_updates', enabled: true, maxMinutes: 30 } as never)
    await clock.advance(3 * 60_000)
    expect(seen.prompts.length).toBe(1)
    expect(seen.prompts[0]).toContain('idle update')

    await $.tool.call({ tool: 'mcp__ctm__idle_updates', enabled: false } as never)
    await clock.advance(10 * 60_000)
    expect(seen.prompts.length).toBe(1)
  })
})

describe('deltas', () => {
  test('the first report says there is no change yet', async ($, on) => {
    world(on)
    mock.clock(on, { now: 0 })
    const r = await status($)
    expect(r).toContain('· first report, no change (Δ) yet]')
    expect(r).not.toContain(', Δ')
  })

  test('names the window once and puts one delta on each figure', async ($, on) => {
    const seen = world(on)
    const clock = mock.clock(on, { now: Date.parse('2026-10-08T06:00:00.000Z') })
    await status($)

    await clock.advance(50 * 60_000)
    seen.usage.current = {
      context: { tokens: 96_000, window: 200_000, percent: 48 },
      rateLimits: [
        { kind: 'five_hour', percentUsed: 28.5, resetsAt: '2026-10-08T17:00:00.000Z' },
        { kind: 'seven_day', percentUsed: 42.2, resetsAt: '2026-10-12T09:00:00.000Z' },
      ],
    }
    const r = await status($)
    expect(r).toMatch(/· status request · Δ = change since previous report at \d\d:00, 50 min ago\]/)
    expect(r).toContain('\nContext window: 96k of 200k tokens used (48%), Δ +12k\n')
    expect(r).toMatch(/\n5-hour limit: 28\.5% used, Δ \+5 pts · resets at \d\d:00 \(in 10 h 10 min\)\n/)
    expect(r).toMatch(/\n7-day limit: 42\.2% used, Δ \+1 pt · resets Mon 10-12 at \d\d:00 \(in 4 d 2 h\)/)
  })

  test('measures only from report to report', async ($, on) => {
    const seen = world(on)
    const clock = mock.clock(on, { now: Date.parse('2026-10-08T06:00:00.000Z') })
    await status($)
    await clock.advance(10 * 60_000)
    seen.usage.current = {
      ...USAGE,
      rateLimits: [{ kind: 'five_hour', percentUsed: 25.5, resetsAt: '2026-10-08T17:00:00.000Z' }],
    }
    await status($)
    await clock.advance(10 * 60_000)
    seen.usage.current = {
      ...USAGE,
      rateLimits: [{ kind: 'five_hour', percentUsed: 30, resetsAt: '2026-10-08T17:00:00.000Z' }],
    }
    const r = await status($)
    expect(r).toMatch(/previous report at \d\d:10, 10 min ago\]/)
    expect(r).toContain('5-hour limit: 30% used, Δ +4.5 pts')
  })

  test('the span matches the shown clock times, not the raw seconds', async ($, on) => {
    world(on)
    const clock = mock.clock(on, { now: Date.parse('2026-10-08T06:42:59.000Z') })
    await status($)
    await clock.advance(3 * 60_000 + 31_000) // 06:46:30: 3.5 min of real time
    const r = await status($)
    expect(r).toMatch(/\d\d:46 .*previous report at \d\d:42, 4 min ago\]/)
    await clock.advance(29_000) // 06:46:59, same shown minute
    expect(await status($)).toMatch(/previous report at \d\d:46, <1 min ago\]/)
  })

  test('the time until a reset matches the shown clock times', async ($, on) => {
    const seen = world(on)
    seen.usage.current = {
      ...USAGE,
      rateLimits: [{ kind: 'five_hour', percentUsed: 12, resetsAt: '2026-10-08T11:00:00.000Z' }],
    }
    mock.clock(on, { now: Date.parse('2026-10-08T06:47:50.000Z') })
    expect(await status($)).toContain('(in 4 h 13 min)')
  })

  test('names a window reset instead of subtracting across it', { options: { timeZone: 'UTC' } }, async ($, on) => {
    const seen = world(on)
    const clock = mock.clock(on, { now: Date.parse('2026-10-08T16:30:00.000Z') })
    await status($)
    await clock.advance(60 * 60_000)
    seen.usage.current = {
      ...USAGE,
      rateLimits: [{ kind: 'five_hour', percentUsed: 3, resetsAt: '2026-10-08T22:00:00.000Z' }],
    }
    expect(await status($)).toMatch(
      /5-hour limit: 3% used, Δ window reset at \d\d:00 \(was 23\.5%\) · resets at \d\d:00 \(in 4 h 30 min\)/,
    )
  })

  test('tracks each recipient separately', async ($, on) => {
    world(on)
    mock.clock(on, { now: 0 })
    await status($)
    expect(await status($)).toContain('· Δ = change since previous report')
    expect(await status($, 'sub-1')).toContain('first report, no change (Δ) yet')
  })

  test('no token totals and no cost in the block', async ($, on) => {
    world(on)
    mock.clock(on, { now: 0 })
    const r = await status($)
    expect(r.split('\n').filter(l => !l.startsWith('⚑')).length).toBe(4)
    expect(r).not.toMatch(/cache|cost|turns/i)
  })
})

describe('time', () => {
  test('the time zone is named once, in the header', { options: { timeZone: 'Europe/Berlin' } }, async ($, on) => {
    world(on)
    mock.clock(on, { now: Date.parse('2026-10-08T06:00:00.000Z') })
    const r = await status($)
    expect(r).toContain('[CTM · Thu 2026-10-08 08:00 Europe/Berlin (UTC+02:00) · status request ·')
    expect(r).toContain('5-hour limit: 23.5% used · resets at 19:00 (in 11 h 0 min)')
    expect(r).toContain('7-day limit: 41.2% used · resets Mon 10-12 at 11:00 (in 4 d 3 h)')
    expect(r.match(/Europe\/Berlin/g)?.length).toBe(1)
  })

  test('a time with another offset (DST) names its offset', { options: { timeZone: 'Europe/Berlin' } }, async ($, on) => {
    const seen = world(on)
    seen.usage.current = {
      ...USAGE,
      rateLimits: [{ kind: 'seven_day', percentUsed: 41.2, resetsAt: '2026-10-26T09:00:00.000Z' }],
    }
    mock.clock(on, { now: Date.parse('2026-10-22T06:00:00.000Z') })
    expect(await status($)).toContain('7-day limit: 41.2% used · resets Mon 10-26 at 10:00 (UTC+01:00) (in 4 d 3 h)')
  })

  test('without a setting, the system zone or UTC – always named', async ($, on) => {
    world(on)
    mock.clock(on, { now: Date.parse('2026-10-08T06:00:00.000Z') })
    expect(await status($)).toMatch(/^\[CTM · (Wed|Thu) 2026-10-0[78] \d\d:\d\d [A-Za-z_/+-]+ \(UTC[+-]\d\d:\d\d\)/)
  })

  test('takes the zone from TZ when nothing is configured', async ($, on) => {
    world(on)
    on('env.get', (_$, e) => ({ value: e.name === 'TZ' ? ':America/New_York' : undefined }) as never)
    mock.clock(on, { now: Date.parse('2026-10-08T06:00:00.000Z') })
    const r = await status($)
    expect(r).toContain('[CTM · Thu 2026-10-08 02:00 America/New_York (UTC-04:00)')
    expect(r).toContain('5-hour limit: 23.5% used · resets at 13:00 (in 11 h 0 min)')
  })

  test('takes the zone from /etc/localtime when TZ is unset', async ($, on) => {
    world(on)
    on('env.get', () => ({ value: undefined }) as never)
    on(
      'fs.stat',
      () =>
        ({
          value: { kind: 'file', size: 1, mtimeMs: 0, isLink: true, realPath: '/usr/share/zoneinfo/Asia/Tokyo' },
        }) as never,
    )
    mock.clock(on, { now: Date.parse('2026-10-08T06:00:00.000Z') })
    expect(await status($)).toContain('[CTM · Thu 2026-10-08 15:00 Asia/Tokyo (UTC+09:00)')
  })
})

test('the CTM briefing is in the system prompt', async ($, on) => {
  on('prompt.compose', () => ({ sections: [{ id: 'intro', text: 'You are Claude.', scope: 'shared' }] }) as never)
  const r = await $.prompt.compose({
    model: 'm',
    promptModel: 'm',
    surfaces: [],
    tools: [],
    outputStyle: null,
    traits: [],
  } as never)
  const ctm = r.sections.find(s => s.id === 'ctm:info')
  expect(ctm?.scope).toBe('session')
  expect(ctm?.text).toContain('mcp__ctm__reset')
  expect(ctm?.text).toContain('account-wide')
  expect(ctm?.text).not.toMatch(/first report|cache read|session cost/i)
})

describe('where an organization keeps plugins out of the system prompt', () => {
  const answer = async function* (_$: unknown, e: { turnId: string; index: number }) {
    return { turnId: e.turnId, index: e.index, answer: 'ok', toolUses: [], stopReason: 'end_turn', usage: null } as never
  }
  const step = async ($: Engine) => {
    for await (const _ of $.turn.step({ turnId: 't1', index: 0, model: 'claude-opus-5-5', messageCount: 1 } as never)) void _
  }
  const read = async ($: Engine) => (await $.tool.call({ tool: 'Read', file_path: '/a' } as never)).context?.join('\n')

  test('the briefing comes with the next block after a model request, once', async ($, on) => {
    world(on)
    on('turn.step', answer as never)
    on('tool.call', { tool: 'Read' }, () => ({ result: 'content' }) as never)
    mock.clock(on, { now: 10 * 60_000 })
    expect(await status($)).not.toContain('CTM briefing') // no model request yet: prompt.compose may still come
    await step($) // it went out, and prompt.compose did not reach CTM
    const first = (await read($)) ?? ''
    expect(first).toMatch(/^CTM briefing – it is not in your system prompt here/)
    expect(first).toContain('mcp__ctm__limit_wakeup')
    expect(first).toMatch(/\n\[CTM · .* · work update · /)
    expect(await read($)).toBeUndefined() // once, then the interval as before
    expect(await status($)).not.toContain('CTM briefing')
  })

  test('and again once the context started over', async ($, on) => {
    const seen = world(on)
    on('turn.step', answer as never)
    mock.clock(on, { now: 10 * 60_000 })
    await step($)
    expect(await status($)).toContain('CTM briefing')
    seen.usage.current = { ...USAGE, context: { tokens: 30_000, window: 200_000, percent: 15 } } // compacted: 84k -> 30k
    expect(await status($)).toContain('CTM briefing')
    expect(await status($)).not.toContain('CTM briefing')
    await $.session.end({ reason: 'clear', sessionId: 's' } as never)
    expect(await status($)).toContain('CTM briefing')
  })

  test('the settings say where the briefing is', async ($, on) => {
    world(on)
    on('turn.step', answer as never)
    mock.clock(on, { now: 10 * 60_000 })
    const settings = async () => String((await $.tool.call({ tool: 'mcp__ctm__settings' } as never)).result)
    expect(await settings()).toContain('- briefing: not known yet')
    await step($)
    expect(await settings()).toContain('- briefing: in the blocks – prompt.compose does not reach CTM here')
  })

  test('a fresh copy of the module trusts what an earlier one saw: prompt.compose did reach CTM', async ($, on) => {
    world(on)
    on('session.id', () => ({ value: 'sess-1' }) as never)
    on('state.get', (_$, e, next) => {
      if ((e as unknown as { key: string }).key !== 'briefing') return next(e)
      return { value: { value: { session: 'sess-1', composed: true }, version: 1 } } as never
    })
    on('turn.step', answer as never)
    mock.clock(on, { now: 10 * 60_000 })
    await step($) // no prompt.compose reaches this copy (the engine need not render anew)
    expect(await status($)).not.toContain('CTM briefing')
  })

  test('where prompt.compose reaches CTM, no block carries it', async ($, on) => {
    world(on)
    on('prompt.compose', () => ({ sections: [] }) as never)
    on('turn.step', answer as never)
    on('tool.call', { tool: 'Read' }, () => ({ result: 'content' }) as never)
    mock.clock(on, { now: 10 * 60_000 })
    await $.prompt.compose({ model: 'm', promptModel: 'm', surfaces: [], tools: [], outputStyle: null, traits: [] } as never)
    await step($)
    expect((await read($)) ?? '').not.toContain('CTM briefing')
    expect(await status($)).not.toContain('CTM briefing')
  })
})

describe('settings', () => {
  test('the model changes the interval; work updates follow it', async ($, on) => {
    world(on)
    mock.store(on)
    const clock = mock.clock(on, { now: 10 * 60_000 })
    on('tool.call', { tool: 'Bash' }, () => ({ result: 'ok' }) as never)
    const set = await $.tool.call({ tool: 'mcp__ctm__settings', intervalMinutes: 10 } as never)
    expect(String(set.result)).toContain('intervalMinutes: 10')
    expect(String(set.result)).toContain('[CTM') // the answer carries a block itself
    await clock.advance(5 * 60_000)
    const second = await $.tool.call({ tool: 'Bash', command: 'ls' } as never)
    expect(second.context ?? []).toHaveLength(0)
    await clock.advance(5 * 60_000)
    const third = await $.tool.call({ tool: 'Bash', command: 'ls' } as never)
    expect(third.context?.join('')).toContain('[CTM')
    await clock.advance(5 * 60_000)
    const fourth = await $.tool.call({ tool: 'Bash', command: 'ls' } as never)
    expect(fourth.context ?? []).toHaveLength(0)
  })

  test('settings are kept in the store and shown without arguments', async ($, on) => {
    world(on)
    mock.store(on, { settings: { compactThreshold: '300k', pauseAt: { five_hour: 80 } } })
    mock.clock(on, { now: 0 })
    const r = String((await $.tool.call({ tool: 'mcp__ctm__settings' } as never)).result)
    expect(r).toContain('compactThreshold: 300k')
    expect(r).toContain('fiveHourPauseAt: 80%')
    expect(r).toContain('sevenDayPauseAt: off')
  })

  test('rejects nonsense', async ($, on) => {
    world(on)
    mock.store(on)
    mock.clock(on, { now: 0 })
    const r = await $.tool.call({ tool: 'mcp__ctm__settings', compactThreshold: 'lots' } as never)
    expect(r.deny).toMatch(/compactThreshold/)
  })

  test('/ctm lets the person change them', async ($, on) => {
    world(on)
    mock.store(on)
    mock.clock(on, { now: 0 })
    const r = await $.command.run({ command: 'ctm', args: 'compact 30%' } as never)
    expect(r.text).toContain('compactThreshold: 30%')
    const shown = await $.command.run({ command: 'ctm', args: '' } as never)
    expect(shown.text).toContain('compactThreshold: 30%')
  })
})

describe('compact threshold', () => {
  test('without any setting it is 350k', async ($, on) => {
    world(on, { ...USAGE, context: { tokens: 360_000, window: 1_000_000, percent: 36 } })
    mock.store(on)
    mock.clock(on, { now: 0 })
    const r = await status($)
    expect(r).toMatch(/Compact threshold passed \(360k ≥ 350k\)/)
    expect(r).not.toMatch(/No compact threshold set/)
    expect(String((await $.tool.call({ tool: 'mcp__ctm__settings' } as never)).result)).toContain('compactThreshold: 350k (default)')
  })

  test('unset: the block now and then nudges to ask the user', { options: { compactThreshold: '' } }, async ($, on) => {
    world(on)
    mock.store(on)
    const clock = mock.clock(on, { now: 0 })
    expect(await status($)).toMatch(/No compact threshold set.*ask the user/)
    await clock.advance(10 * 60_000)
    expect(await status($)).not.toMatch(/No compact threshold/)
    await clock.advance(25 * 60_000)
    expect(await status($)).toMatch(/No compact threshold set/)
  })

  test('"off" stops the nudging', async ($, on) => {
    world(on)
    mock.store(on, { settings: { compactThreshold: 'off' } })
    mock.clock(on, { now: 0 })
    expect(await status($)).not.toMatch(/compact threshold/i)
  })

  test('past the threshold the block reminds to compact if the task allows', async ($, on) => {
    world(on) // 84k of 200k
    mock.store(on, { settings: { compactThreshold: '80k' } })
    mock.clock(on, { now: 0 })
    expect(await status($)).toMatch(/Compact threshold passed \(84k ≥ 80k\): if your task allows it/)
  })

  test('a percent threshold is measured against the window', async ($, on) => {
    world(on) // 84k of 200k = 42%
    mock.store(on, { settings: { compactThreshold: '50%' } })
    mock.clock(on, { now: 0 })
    expect(await status($)).not.toMatch(/compact threshold/i)
  })

  test('subagents get no compact reminders', async ($, on) => {
    world(on)
    mock.store(on, { settings: { compactThreshold: '80k' } })
    mock.clock(on, { now: 0 })
    expect(await status($, 'agent-1')).not.toMatch(/compact threshold/i)
  })
})

describe('limit pause and wake-up', () => {
  const HIGH: Usage = {
    context: { tokens: 84_000, window: 200_000, percent: 42 },
    rateLimits: [
      { kind: 'five_hour', percentUsed: 85, resetsAt: '2026-10-08T11:00:00.000Z' },
      { kind: 'seven_day', percentUsed: 41.2, resetsAt: '2026-10-12T09:00:00.000Z' },
    ],
  }

  test('no pause hint without a threshold', async ($, on) => {
    world(on, HIGH)
    mock.store(on, { settings: { compactThreshold: 'off' } })
    mock.clock(on, { now: Date.parse('2026-10-08T09:00:00.000Z') })
    expect(await status($)).not.toMatch(/pause/)
  })

  test('past the threshold the block asks to pause', async ($, on) => {
    world(on, HIGH)
    mock.store(on, { settings: { compactThreshold: 'off', pauseAt: { five_hour: 80 } } })
    mock.clock(on, { now: Date.parse('2026-10-08T09:00:00.000Z') })
    expect(await status($)).toMatch(/5-hour limit at 85% ≥ your pause threshold 80%: please pause.*mcp__ctm__limit_wakeup/)
  })

  test('wakes the model once the window has reset', { options: { timeZone: 'UTC' } }, async ($, on) => {
    const seen = world(on, HIGH)
    mock.store(on, { settings: { compactThreshold: 'off', pauseAt: { five_hour: 80 } } })
    const clock = mock.clock(on, { now: Date.parse('2026-10-08T09:00:00.000Z') })
    on('session.start', () => ({ cwd: '/' }) as never)
    await $.session.start({ cwd: '/' } as never)
    const r = await $.tool.call({ tool: 'mcp__ctm__limit_wakeup', limit: 'five_hour', note: 'Continue with step 4.' } as never)
    expect(String(r.result)).toContain('wake-up armed')
    expect(await status($)).toMatch(/wake-up armed for below 80%/)
    await clock.advance(60 * 60_000)
    expect(seen.prompts).toHaveLength(0)
    await clock.advance(61 * 60_000) // past 11:00
    expect(seen.prompts).toHaveLength(1)
    expect(seen.prompts[0]).toMatch(/Limit wake-up: the 5-hour limit is below 80% again \(its window reset at 11:00\)/)
    expect(seen.prompts[0]).toContain('Continue with step 4.')
    await clock.advance(30 * 60_000)
    expect(seen.prompts).toHaveLength(1)
  })

  test('wakes the model when the limit vanishes from the readings after its window reset', { options: { timeZone: 'UTC' } }, async ($, on) => {
    const seen = world(on, HIGH)
    mock.store(on, { settings: { compactThreshold: 'off', pauseAt: { five_hour: 50 } } })
    const clock = mock.clock(on, { now: Date.parse('2026-10-08T09:00:00.000Z') })
    on('session.start', () => ({ cwd: '/' }) as never)
    await $.session.start({ cwd: '/' } as never)
    await $.tool.call({ tool: 'mcp__ctm__limit_wakeup', limit: 'five_hour', note: 'Go on.' } as never)
    seen.usage.current = { ...HIGH, rateLimits: [HIGH.rateLimits[1]!] } // the host drops the 5-hour limit
    await clock.advance(60 * 60_000)
    expect(seen.prompts).toHaveLength(0)
    expect(await status($)).toMatch(/Wake-up armed: 5-hour limit below 50% \(no current reading; its window resets at 11:00\)/)
    await clock.advance(61 * 60_000) // past 11:00
    expect(seen.prompts).toHaveLength(1)
    expect(seen.prompts[0]).toMatch(/Limit wake-up: the 5-hour limit is below 50% again \(its window reset at 11:00\)/)
    expect(seen.prompts[0]).toContain('Go on.')
  })

  test('checks right at the window reset, not only on the interval', async ($, on) => {
    const seen = world(on, HIGH)
    mock.store(on, { settings: { compactThreshold: 'off', intervalMinutes: 60, pauseAt: { five_hour: 80 } } })
    const clock = mock.clock(on, { now: Date.parse('2026-10-08T09:20:00.000Z') })
    on('session.start', () => ({ cwd: '/' }) as never)
    await $.session.start({ cwd: '/' } as never)
    await $.tool.call({ tool: 'mcp__ctm__limit_wakeup', limit: 'five_hour' } as never)
    await clock.advance(99 * 60_000) // 10:59
    expect(seen.prompts).toHaveLength(0)
    await clock.advance(60_000) // 11:00, 40 min after the last interval check
    expect(seen.prompts).toHaveLength(1)
    expect(seen.prompts[0]).toMatch(/its window reset at 11:00/)
  })

  test('wakes the model once usage drops below the mark', async ($, on) => {
    const seen = world(on, HIGH)
    mock.store(on)
    const clock = mock.clock(on, { now: Date.parse('2026-10-08T09:00:00.000Z') })
    on('session.start', () => ({ cwd: '/' }) as never)
    await $.session.start({ cwd: '/' } as never)
    await $.tool.call({ tool: 'mcp__ctm__limit_wakeup', limit: 'five_hour', belowPercent: 50 } as never)
    seen.usage.current = { ...HIGH, rateLimits: [{ ...HIGH.rateLimits[0]!, percentUsed: 40 }] }
    await clock.advance(4 * 60_000)
    expect(seen.prompts).toHaveLength(1)
    expect(seen.prompts[0]).toContain('it is at 40%')
  })

  test('without a pause threshold it waits for the safety mark, and says when there is nothing to wait for', async ($, on) => {
    world(on)
    mock.store(on)
    mock.clock(on, { now: Date.parse('2026-10-08T09:00:00.000Z') })
    const r = await $.tool.call({ tool: 'mcp__ctm__limit_wakeup', limit: 'five_hour' } as never)
    expect(String(r.result)).toMatch(/below 95% already/)
    const r2 = await $.tool.call({ tool: 'mcp__ctm__limit_wakeup', limit: 'five_hour', belowPercent: 50 } as never)
    expect(String(r2.result)).toMatch(/no need to wait/)
  })
})

describe('a threshold set below the current figures', () => {
  test('the model learns at once that its new compact threshold is passed', async ($, on) => {
    world(on) // 84k of 200k
    mock.store(on)
    mock.clock(on, { now: 0 })
    const r = String((await $.tool.call({ tool: 'mcp__ctm__settings', compactThreshold: '50k' } as never)).result)
    expect(r).toMatch(/^Saved\. ATTENTION: a threshold you just set is already passed/)
    expect(r).toMatch(/⚑ Compact threshold passed \(84k ≥ 50k\)/)
  })

  test('also for a percent threshold', async ($, on) => {
    world(on) // 42% of the window
    mock.store(on)
    mock.clock(on, { now: 0 })
    const r = String((await $.tool.call({ tool: 'mcp__ctm__settings', compactThreshold: '30%' } as never)).result)
    expect(r).toMatch(/ATTENTION/)
    expect(r).toMatch(/⚑ Compact threshold passed \(84k ≥ 30%\)/)
  })

  test('and for a pause threshold', async ($, on) => {
    world(on) // 5-hour limit at 23.5%
    mock.store(on, { settings: { compactThreshold: 'off' } })
    mock.clock(on, { now: Date.parse('2026-10-08T09:00:00.000Z') })
    const r = String((await $.tool.call({ tool: 'mcp__ctm__settings', fiveHourPauseAt: 20 } as never)).result)
    expect(r).toMatch(/ATTENTION/)
    expect(r).toMatch(/⚑ 5-hour limit at 23.5% ≥ your pause threshold 20%: please pause/)
  })

  test('says so when nothing is passed', async ($, on) => {
    world(on)
    mock.store(on)
    mock.clock(on, { now: 0 })
    const r = String((await $.tool.call({ tool: 'mcp__ctm__settings', compactThreshold: '150k' } as never)).result)
    expect(r).toMatch(/^Saved\. No threshold is passed right now\./)
    expect(r).not.toMatch(/⚑ Compact threshold passed/)
  })

  test('when the person sets it with /ctm, the model is told too', async ($, on) => {
    world(on)
    mock.store(on)
    mock.clock(on, { now: 0 })
    const r = await $.command.run({ command: 'ctm', args: 'compact 50k' } as never)
    expect(r.context?.join('\n')).toMatch(/changed the CTM settings with \/ctm[\s\S]*ATTENTION[\s\S]*⚑ Compact threshold passed/)
  })
})

describe('built-in safety threshold', () => {
  const near = (five: number, seven: number): Usage => ({
    context: { tokens: 84_000, window: 200_000, percent: 42 },
    rateLimits: [
      { kind: 'five_hour', percentUsed: five, resetsAt: '2026-10-08T11:00:00.000Z' },
      { kind: 'seven_day', percentUsed: seven, resetsAt: '2026-10-12T09:00:00.000Z' },
    ],
  })
  const NOW = Date.parse('2026-10-08T09:00:00.000Z')

  test('below 95% / 97% nothing', async ($, on) => {
    world(on, near(94.9, 96.9))
    mock.store(on, { settings: { compactThreshold: 'off' } })
    mock.clock(on, { now: NOW })
    expect(await status($)).not.toMatch(/⚑/)
  })

  test('from 95% of the 5-hour and 97% of the 7-day limit it asks to pause, marked as not configurable', async ($, on) => {
    world(on, near(95, 97))
    mock.store(on, { settings: { compactThreshold: 'off' } })
    mock.clock(on, { now: NOW })
    const r = await status($)
    expect(r).toMatch(/⚑ 5-hour limit at 95% ≥ the built-in safety threshold 95% \(always active, not configurable/)
    expect(r).toMatch(/⚑ 7-day limit at 97% ≥ the built-in safety threshold 97% \(always active, not configurable/)
  })

  test('an own threshold that is passed takes its place; one line per limit', async ($, on) => {
    world(on, near(96, 10))
    mock.store(on, { settings: { compactThreshold: 'off', pauseAt: { five_hour: 80 } } })
    mock.clock(on, { now: NOW })
    const r = await status($)
    expect(r).toMatch(/your pause threshold 80%/)
    expect(r).not.toMatch(/safety/)
  })

  test('still applies when the own threshold is higher', async ($, on) => {
    world(on, near(96, 10))
    mock.store(on, { settings: { compactThreshold: 'off', pauseAt: { five_hour: 99 } } })
    mock.clock(on, { now: NOW })
    expect(await status($)).toMatch(/built-in safety threshold 95%/)
  })
})

describe('models', () => {
  test('shows the current model and the available ones', async ($, on) => {
    world(on)
    mock.clock(on, { now: 1_000_000 })
    const r = String((await $.tool.call({ tool: 'mcp__ctm__models' } as never)).result)
    expect(r).toContain('Current model (main agent): claude-opus-5-5')
    expect(r).toContain('Available: default, sonnet, opus, haiku, sonnet[1m], opus[1m] – or a full model ID')
    expect(r).not.toContain('locked')
  })

  test('says when a policy locks the Model setting', async ($, on) => {
    world(on, USAGE, { lockedModel: true })
    mock.clock(on, { now: 1_000_000 })
    const r = String((await $.tool.call({ tool: 'mcp__ctm__models' } as never)).result)
    expect(r).toContain('locked by a policy')
  })

  test('both tools are registered', async ($, on) => {
    const seen = world(on)
    on('session.start', () => ({ cwd: '/' }) as never)
    await $.session.start({ cwd: '/' } as never)
    expect(seen.tools.map(t => t.name)).toEqual(expect.arrayContaining(['models', 'switch_model']))
  })
})

describe('switch_model', () => {
  const sw = (extra: Record<string, unknown>) => ({ tool: 'mcp__ctm__switch_model', resumePrompt: RESUME, ...extra }) as never
  // What the engine hands a PreModelSwitch hook, less the models.
  const PRE = { from_model: 'claude-opus-5-5', source: 'command', context_tokens: 120_000, prompt_cache_warm: true, cache_ttl: '1h', estimated_cache_write_usd: 0.3, pricing: 'catalog' }

  test('refuses without a resume prompt, from subagents, and an unknown alias', async ($, on) => {
    world(on)
    expect((await $.tool.call({ tool: 'mcp__ctm__switch_model', model: 'haiku' } as never)).deny).toMatch(/resumePrompt/)
    expect((await $.tool.call(sw({ model: 'haiku', agentId: 'sub-1' }))).deny).toMatch(/main agent/)
    expect((await $.tool.call(sw({ model: 'two words' }))).deny).toMatch(/alias or a full model ID/)
    expect((await $.tool.call(sw({ model: 'haiku', reset: 'compact' }))).deny).toMatch(/instructions/)
  })

  test('checks first whether the model exists; schedules nothing if not', async ($, on) => {
    const seen = world(on)
    const clock = mock.clock(on, { now: 1_000_000 })
    on('turn.complete', () => ({ text: '' }) as never)

    const r = await $.tool.call(sw({ model: 'claude-nonexistent-1' }))
    expect(r.deny).toContain('model "claude-nonexistent-1" is not available – nothing was scheduled.')
    expect(r.deny).toContain('Check: a one-token test request to "claude-nonexistent-1"; the API answered 404 model_not_found.')
    expect(r.deny).toContain('Available: default, sonnet, opus, haiku')
    expect(seen.checks).toEqual(['claude-nonexistent-1'])

    await $.turn.complete(turn)
    await clock.advance(2_000)
    expect(seen.commands).toEqual([])
    expect(seen.prompts).toEqual([])
  })

  test('a model a policy blocks is refused at the check, with the engine’s reason', async ($, on) => {
    world(on, USAGE, { blockedModel: 'claude-haiku-5-5' })
    mock.clock(on, { now: 1_000_000 })
    const r = await $.tool.call(sw({ model: 'claude-haiku-5-5' }))
    expect(r.deny).toContain('nothing was scheduled')
    expect(r.deny).toMatch(/the engine refused it: .*model "claude-haiku-5-5" is not in the allowed models of your organization/)
  })

  test('a listed alias needs no test request; a full id gets one', async ($, on) => {
    const seen = world(on)
    mock.clock(on, { now: 1_000_000 })
    expect(String((await $.tool.call(sw({ model: 'haiku' }))).result)).toContain('checked (listed in the /config Model row)')
    expect(String((await $.tool.call(sw({ model: 'claude-haiku-5-5' }))).result)).toContain('checked (a one-token test request')
    expect(seen.checks).toEqual(['claude-haiku-5-5'])
  })

  test('switches after the turn through /model and sends the resume prompt with the new model', async ($, on) => {
    const seen = world(on)
    const clock = mock.clock(on, { now: 1_000_000 })
    on('turn.complete', () => ({ text: '' }) as never)

    const r = await $.tool.call(sw({ model: 'haiku' }))
    expect(r.deny).toBeUndefined()
    expect(String(r.result)).toContain('model switch to haiku scheduled for the end of this turn (now on claude-opus-5-5)')
    expect(seen.commands).toEqual([])

    await $.turn.complete(turn)
    await clock.advance(2_000)

    expect(seen.commands).toEqual(['model haiku'])
    expect(seen.model.current).toBe('claude-haiku-5-5')
    expect(seen.prompts.length).toBe(1)
    expect(seen.prompts[0]).toContain('[CTM] Your model was switched as you scheduled: now claude-haiku-5-5 (was claude-opus-5-5).')
    expect(seen.prompts[0]).toContain('Current model: claude-haiku-5-5')
    expect(seen.prompts[0]).toContain(RESUME)
    expect(seen.prompts[0]).toContain('after model switch to haiku')

    // shares the cooldown with resets
    expect((await $.tool.call(sw({ model: 'opus' }))).deny).toMatch(/too recent/)
    expect((await $.tool.call({ tool: 'mcp__ctm__reset', mode: 'clear', resumePrompt: RESUME } as never)).deny).toMatch(/too recent/)
  })

  test('accepts a full model id', async ($, on) => {
    const seen = world(on)
    const clock = mock.clock(on, { now: 1_000_000 })
    on('turn.complete', () => ({ text: '' }) as never)
    expect((await $.tool.call(sw({ model: 'claude-haiku-5-5' }))).deny).toBeUndefined()
    await $.turn.complete(turn)
    await clock.advance(2_000)
    expect(seen.model.current).toBe('claude-haiku-5-5')
  })

  test('confirms its own switch at PreModelSwitch, so the engine does not wait for a person', async ($, on) => {
    const pre = (requested: string) =>
      $.classic.PreModelSwitch({
        from_model: 'claude-opus-5-5',
        to_model: 'claude-haiku-5-5',
        requested_model: requested,
        source: 'command',
        context_tokens: 120_000,
        prompt_cache_warm: true,
        cache_ttl: '1h',
        estimated_cache_write_usd: 0.3,
        pricing: 'catalog',
      })
    const during: { permissionDecision?: string }[] = []
    const seen = world(on, USAGE, { duringModel: async () => void during.push(await pre('haiku')) })
    on('classic.PreModelSwitch', () => ({}) as never) // no settings hook beneath
    const clock = mock.clock(on, { now: 1_000_000 })
    on('turn.complete', () => ({ text: '' }) as never)

    expect((await pre('haiku')).permissionDecision).toBeUndefined() // the person's own switch: the engine asks as always
    await $.tool.call(sw({ model: 'haiku' }))
    await $.turn.complete(turn)
    await clock.advance(2_000)
    expect(seen.commands).toEqual(['model haiku'])
    expect(during.map(r => r.permissionDecision)).toEqual(['allow'])
    expect((await pre('haiku')).permissionDecision).toBeUndefined() // over once CTM's switch ran
  })

  test('takes the switch for its own by the model the engine resolved, not only by the name as typed', async ($, on) => {
    const pre = (requested: string | null, to: string, source = 'command') =>
      $.classic.PreModelSwitch({ ...PRE, requested_model: requested, to_model: to, source } as never)
    const during: (string | undefined)[] = []
    const seen = world(on, USAGE, {
      duringModel: async () => {
        during.push((await pre('claude-opus-5-5', 'claude-opus-5-5')).permissionDecision) // the engine put the id in the alias's place
        during.push((await pre('OPUS[1m]', 'claude-opus-5-5')).permissionDecision)
        during.push((await pre('haiku', 'claude-haiku-5-5')).permissionDecision) // another switch: the person's
        during.push((await pre('opus', 'claude-opus-5-5', 'picker')).permissionDecision) // the picker is a person
      },
    })
    seen.model.current = 'claude-sonnet-5-5'
    on('classic.PreModelSwitch', () => ({}) as never)
    const clock = mock.clock(on, { now: 1_000_000 })
    on('turn.complete', () => ({ text: '' }) as never)
    await $.tool.call(sw({ model: 'opus' }))
    await $.turn.complete(turn)
    await clock.advance(2_000)
    expect(during).toEqual(['allow', 'allow', undefined, undefined])
  })

  test('a fresh copy of the module confirms the switch an earlier copy asked for', async ($, on) => {
    world(on)
    on('session.id', () => ({ value: 'sess-1' }) as never)
    const kept = { current: { session: 'sess-1', model: 'haiku', at: 990_000, seen: null } as Record<string, unknown> }
    on('state.get', (_$, e, next) => {
      if ((e as unknown as { key: string }).key !== 'ownSwitch') return next(e)
      return { value: { value: kept.current, version: 1 } } as never
    })
    const written: unknown[] = []
    on('state.set', (_$, e, next) => {
      if ((e as unknown as { key: string }).key !== 'ownSwitch') return next(e)
      written.push((e as unknown as { value: unknown }).value)
      return { value: { version: 2 } } as never
    })
    on('classic.PreModelSwitch', () => ({}) as never)
    mock.clock(on, { now: 1_000_000 })
    const pre = () => $.classic.PreModelSwitch({ ...PRE, requested_model: 'haiku', to_model: 'claude-haiku-5-5' } as never)

    expect((await pre()).permissionDecision).toBe('allow')
    expect(written).toEqual([{ session: 'sess-1', model: 'haiku', at: 990_000, seen: { requested: 'haiku', to: 'claude-haiku-5-5', source: 'command', answer: 'allow' } }])
    kept.current = { session: 'sess-2', model: 'haiku', at: 990_000, seen: null } // another session's
    expect((await pre()).permissionDecision).toBeUndefined()
    kept.current = { session: 'sess-1', model: 'haiku', at: 1_000_000 - 31 * 60_000, seen: null } // long over
    expect((await pre()).permissionDecision).toBeUndefined()
    kept.current = { session: 'sess-1', model: null, at: 0, seen: null } // none runs
    expect((await pre()).permissionDecision).toBeUndefined()
  })

  describe('where the engine asks "Switch model?" all the same', () => {
    const QUESTION = [
      '⏺ earlier output',
      '▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔',
      '   Switch model?',
      '   Your next response will be slower and use more tokens',
      '',
      '   This conversation is cached for the current model.',
      '   Switching to Haiku 5.5 means the full history gets',
      '   re-read.',
      '',
      '   ❯ 1. Yes, switch to Haiku 5.5',
      '     2. No, go back',
      '',
    ].join('\n')
    // /model stays open, as it does while the question waits; `answer()` lets it go on.
    const held = () => {
      let answer = () => {}
      const open = new Promise<void>(resolve => (answer = resolve))
      return { duringModel: () => open, answer: () => answer() }
    }
    const inTmux = (on: On, pane: string | null = '%7') =>
      on('env.get', (_$, e) => {
        const name = (e as unknown as { name: string }).name
        return { value: name === 'TMUX_PANE' ? (pane ?? undefined) : name === 'TMUX' && pane ? '/tmp/tmux-501/default,1,0' : undefined } as never
      })
    const start = async ($: Engine, on: On, isInteractive = true) => {
      const clock = mock.clock(on, { now: 1_000_000 })
      on('turn.complete', () => ({ text: '' }) as never)
      on('session.start', () => ({ cwd: '/' }) as never)
      await $.session.start({ cwd: '/', surface: isInteractive ? 'terminal' : null, isInteractive } as never)
      await $.tool.call(sw({ model: 'haiku' }))
      await $.turn.complete(turn)
      await clock.advance(1_000) // /model runs now, and stays open
      return clock
    }
    // The person (or CTM's Enter) answered: /model goes on, and the resume prompt follows.
    const answered = async (model: { answer: () => void }, clock: { advance: (ms: number) => Promise<unknown> }, seen: { prompts: string[] }) => {
      model.answer()
      for (let i = 0; i < 50 && seen.prompts.length === 0; i++) await clock.advance(10)
    }
    const told = (seen: { toasts: string[] }) => seen.toasts.filter(text => text.includes('has waited'))

    test('in tmux it presses Enter on exactly that question in its own pane', async ($, on) => {
      const model = held()
      const shown = { current: '❯ \n' }
      const seen = world(on, USAGE, { duringModel: model.duringModel, screen: () => shown.current })
      inTmux(on)
      const clock = await start($, on)
      expect(seen.commands).toEqual(['model haiku'])
      await clock.advance(3_000)
      expect(seen.tmux).toEqual([['tmux', 'capture-pane', '-p', '-t', '%7']]) // nothing open: no key
      expect(seen.paneChecks).toEqual([['tmux', 'display-message', '-p', '-t', '%7', '#{pane_tty}']])
      shown.current = QUESTION
      await clock.advance(2_000)
      expect(seen.tmux.slice(1)).toEqual([['tmux', 'capture-pane', '-p', '-t', '%7'], ['tmux', 'send-keys', '-t', '%7', 'Enter']])
      await answered(model, clock, seen)
      await clock.advance(10_000)
      expect(seen.tmux.length).toBe(3) // the watch ended with the command
      expect(seen.model.current).toBe('claude-haiku-5-5')
      expect(seen.paneChecks.length).toBe(1) // asked once per switch
      expect(seen.prompts[0]).toContain('The engine asked "Switch model?" all the same; CTM pressed Enter on it through tmux, and the switch took 5 s.')
      expect(seen.prompts[0]).toContain("What CTM saw: the engine did not call CTM's PreModelSwitch hook for it.")
      expect(told(seen)).toEqual([])
    })

    test('the question a hook asked for, a cursor on No and text above the prompt are left alone', async ($, on) => {
      const model = held()
      const shown = { current: QUESTION.replace('Your next response will be slower and use more tokens', 'A PreModelSwitch hook asked you to confirm') }
      const seen = world(on, USAGE, { duringModel: model.duringModel, screen: () => shown.current })
      inTmux(on)
      const clock = await start($, on)
      await clock.advance(3_000)
      shown.current = QUESTION.replace('❯ 1. Yes', '  1. Yes').replace('  2. No', '❯ 2. No')
      await clock.advance(2_000)
      shown.current = `${QUESTION}────────\n❯ \n────────\n  ⏵⏵ bypass permissions on\n` // quoted in the transcript, the prompt beneath
      await clock.advance(2_000)
      expect(seen.tmux.filter(argv => argv[1] === 'send-keys')).toEqual([])
      expect(seen.tmux.length).toBe(3)
      await answered(model, clock, seen)
      expect(seen.prompts[0]).not.toContain('Switch model?')
    })

    test('Enter is pressed twice at most; then the person is told', async ($, on) => {
      const model = held()
      const seen = world(on, USAGE, { duringModel: model.duringModel, screen: () => QUESTION })
      inTmux(on)
      const clock = await start($, on)
      await clock.advance(18_000)
      expect(seen.tmux.filter(argv => argv[1] === 'send-keys').length).toBe(2)
      expect(told(seen)).toEqual([])
      await clock.advance(4_000)
      expect(told(seen)).toEqual(['CTM: the switch to haiku has waited 21 s – if "Switch model?" is open, press Enter to confirm it'])
      expect(seen.notices).toEqual(told(seen))
      const looks = seen.tmux.length
      await clock.advance(60_000)
      expect(seen.tmux.length).toBe(looks) // nothing more to do
      await answered(model, clock, seen)
      expect(seen.prompts[0]).toContain('The engine asked "Switch model?" all the same; CTM pressed Enter on it through tmux, and the switch took 82 s.')
    })

    test('in tmux a wait at anything but that question is told after 20 s, without a key', async ($, on) => {
      const model = held()
      const hooks = QUESTION.replace('Your next response will be slower and use more tokens', 'A PreModelSwitch hook asked you to confirm')
      const seen = world(on, USAGE, { duringModel: model.duringModel, screen: () => hooks })
      inTmux(on)
      const clock = await start($, on)
      await clock.advance(18_000)
      expect(told(seen)).toEqual([])
      await clock.advance(4_000)
      expect(told(seen)).toEqual(['CTM: the switch to haiku has waited 21 s – if "Switch model?" is open, press Enter to confirm it'])
      expect(seen.notices).toEqual(told(seen))
      await clock.advance(40_000)
      expect(told(seen).length).toBe(1)
      expect(seen.tmux.filter(argv => argv[1] === 'send-keys')).toEqual([])
      await answered(model, clock, seen)
      expect(seen.prompts[0]).toContain('The switch waited 62 s, most likely at the engine\'s "Switch model?" question, until a person answered it.')
    })

    for (const [name, ttys] of [
      ['a pane that is another terminal than this session\'s', { paneTty: '/dev/ttys099' }],
      ['a pane while the session\'s own terminal cannot be told', { ownTty: null }],
    ] as const) {
      test(`${name} gets no look and no key; the person is told`, async ($, on) => {
        const model = held()
        const seen = world(on, USAGE, { duringModel: model.duringModel, screen: () => QUESTION, ...ttys })
        inTmux(on)
        const clock = await start($, on)
        await clock.advance(22_000)
        expect(seen.tmux).toEqual([])
        expect(seen.paneChecks.length).toBe(1)
        expect(told(seen)).toEqual(['CTM: the switch to haiku has waited 21 s – if "Switch model?" is open, press Enter to confirm it'])
        await answered(model, clock, seen)
        expect(seen.prompts[0]).toContain('most likely at the engine\'s "Switch model?" question, until a person answered it.')
      })
    }

    test('outside tmux it runs no tmux and tells the person after 20 s', async ($, on) => {
      const model = held()
      const seen = world(on, USAGE, { duringModel: model.duringModel, screen: () => QUESTION })
      inTmux(on, null)
      const clock = await start($, on)
      await clock.advance(18_000)
      expect(told(seen)).toEqual([])
      await clock.advance(4_000)
      expect(told(seen)).toEqual(['CTM: the switch to haiku has waited 21 s – if "Switch model?" is open, press Enter to confirm it'])
      expect(seen.notices).toEqual(told(seen))
      await clock.advance(40_000)
      expect(told(seen).length).toBe(1)
      expect(seen.tmux).toEqual([])
      await answered(model, clock, seen)
      expect(seen.prompts[0]).toContain('The switch waited 62 s, most likely at the engine\'s "Switch model?" question, until a person answered it.')
    })

    test('with nobody at the prompt it does not touch the pane it inherited', async ($, on) => {
      const model = held()
      const seen = world(on, USAGE, { duringModel: model.duringModel, screen: () => QUESTION })
      inTmux(on)
      const clock = await start($, on, false)
      await clock.advance(10_000)
      expect(seen.tmux).toEqual([])
      expect(seen.paneChecks).toEqual([])
      await answered(model, clock, seen)
    })

    test('the note names what the hook saw of the switch', async ($, on) => {
      const model = held()
      const seen = world(on, USAGE, {
        duringModel: async () => {
          await $.classic.PreModelSwitch({ ...PRE, requested_model: 'claude-fable-5-2', to_model: 'claude-fable-5-2' } as never)
          await model.duringModel()
        },
        screen: () => QUESTION,
      })
      on('classic.PreModelSwitch', () => ({}) as never)
      inTmux(on)
      const clock = await start($, on)
      await clock.advance(3_000)
      await answered(model, clock, seen)
      expect(seen.prompts[0]).toContain(
        `What CTM saw: CTM's PreModelSwitch hook did not take it for its own (requested_model "claude-fable-5-2", to_model "claude-fable-5-2", source command).`,
      )
    })

    test('a switch that goes through at once runs no tmux and adds nothing to the note', async ($, on) => {
      const seen = world(on, USAGE, { screen: () => QUESTION })
      inTmux(on)
      const clock = mock.clock(on, { now: 1_000_000 })
      on('turn.complete', () => ({ text: '' }) as never)
      on('session.start', () => ({ cwd: '/' }) as never)
      await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true } as never)
      await $.tool.call(sw({ model: 'haiku' }))
      await $.turn.complete(turn)
      await clock.advance(60_000)
      expect(seen.tmux).toEqual([])
      expect(told(seen)).toEqual([])
      expect(seen.prompts[0]).not.toContain('Switch model?')
    })
  })

  test('puts the person’s default back where /model saved the switch for new sessions', async ($, on) => {
    const path = '/home/u/.claude/settings.json'
    const files: Record<string, string> = { [path]: `${JSON.stringify({ theme: 'dark', model: 'fable', effortLevel: 'high' }, null, 2)}\n` }
    const seen = world(on, USAGE, { savesDefaultIn: { path, files } })
    on('env.get', (_$, e) => ({ value: (e as unknown as { name: string }).name === 'HOME' ? '/home/u' : undefined }) as never)
    on('fs.read', (_$, e) => {
      const text = files[(e as unknown as { path: string }).path]
      if (text === undefined) throw new Error('ENOENT')
      return { value: text } as never
    })
    on('fs.write', (_$, e) => {
      files[e.path] = e.text
      return { value: undefined } as never
    })
    const clock = mock.clock(on, { now: 1_000_000 })
    on('turn.complete', () => ({ text: '' }) as never)

    await $.tool.call(sw({ model: 'haiku' }))
    await $.turn.complete(turn)
    await clock.advance(2_000)
    expect(seen.model.current).toBe('claude-haiku-5-5') // the session runs on the new model
    expect(files[path]).toBe(`${JSON.stringify({ theme: 'dark', model: 'fable', effortLevel: 'high' }, null, 2)}\n`)
    expect(seen.prompts[0]).toContain('[CTM] Your model was switched as you scheduled: now claude-haiku-5-5 (was claude-opus-5-5).')
    expect(seen.prompts[0]).toContain('CTM put the previous default back (model: "fable")')
  })

  test('where the settings named no model, the one /model saved goes again', async ($, on) => {
    const path = '/home/u/.claude/settings.json'
    const files: Record<string, string> = { [path]: '{\n  "theme": "dark"\n}\n' }
    const seen = world(on, USAGE, { savesDefaultIn: { path, files } })
    on('env.get', (_$, e) => ({ value: (e as unknown as { name: string }).name === 'HOME' ? '/home/u' : undefined }) as never)
    on('fs.read', (_$, e) => ({ value: files[(e as unknown as { path: string }).path] ?? '' }) as never)
    on('fs.write', (_$, e) => {
      files[e.path] = e.text
      return { value: undefined } as never
    })
    const clock = mock.clock(on, { now: 1_000_000 })
    on('turn.complete', () => ({ text: '' }) as never)

    await $.tool.call(sw({ model: 'haiku' }))
    await $.turn.complete(turn)
    await clock.advance(2_000)
    expect(JSON.parse(files[path] ?? '')).toEqual({ theme: 'dark' })
    expect(seen.prompts[0]).toContain('(model: none, removed again)')
  })

  describe('several sessions switch at the same time', () => {
    const path = '/home/u/.claude/settings.json'
    const KEY = 'default:model'
    const NOW = 1_000_000
    // The person's settings file, and what `/model` saves in it.
    const settingsFile = (on: On, settings: Record<string, unknown>) => {
      const files: Record<string, string> = { [path]: `${JSON.stringify(settings, null, 2)}\n` }
      on('env.get', (_$, e) => ({ value: (e as unknown as { name: string }).name === 'HOME' ? '/home/u' : undefined }) as never)
      on('fs.read', (_$, e) => ({ value: files[(e as unknown as { path: string }).path] ?? '' }) as never)
      on('fs.write', (_$, e) => {
        files[e.path] = e.text
        return { value: undefined } as never
      })
      return {
        files,
        model: () => JSON.parse(files[path] ?? '{}').model as unknown,
        // As another session's /model does.
        save: (model: string) => (files[path] = `${JSON.stringify({ ...JSON.parse(files[path] ?? '{}'), model }, null, 2)}\n`),
      }
    }
    // $.store as the sessions of a machine share it: a version per key, compare-and-set.
    // `put` writes as another session does; `beforeSet` runs once, ahead of the next write.
    const sharedStore = (on: On, entries: Record<string, unknown> = {}) => {
      const values = new Map<string, unknown>(Object.entries(entries))
      const versions = new Map<string, number>()
      let last = 0
      const versionOf = (key: string): number => {
        if (!values.has(key)) return 0
        if (!versions.has(key)) versions.set(key, ++last)
        return versions.get(key) as number
      }
      const store = {
        get: (key: string) => values.get(key) as { has: boolean; was?: unknown; holders: Record<string, number> } | undefined,
        put: (key: string, value: unknown) => {
          values.set(key, value)
          versions.set(key, ++last)
        },
        beforeSet: null as (() => void) | null,
        sets: 0,
      }
      on('store.get', (_$, e) => ({ value: values.get(e.key), ...(e.isVersioned ? { version: versionOf(e.key) } : {}) }) as never)
      on('store.set', (_$, e) => {
        const first = store.beforeSet
        store.beforeSet = null
        first?.()
        store.sets += 1
        if (e.ifVersion !== undefined && versionOf(e.key) !== e.ifVersion) return { value: { isSet: false, version: versionOf(e.key) } } as never
        store.put(e.key, JSON.parse(JSON.stringify(e.value)))
        return { value: e.ifVersion !== undefined ? { isSet: true, version: versionOf(e.key) } : undefined } as never
      })
      on('store.delete', (_$, e) => {
        if (e.ifVersion !== undefined && versionOf(e.key) !== e.ifVersion) return { value: { isDeleted: false, version: versionOf(e.key) } } as never
        values.delete(e.key)
        versions.delete(e.key)
        return { value: e.ifVersion !== undefined ? { isDeleted: true, version: 0 } : undefined } as never
      })
      return store
    }
    const run = async ($: Engine, on: On, model = 'haiku') => {
      const clock = mock.clock(on, { now: NOW })
      on('turn.complete', () => ({ text: '' }) as never)
      on('session.id', () => ({ value: 'sess-1' }) as never)
      await $.tool.call(sw({ model }))
      await $.turn.complete(turn)
      await clock.advance(2_000)
      return clock
    }

    test('alone, it holds the default while /model runs and lets go after', async ($, on) => {
      const file = settingsFile(on, { theme: 'dark', model: 'fable' })
      const store = sharedStore(on)
      const during: unknown[] = []
      const seen = world(on, USAGE, { savesDefaultIn: { path, files: file.files }, duringModel: async () => void during.push(store.get(KEY)) })
      await run($, on)
      expect(during).toHaveLength(1)
      const held = during[0] as { has: boolean; was: unknown; holders: Record<string, number> }
      expect({ has: held.has, was: held.was }).toEqual({ has: true, was: 'fable' })
      expect(Object.keys(held.holders)).toHaveLength(1)
      expect(Object.keys(held.holders)[0]).toContain('sess-1:')
      expect(file.model()).toBe('fable')
      expect(store.get(KEY)).toBeUndefined() // the next switch reads the file again
      expect(seen.prompts[0]).toContain('CTM put the previous default back (model: "fable")')
    })

    test('what another session’s /model just saved is not taken for the person’s default', async ($, on) => {
      // The other session read "fable" and holds it; its /model has saved "sonnet" already.
      const file = settingsFile(on, { theme: 'dark', model: 'sonnet' })
      const store = sharedStore(on, { [KEY]: { has: true, was: 'fable', holders: { 'sess-2:999000:1': NOW - 1_000 } } })
      const seen = world(on, USAGE, { savesDefaultIn: { path, files: file.files } })
      await run($, on)
      expect(seen.model.current).toBe('claude-haiku-5-5')
      expect(file.model()).toBe('fable')
      expect(seen.prompts[0]).toContain('CTM put the previous default back (model: "fable")')
      // The other session still holds it; this one is out.
      expect(store.get(KEY)).toEqual({ has: true, was: 'fable', holders: { 'sess-2:999000:1': NOW - 1_000 } })
    })

    test('where the other session read that the settings named no model, none stays', async ($, on) => {
      const file = settingsFile(on, { theme: 'dark', model: 'sonnet' })
      sharedStore(on, { [KEY]: { has: false, holders: { 'sess-2:999000:1': NOW - 1_000 } } })
      const seen = world(on, USAGE, { savesDefaultIn: { path, files: file.files } })
      await run($, on)
      expect(JSON.parse(file.files[path] ?? '')).toEqual({ theme: 'dark' })
      expect(seen.prompts[0]).toContain('(model: none, removed again)')
    })

    test('a session that joins between this one’s look and its write is seen', async ($, on) => {
      const file = settingsFile(on, { model: 'fable' })
      const store = sharedStore(on)
      const seen = world(on, USAGE, { savesDefaultIn: { path, files: file.files } })
      // Ahead of this session's first write the other one joins, and its /model saves at once.
      store.beforeSet = () => {
        store.put(KEY, { has: true, was: 'fable', holders: { 'sess-2:999999:1': NOW + 1_000 } })
        file.save('sonnet')
      }
      await run($, on)
      expect(file.model()).toBe('fable')
      expect(seen.prompts[0]).toContain('CTM put the previous default back (model: "fable")')
      expect(Object.keys(store.get(KEY)?.holders ?? {})).toEqual(['sess-2:999999:1'])
    })

    test('a holder that went silent (a crash) no longer speaks for the default', async ($, on) => {
      // Its entry says "fable"; the person has chosen "opus" since.
      const file = settingsFile(on, { model: 'opus' })
      const store = sharedStore(on, { [KEY]: { has: true, was: 'fable', holders: { 'sess-2:1:1': NOW - 61_000 } } })
      const seen = world(on, USAGE, { savesDefaultIn: { path, files: file.files } })
      await run($, on)
      expect(file.model()).toBe('opus')
      expect(seen.prompts[0]).toContain('CTM put the previous default back (model: "opus")')
      expect(store.get(KEY)).toBeUndefined()
    })

    test('it beats while /model waits, so a long wait does not look like a crash', async ($, on) => {
      const file = settingsFile(on, { model: 'fable' })
      const store = sharedStore(on)
      let answer = () => {}
      const open = new Promise<void>(resolve => (answer = resolve))
      const seen = world(on, USAGE, { savesDefaultIn: { path, files: file.files }, duringModel: () => open })
      const clock = await run($, on) // /model runs since NOW + 1 s, and stays open
      const started = Object.values(store.get(KEY)?.holders ?? {})[0] as number
      await clock.advance(95_000)
      const beat = Object.values(store.get(KEY)?.holders ?? {})[0] as number
      expect(beat - started).toBe(90_000)
      // The entry is gone (the others took this session for dead): the next beat puts it back.
      store.put(KEY, undefined)
      await clock.advance(10_000)
      expect(store.get(KEY)).toMatchObject({ has: true, was: 'fable' })
      answer()
      for (let i = 0; i < 50 && seen.prompts.length === 0; i++) await clock.advance(10)
      expect(file.model()).toBe('fable')
      expect(store.get(KEY)).toBeUndefined()
      const sets = store.sets
      await clock.advance(60_000)
      expect(store.sets).toBe(sets) // no beat after the command
    })

    test('a store that takes no write leaves it at the file read before the command', async ($, on) => {
      const file = settingsFile(on, { model: 'fable' })
      on('store.get', (_$, e) => ({ value: undefined, ...(e.isVersioned ? { version: 0 } : {}) }) as never)
      on('store.set', () => {
        throw new Error('store: lock timeout')
      })
      const seen = world(on, USAGE, { savesDefaultIn: { path, files: file.files } })
      await run($, on)
      expect(file.model()).toBe('fable')
      expect(seen.prompts[0]).toContain('CTM put the previous default back (model: "fable")')
    })
  })

  test('compacts first, then switches, then resumes once', async ($, on) => {
    const seen = world(on)
    const clock = mock.clock(on, { now: 1_000_000 })
    on('turn.complete', () => ({ text: '' }) as never)

    await $.tool.call(sw({ model: 'sonnet', reset: 'compact', instructions: INSTRUCTIONS }))
    await $.turn.complete(turn)
    await clock.advance(1_000)
    expect(seen.compacts).toEqual([INSTRUCTIONS])
    expect(seen.commands).toEqual([])
    await clock.advance(1_000)

    expect(seen.commands).toEqual(['model sonnet'])
    expect(seen.prompts.length).toBe(1)
    expect(seen.prompts[0]).toContain('[CTM] Your conversation was compacted as you scheduled.')
    expect(seen.prompts[0]).toContain('now claude-sonnet-5-5 (was claude-opus-5-5)')
    expect(seen.prompts[0]).toContain('after compact + model switch to sonnet')
  })

  test('clears first, then switches once the clear is confirmed', async ($, on) => {
    const seen = world(on)
    const clock = mock.clock(on, { now: 1_000_000 })
    on('turn.complete', () => ({ text: '' }) as never)

    await $.tool.call(sw({ model: 'haiku', reset: 'clear' }))
    await $.turn.complete(turn)
    await clock.advance(1_000)
    expect(seen.commands).toEqual(['clear'])

    await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } } as never)
    await clock.advance(1_000)
    expect(seen.commands).toEqual(['clear', 'model haiku'])
    expect(seen.prompts[0]).toContain('[CTM] Your conversation was cleared completely as you scheduled.')
    expect(seen.prompts[0]).toContain('now claude-haiku-5-5')
    expect(seen.prompts[0]).toContain(RESUME)
  })

  test('a refused switch (policy, allowlist) keeps the model and still sends the resume prompt', async ($, on) => {
    const seen = world(on, USAGE, { refuseModel: "Model 'opus' is not allowed by your organization's policy" })
    const clock = mock.clock(on, { now: 1_000_000 })
    on('turn.complete', () => ({ text: '' }) as never)

    await $.tool.call(sw({ model: 'opus' }))
    await $.turn.complete(turn)
    await clock.advance(2_000)

    expect(seen.model.current).toBe('claude-opus-5-5')
    expect(seen.prompts.length).toBe(1)
    expect(seen.prompts[0]).toContain(
      `[CTM] The switch to model "opus" you scheduled failed. Command: /model opus – the engine answered: "Model 'opus' is not allowed by your organization's policy". You are still on claude-opus-5-5.`,
    )
    expect(seen.prompts[0]).toContain(RESUME)
  })

  test('a failed reset skips the switch', async ($, on) => {
    const seen = world(on, USAGE, { headless: true })
    const clock = mock.clock(on, { now: 1_000_000 })
    on('turn.complete', () => ({ text: '' }) as never)
    await $.tool.call(sw({ model: 'haiku', reset: 'compact', instructions: INSTRUCTIONS }))
    await $.turn.complete(turn)
    await clock.advance(11 * 60_000)
    expect(seen.commands).toEqual([`compact ${INSTRUCTIONS}`])
    expect(seen.model.current).toBe('claude-opus-5-5')
    expect(seen.prompts[0]).toContain('The model switch to "haiku" was skipped as well.')
  })

  test('an interrupted turn drops the scheduled switch', async ($, on) => {
    const seen = world(on)
    const clock = mock.clock(on, { now: 1_000_000 })
    on('turn.complete', () => ({ text: '' }) as never)
    await $.tool.call(sw({ model: 'haiku' }))
    await $.turn.complete({ ...(turn as object), isAborted: true } as never)
    await clock.advance(2_000)
    expect(seen.commands).toEqual([])
    expect(seen.prompts).toEqual([])
  })
})

describe('model catalog', () => {
  test('lists each model with what it is good for, its target and effort levels', async ($, on) => {
    const seen = world(on, USAGE, { catalog: true, effort: 'medium' })
    mock.clock(on, { now: 1_000_000 })
    const r = String((await $.tool.call({ tool: 'mcp__ctm__models' } as never)).result)
    expect(r).toContain('- Current effort: medium')
    expect(r).toContain('  - opus → claude-opus-5-5: Opus 5.5 · Best for everyday, complex tasks (effort low–max, fast mode)')
    expect(r).toContain('  - haiku → claude-haiku-5-5: Haiku 5.5 · Fastest for quick answers (effort low–high)')
    expect(r).toContain('  - default → claude-sonnet-5-5: Sonnet 5.5 · Efficient for routine tasks')
    expect(r).toContain('  Also accepted: sonnet, sonnet[1m], opus[1m], or a full model ID')
    expect(seen.spawns[0]).toContain('--input-format')

    await $.tool.call({ tool: 'mcp__ctm__models' } as never)
    expect(seen.spawns.length).toBe(1) // cached
  })

  test('is kept for 15 minutes, then fetched again', async ($, on) => {
    const seen = world(on, USAGE, { catalog: true })
    const clock = mock.clock(on, { now: 1_000_000 })
    await $.tool.call({ tool: 'mcp__ctm__models' } as never)
    await clock.advance(14 * 60_000)
    await $.tool.call({ tool: 'mcp__ctm__models' } as never)
    expect(seen.spawns.length).toBe(1)
    await clock.advance(60_000)
    await $.tool.call({ tool: 'mcp__ctm__models' } as never)
    expect(seen.spawns.length).toBe(2)
  })

  test('without the catalog it falls back to the bare list, and does not retry on every call', async ($, on) => {
    const seen = world(on)
    mock.clock(on, { now: 1_000_000 })
    const r = String((await $.tool.call({ tool: 'mcp__ctm__models' } as never)).result)
    expect(r).toContain('- Available: default, sonnet, opus, haiku')
    expect(r).not.toContain('good for')
    await $.tool.call({ tool: 'mcp__ctm__models' } as never)
    expect(seen.spawns.length).toBe(1)
  })

  test('an alias only the catalog lists needs no test request', async ($, on) => {
    const seen = world(on, USAGE, { catalog: true })
    mock.clock(on, { now: 1_000_000 })
    expect((await $.tool.call({ tool: 'mcp__ctm__switch_model', model: 'haiku', resumePrompt: RESUME } as never)).deny).toBeUndefined()
    expect(seen.checks).toEqual([])
  })
})

describe('set_effort', () => {
  const ef = (extra: Record<string, unknown>) => ({ tool: 'mcp__ctm__set_effort', ...extra }) as never

  test('refuses a level that is none, subagents, and a level the model does not support', async ($, on) => {
    world(on, USAGE, { catalog: true })
    mock.clock(on, { now: 1_000_000 })
    expect((await $.tool.call(ef({ level: 'ultra' }))).deny).toMatch(/"level" must be one of low, medium, high, xhigh, max, auto/)
    expect((await $.tool.call(ef({ level: 'high', agentId: 'sub-1' }))).deny).toMatch(/main agent/)
  })

  test('sets the effort after the turn through /effort and tells the model to carry on', async ($, on) => {
    const seen = world(on, USAGE, { effort: 'medium' })
    const clock = mock.clock(on, { now: 1_000_000 })
    on('turn.complete', () => ({ text: '' }) as never)

    const r = await $.tool.call(ef({ level: 'xhigh' }))
    expect(String(r.result)).toContain('effort xhigh scheduled for the end of this turn (now medium)')
    await $.turn.complete(turn)
    await clock.advance(2_000)

    expect(seen.commands).toEqual(['effort xhigh'])
    expect(seen.prompts.length).toBe(1)
    expect(seen.prompts[0]).toContain('[CTM] Your effort was set as you scheduled: now xhigh (was medium).')
    expect(seen.prompts[0]).toContain('Current model: claude-opus-5-5, effort xhigh')
    expect(seen.prompts[0]).toContain('Carry on with your task where you left off')

    // its own cooldown – a model switch is still possible
    expect((await $.tool.call(ef({ level: 'max' }))).deny).toMatch(/last effort change was too recent/)
    expect((await $.tool.call({ tool: 'mcp__ctm__switch_model', model: 'haiku', resumePrompt: RESUME } as never)).deny).toBeUndefined()
  })

  test('a refused effort keeps the level and names the command and the answer', async ($, on) => {
    const seen = world(on, USAGE, { refuseEffort: 'Invalid argument: max. Not allowed here', effort: 'medium' })
    const clock = mock.clock(on, { now: 1_000_000 })
    on('turn.complete', () => ({ text: '' }) as never)
    await $.tool.call(ef({ level: 'max', resumePrompt: 'Next step: rerun the failing test.' }))
    await $.turn.complete(turn)
    await clock.advance(2_000)
    expect(seen.prompts[0]).toContain(
      '[CTM] The effort change to "max" you scheduled failed. Command: /effort max – the engine answered: "Invalid argument: max. Not allowed here". Your effort is unchanged (medium).',
    )
    expect(seen.prompts[0]).toContain('Next step: rerun the failing test.')
  })

  test('switch_model can set the effort for the new model in the same go, model first', async ($, on) => {
    const seen = world(on, USAGE, { catalog: true, effort: 'medium' })
    const clock = mock.clock(on, { now: 1_000_000 })
    on('turn.complete', () => ({ text: '' }) as never)

    const bad = await $.tool.call({ tool: 'mcp__ctm__switch_model', model: 'haiku', effort: 'max', resumePrompt: RESUME } as never)
    expect(bad.deny).toContain('haiku does not support effort "max" (it supports low, medium, high)')

    await $.tool.call({ tool: 'mcp__ctm__switch_model', model: 'haiku', effort: 'low', resumePrompt: RESUME } as never)
    await $.turn.complete(turn)
    await clock.advance(2_000)
    expect(seen.commands).toEqual(['model haiku', 'effort low'])
    expect(seen.prompts[0]).toContain('now claude-haiku-5-5 (was claude-opus-5-5)')
    expect(seen.prompts[0]).toContain('now low (was medium)')
    expect(seen.prompts[0]).toContain('after model switch to haiku + effort low')
  })
})

describe('set_ultracode', () => {
  const uc = (extra: Record<string, unknown>) => ({ tool: 'mcp__ctm__set_ultracode', ...extra }) as never

  test('refuses anything but true or false, and subagents', async ($, on) => {
    world(on)
    mock.clock(on, { now: 1_000_000 })
    expect((await $.tool.call(uc({ enabled: 'on' }))).deny).toMatch(/"enabled" must be true or false/)
    expect((await $.tool.call(uc({ enabled: true, agentId: 'sub-1' }))).deny).toMatch(/main agent/)
  })

  test('turns Ultracode on after the turn through /effort ultracode on and tells the model to carry on', async ($, on) => {
    const seen = world(on, USAGE, { effort: 'high' })
    const clock = mock.clock(on, { now: 1_000_000 })
    on('turn.complete', () => ({ text: '' }) as never)

    const r = await $.tool.call(uc({ enabled: true }))
    expect(String(r.result)).toContain('Ultracode on scheduled for the end of this turn')
    await $.turn.complete(turn)
    await clock.advance(2_000)

    expect(seen.commands).toEqual(['effort ultracode on'])
    expect(seen.prompts.length).toBe(1)
    expect(seen.prompts[0]).toContain('[CTM] Ultracode was turned on as you scheduled.')
    expect(seen.prompts[0]).toContain('Current model: claude-opus-5-5, effort high, Ultracode on')
    expect(seen.prompts[0]).toContain('now with Ultracode on')

    // its own cooldown – an effort change is still possible
    expect((await $.tool.call(uc({ enabled: false }))).deny).toMatch(/last Ultracode change was too recent/)
    expect((await $.tool.call({ tool: 'mcp__ctm__set_effort', level: 'max' } as never)).deny).toBeUndefined()
  })

  test('a refused change names the command and the answer', async ($, on) => {
    const seen = world(on, USAGE, { refuseUltracode: 'Ultracode needs dynamic workflows enabled (see /config). Valid options are: …' })
    const clock = mock.clock(on, { now: 1_000_000 })
    on('turn.complete', () => ({ text: '' }) as never)
    await $.tool.call(uc({ enabled: true, resumePrompt: 'Next step: audit the parser.' }))
    await $.turn.complete(turn)
    await clock.advance(2_000)
    expect(seen.prompts[0]).toContain(
      '[CTM] Turning Ultracode on as you scheduled failed. Command: /effort ultracode on – the engine answered: "Ultracode needs dynamic workflows enabled (see /config). Valid options are: …". Ultracode is unchanged.',
    )
    expect(seen.prompts[0]).toContain('Next step: audit the parser.')
  })

  test('joins an effort change in the same turn, effort first – an effort change may turn Ultracode off', async ($, on) => {
    const seen = world(on, USAGE, { effort: 'medium', effortTurnsUltracodeOff: true })
    const clock = mock.clock(on, { now: 1_000_000 })
    on('turn.complete', () => ({ text: '' }) as never)
    await $.tool.call(uc({ enabled: true }))
    const r = await $.tool.call({ tool: 'mcp__ctm__set_effort', level: 'xhigh' } as never)
    expect(String(r.result)).toContain('added to the reset or switch already scheduled')
    await $.turn.complete(turn)
    await clock.advance(2_000)
    expect(seen.commands).toEqual(['effort xhigh', 'effort ultracode on'])
    expect(seen.prompts.length).toBe(1)
    expect(seen.prompts[0]).toContain('after effort xhigh + Ultracode on')
    expect(seen.prompts[0]).not.toContain('turned Ultracode off')
  })

  test('a reset or model switch scheduled after it keeps the Ultracode change', async ($, on) => {
    const seen = world(on)
    const clock = mock.clock(on, { now: 1_000_000 })
    on('turn.complete', () => ({ text: '' }) as never)
    await $.tool.call(uc({ enabled: true }))
    await $.tool.call({ tool: 'mcp__ctm__switch_model', model: 'haiku', resumePrompt: RESUME } as never)
    await $.turn.complete(turn)
    await clock.advance(2_000)
    expect(seen.commands).toEqual(['model haiku', 'effort ultracode on'])
  })

  test('a failed Ultracode on after an effort change that turned it off says it is off', async ($, on) => {
    const seen = world(on, USAGE, { effortTurnsUltracodeOff: true, refuseUltracode: "Ultracode isn't available on claude-opus-5-5." })
    const clock = mock.clock(on, { now: 1_000_000 })
    on('turn.complete', () => ({ text: '' }) as never)
    await $.tool.call({ tool: 'mcp__ctm__set_effort', level: 'high' } as never)
    await $.tool.call(uc({ enabled: true }))
    await $.turn.complete(turn)
    await clock.advance(2_000)
    expect(seen.prompts[0]).toContain('Ultracode is off: the effort change before it turned it off.')
    expect(seen.prompts[0]).not.toContain('Ultracode is unchanged.')
  })

  test('an effort change alone that turns Ultracode off says so', async ($, on) => {
    const seen = world(on, USAGE, { effort: 'medium', effortTurnsUltracodeOff: true })
    const clock = mock.clock(on, { now: 1_000_000 })
    on('turn.complete', () => ({ text: '' }) as never)
    await $.tool.call({ tool: 'mcp__ctm__set_effort', level: 'high' } as never)
    await $.turn.complete(turn)
    await clock.advance(2_000)
    expect(seen.prompts[0]).toContain('The engine turned Ultracode off with the effort change (mcp__ctm__set_ultracode turns it on again).')
    expect(seen.prompts[0]).toContain('effort high, Ultracode off')
  })

  test('the models tool shows Ultracode as CTM set it', async ($, on) => {
    world(on)
    const clock = mock.clock(on, { now: 1_000_000 })
    on('turn.complete', () => ({ text: '' }) as never)
    expect(String((await $.tool.call({ tool: 'mcp__ctm__models' } as never)).result)).toContain('- Ultracode: not changed by CTM')
    await $.tool.call(uc({ enabled: true }))
    await $.turn.complete(turn)
    await clock.advance(2_000)
    expect(String((await $.tool.call({ tool: 'mcp__ctm__models' } as never)).result)).toContain('- Ultracode: on')
  })

  test('the tool is registered', async ($, on) => {
    const seen = world(on)
    on('session.start', () => ({ cwd: '/' }) as never)
    await $.session.start({ cwd: '/' } as never)
    expect(seen.tools.map(t => t.name)).toEqual(expect.arrayContaining(['set_effort', 'set_ultracode']))
  })
})

describe('remote_control', () => {
  const rc = (extra: Record<string, unknown>) => ({ tool: 'mcp__ctm__remote_control', ...extra }) as never

  test('refuses anything but true or false, and subagents', async ($, on) => {
    world(on)
    mock.clock(on, { now: 1_000_000 })
    expect((await $.tool.call(rc({ enabled: 'off' }))).deny).toMatch(/"enabled" must be true or false/)
    expect((await $.tool.call(rc({ enabled: true, agentId: 'sub-1' }))).deny).toMatch(/main agent/)
  })

  test('turns Remote Control on after the turn and tells the model how it went', async ($, on) => {
    const seen = world(on)
    const clock = mock.clock(on, { now: 1_000_000 })
    on('turn.complete', () => ({ text: '' }) as never)
    const r = await $.tool.call(rc({ enabled: true }))
    expect(String(r.result)).toContain('Remote Control on scheduled for the end of this turn')
    await $.turn.complete(turn)
    await clock.advance(2_000)
    expect(seen.commands).toEqual(['remote-control'])
    expect(seen.prompts[0]).toContain('[CTM] Remote Control was turned on as you scheduled.')
    expect(String((await $.tool.call({ tool: 'mcp__ctm__models' } as never)).result)).toContain('- Remote Control: on')
  })

  test('already as asked on an engine that toggles: it is run again to put it back', async ($, on) => {
    const seen = world(on, USAGE, { remoteOn: true, noCommandList: true, remoteToggle: true })
    const clock = mock.clock(on, { now: 1_000_000 })
    on('turn.complete', () => ({ text: '' }) as never)
    await $.tool.call(rc({ enabled: true }))
    await $.turn.complete(turn)
    await clock.advance(2_000)
    expect(seen.commands).toEqual(['remote-control', 'remote-control'])
    expect(seen.prompts[0]).toContain('[CTM] Remote Control was already on; it stays on.')
  })

  test('already as asked and the command list shows it: nothing is run', async ($, on) => {
    const seen = world(on, USAGE, { remoteOn: true })
    const clock = mock.clock(on, { now: 1_000_000 })
    on('turn.complete', () => ({ text: '' }) as never)
    await $.tool.call(rc({ enabled: true }))
    await $.turn.complete(turn)
    await clock.advance(2_000)
    expect(seen.commands).toEqual([])
    expect(seen.prompts[0]).toContain('[CTM] Remote Control was already on; nothing to do.')
  })

  test('remote_control_status reads the state right away', async ($, on) => {
    const opts = { remoteOn: false }
    world(on, USAGE, opts)
    mock.clock(on, { now: 1_000_000 })
    const st = () => $.tool.call({ tool: 'mcp__ctm__remote_control_status' } as never).then(r => String(r.result))
    expect(await st()).toBe('CTM Remote Control: off.')
    opts.remoteOn = true
    expect(await st()).toContain('CTM Remote Control: on (connected')
    await $.tool.call(rc({ enabled: false }))
    expect(await st()).toContain('Scheduled for the end of this turn: Remote Control off.')
  })

  test('remote_control_status where there is no Remote Control', async ($, on) => {
    world(on, USAGE, { noRemote: true })
    mock.clock(on, { now: 1_000_000 })
    const r = await $.tool.call({ tool: 'mcp__ctm__remote_control_status' } as never)
    expect(String(r.result)).toContain('not available in this session')
  })

  test('turns it off with the word off, which opens no dialog', async ($, on) => {
    const opts = { remoteOn: true }
    const seen = world(on, USAGE, opts)
    const clock = mock.clock(on, { now: 1_000_000 })
    on('turn.complete', () => ({ text: '' }) as never)
    await $.tool.call(rc({ enabled: false }))
    await $.turn.complete(turn)
    await clock.advance(2_000)
    expect(seen.commands).toEqual(['remote-control off'])
    expect(opts.remoteOn).toBe(false)
    expect(seen.prompts[0]).toContain('[CTM] Remote Control was turned off as you scheduled. The engine answered: "Remote Control disconnected."')
  })

  test('off where the command list cannot be read: one run, also when it was off already', async ($, on) => {
    const seen = world(on, USAGE, { remoteOn: false, noCommandList: true })
    const clock = mock.clock(on, { now: 1_000_000 })
    on('turn.complete', () => ({ text: '' }) as never)
    await $.tool.call(rc({ enabled: false }))
    await $.turn.complete(turn)
    await clock.advance(2_000)
    expect(seen.commands).toEqual(['remote-control off'])
    expect(seen.prompts[0]).toContain('[CTM] Remote Control was already off; it stays off. The engine answered: "Remote Control is already off."')
  })

  test('off on an engine that toggles and was off already: put back', async ($, on) => {
    const opts = { remoteOn: false, noCommandList: true, remoteToggle: true }
    const seen = world(on, USAGE, opts)
    const clock = mock.clock(on, { now: 1_000_000 })
    on('turn.complete', () => ({ text: '' }) as never)
    await $.tool.call(rc({ enabled: false }))
    await $.turn.complete(turn)
    await clock.advance(2_000)
    expect(seen.commands).toEqual(['remote-control off', 'remote-control off'])
    expect(opts.remoteOn).toBe(false)
    expect(seen.prompts[0]).toContain('[CTM] Remote Control was already off; it stays off.')
  })

  test('off on an engine that opens its dialog instead: the failure names the dialog', async ($, on) => {
    const opts = { remoteOn: true, remoteNoOff: true }
    const seen = world(on, USAGE, opts)
    const clock = mock.clock(on, { now: 1_000_000 })
    on('turn.complete', () => ({ text: '' }) as never)
    await $.tool.call(rc({ enabled: false }))
    await $.turn.complete(turn)
    await clock.advance(2_000)
    expect(seen.commands).toEqual(['remote-control off'])
    expect(opts.remoteOn).toBe(true)
    expect(seen.prompts[0]).toContain(
      '[CTM] Turning Remote Control off as you scheduled failed. Command: /remote-control off – the engine answered: nothing. Remote Control is still on. The engine may have opened its Remote Control dialog instead',
    )
  })

  test('on never runs the bare command where the list says it is on: no dialog', async ($, on) => {
    const seen = world(on, USAGE, { remoteOn: true })
    const clock = mock.clock(on, { now: 1_000_000 })
    on('turn.complete', () => ({ text: '' }) as never)
    await $.tool.call(rc({ enabled: true }))
    await $.turn.complete(turn)
    await clock.advance(2_000)
    expect(seen.commands).toEqual([])
  })

  test('a failure comes back with the engine answer verbatim', async ($, on) => {
    const seen = world(on, USAGE, { refuseRemote: "Remote Control is disabled by your organization's policy." })
    const clock = mock.clock(on, { now: 1_000_000 })
    on('turn.complete', () => ({ text: '' }) as never)
    await $.tool.call(rc({ enabled: true }))
    await $.turn.complete(turn)
    await clock.advance(2_000)
    expect(seen.commands).toEqual(['remote-control'])
    expect(seen.prompts[0]).toContain(
      `[CTM] Turning Remote Control on as you scheduled failed. Command: /remote-control – the engine answered: "Remote Control is disabled by your organization's policy.". Remote Control is still off.`,
    )
  })

  for (const text of [
      'Remote Control is not available inside a cloud session.',
      'Remote Control could not verify the signed-in account \u2014 run /remote-control to reconnect',
      'Remote Control denied: policy cache miss (transient)',
      "Remote Control asks for a one-time confirmation before it's first enabled, and this session can't show it. Run /remote-control from an interactive Claude Code session.",
      'Error: You must be logged in to use Remote Control.',
    'Remote Control is not connected',
  ]) {
    test(`a real engine wording is a failure: ${text.slice(0, 50)}`, async ($, on) => {
      const seen = world(on, USAGE, { refuseRemote: text, noCommandList: true })
      const clock = mock.clock(on, { now: 1_000_000 })
      on('turn.complete', () => ({ text: '' }) as never)
      await $.tool.call(rc({ enabled: true }))
      await $.turn.complete(turn)
      await clock.advance(2_000)
      expect(seen.prompts.at(-1)).toContain('[CTM] Turning Remote Control on as you scheduled failed.')
      expect(seen.prompts.at(-1)).toContain(`the engine answered: "${text}"`)
    })
  }

  test('joins an effort change and runs after it', async ($, on) => {
    const seen = world(on)
    const clock = mock.clock(on, { now: 1_000_000 })
    on('turn.complete', () => ({ text: '' }) as never)
    await $.tool.call({ tool: 'mcp__ctm__set_effort', level: 'high' } as never)
    expect(String((await $.tool.call(rc({ enabled: true }))).result)).toContain('added to what is already scheduled')
    await $.turn.complete(turn)
    await clock.advance(2_000)
    expect(seen.commands).toEqual(['effort high', 'remote-control'])
  })

  test('the tool is registered', async ($, on) => {
    const seen = world(on)
    on('session.start', () => ({ cwd: '/' }) as never)
    await $.session.start({ cwd: '/' } as never)
    expect(seen.tools.map(t => t.name)).toEqual(expect.arrayContaining(['remote_control', 'remote_control_status']))
  })
})

describe('cooldowns', () => {
  test('the effort gap is its own option, independent of the reset gap', { options: { effortCooldownMinutes: 2, resetCooldownMinutes: 30 } }, async ($, on) => {
    world(on)
    const clock = mock.clock(on, { now: 1_000_000 })
    on('turn.complete', () => ({ text: '' }) as never)
    await $.tool.call({ tool: 'mcp__ctm__set_effort', level: 'high' } as never)
    await $.turn.complete(turn)
    await clock.advance(2_000)
    expect((await $.tool.call({ tool: 'mcp__ctm__set_effort', level: 'max' } as never)).deny).toMatch(/too recent/)
    await clock.advance(2 * 60_000)
    expect((await $.tool.call({ tool: 'mcp__ctm__set_effort', level: 'max' } as never)).deny).toBeUndefined()
  })

  test('0 turns the effort gap off', { options: { effortCooldownMinutes: 0 } }, async ($, on) => {
    world(on)
    const clock = mock.clock(on, { now: 1_000_000 })
    on('turn.complete', () => ({ text: '' }) as never)
    await $.tool.call({ tool: 'mcp__ctm__set_effort', level: 'high' } as never)
    await $.turn.complete(turn)
    await clock.advance(2_000)
    expect((await $.tool.call({ tool: 'mcp__ctm__set_effort', level: 'max' } as never)).deny).toBeUndefined()
  })
})

describe('subagents and soft pauses', () => {
  const HIGH: Usage = {
    context: { tokens: 84_000, window: 200_000, percent: 42 },
    rateLimits: [
      { kind: 'five_hour', percentUsed: 85, resetsAt: '2026-10-08T11:00:00.000Z' },
      { kind: 'seven_day', percentUsed: 41.2, resetsAt: '2026-10-12T09:00:00.000Z' },
    ],
  }
  const NINE = Date.parse('2026-10-08T09:00:00.000Z')

  test('the pause is a request: finish what must not be left half-done first', async ($, on) => {
    world(on, HIGH)
    mock.store(on, { settings: { compactThreshold: 'off', pauseAt: { five_hour: 80 } } })
    mock.clock(on, { now: NINE })
    expect(await status($)).toMatch(/please pause your work at the next clean point – first finish anything that must not be left half-done, then call mcp__ctm__limit_wakeup/)
  })

  test('with the account switcher installed, the pause points to another account first', async ($, on) => {
    world(on, HIGH)
    mock.store(on, { settings: { compactThreshold: 'off', pauseAt: { five_hour: 80 } } })
    mock.clock(on, { now: NINE })
    on('tool.list', () => ({ value: [{ name: 'mcp__account-switcher__switch' }, { name: 'mcp__account-switcher__accounts' }] }) as never)
    expect(await status($)).toMatch(/Before that: mcp__account-switcher__accounts shows whether another of the user's accounts has room – if one has and you may switch, switch to it \(mcp__account-switcher__switch\)/)
    // A subagent cannot switch: it is told to wait as before.
    expect(await status($, 'sub-1')).not.toMatch(/account-switcher/)
  })

  test('without the account switcher, no word of it', async ($, on) => {
    world(on, HIGH)
    mock.store(on, { settings: { compactThreshold: 'off', pauseAt: { five_hour: 80 } } })
    mock.clock(on, { now: NINE })
    on('tool.list', () => ({ value: [{ name: 'Bash' }] }) as never)
    expect(await status($)).not.toMatch(/account-switcher/)
  })

  test('a tool call is never held, even past the mark', async ($, on) => {
    world(on, HIGH)
    mock.store(on, { settings: { compactThreshold: 'off', pauseAt: { five_hour: 80 } } })
    mock.clock(on, { now: NINE })
    on('tool.call', { tool: 'Bash' }, () => ({ result: 'ran' }) as never)
    expect((await $.tool.call({ tool: 'Bash', command: 'ls', agentId: 'sub-1' } as never)).result).toBe('ran')
  })

  test('a subagent is told to wait inside limit_wakeup, not to end its turn', { options: { timeZone: 'UTC' } }, async ($, on) => {
    world(on, HIGH)
    mock.store(on, { settings: { compactThreshold: 'off', pauseAt: { five_hour: 80 } } })
    mock.clock(on, { now: NINE })
    const s = await status($, 'sub-1')
    expect(s).toMatch(/please pause – a request, not a hard stop.*for a subagent it waits inside the call until the limit is back below \(the window resets at 11:00\)/)
    expect(s).not.toMatch(/end your turn/)
  })

  test('[CTM limits: …] in a subagent prompt gives it its own pause thresholds', async ($, on) => {
    world(on, HIGH) // 5-hour at 85%: below the safety net, no common threshold
    mock.store(on, { settings: { compactThreshold: 'off' } })
    mock.clock(on, { now: NINE })
    let prompt = ''
    on('agent.spawn', (_$, e) => {
      prompt = e.prompt
      return { model: 'claude-haiku-5-5', agentId: 'sub-7' } as never
    })
    await $.agent.spawn({ prompt: 'Review the diff. [CTM limits: 5h=80 7d=off]', description: 'review' } as never)
    expect(prompt).not.toContain('[CTM limits')
    expect(prompt).toMatch(/^Review the diff\.\n\n\(CTM: your own pause thresholds are 5-hour limit 80%, 7-day limit off/)
    expect(await status($, 'sub-7')).toMatch(/5-hour limit at 85% ≥ your own pause threshold 80%: please pause/)
    expect(await status($)).not.toMatch(/pause/)
    expect(await status($, 'sub-8')).not.toMatch(/pause/)
  })

  test('a subagent sets only its own pause thresholds', async ($, on) => {
    world(on, HIGH)
    mock.store(on, { settings: { compactThreshold: 'off' } })
    mock.clock(on, { now: NINE })
    const r = String((await $.tool.call({ tool: 'mcp__ctm__settings', fiveHourPauseAt: 80, agentId: 'sub-1' } as never)).result)
    expect(r).toMatch(/^Your own pause thresholds: 5-hour limit 80%\./)
    expect(r).toMatch(/your own pause threshold 80%/)
    expect(await status($)).not.toMatch(/pause/)
    const r2 = String((await $.tool.call({ tool: 'mcp__ctm__settings', intervalMinutes: 5, agentId: 'sub-1' } as never)).result)
    expect(r2).toMatch(/intervalMinutes is the main agent's to set/)
  })

  test('limit_wakeup from a subagent waits inside the call', async ($, on) => {
    world(on, HIGH)
    mock.store(on, { settings: { compactThreshold: 'off', pauseAt: { five_hour: 80 } } })
    const clock = mock.clock(on, { now: NINE })
    await clock.set(Date.parse('2026-10-08T10:58:00.000Z'))
    let done = false
    const call = $.tool.call({ tool: 'mcp__ctm__limit_wakeup', limit: 'five_hour', note: 'Go on.', agentId: 'sub-1' } as never).then(
      r => ((done = true), r),
    )
    await clock.advance(60_000)
    expect(done).toBe(false)
    await clock.advance(70_000)
    const r = await call
    expect(String(r.result)).toMatch(/the 5-hour limit is below 80% again \(its window reset at 11:00\)\. Carry on/)
    expect(String(r.result)).toContain('Go on.')
  })
})

describe('server readings', () => {
  const NINE = Date.parse('2026-10-08T09:00:00.000Z')
  const HIGH: Usage = {
    context: { tokens: 84_000, window: 200_000, percent: 42 },
    rateLimits: [
      { kind: 'five_hour', percentUsed: 85, resetsAt: '2026-10-08T11:00:00.000Z' },
      { kind: 'seven_day', percentUsed: 41.2, resetsAt: '2026-10-12T09:00:00.000Z' },
    ],
  }
  // rate_limits as the meter answers when it reached the server (limits[] is there).
  const meter = (five: number, extra: Record<string, unknown> = {}) => ({
    five_hour: { utilization: five, resets_at: '2026-10-08T11:00:00.000Z' },
    seven_day: { utilization: 41.2, resets_at: '2026-10-12T09:00:00.000Z' },
    limits: [{ kind: 'five_hour' }, { kind: 'seven_day' }],
    ...extra,
  })
  const refresh = async ($: Engine) => String((await $.tool.call({ tool: 'mcp__ctm__status', refresh: true } as never)).result)
  const start = async ($: Engine, on: On) => {
    on('session.start', () => ({ cwd: '/' }) as never)
    on('turn.complete', () => ({ text: '' }) as never)
    await $.session.start({ cwd: '/' } as never)
  }

  test('a wake-up goes by the real server value, read without a model request', async ($, on) => {
    const seen = world(on, HIGH)
    mock.store(on, { settings: { compactThreshold: 'off', intervalMinutes: 60, pauseAt: { five_hour: 80 } } })
    const clock = mock.clock(on, { now: NINE })
    await start($, on)
    seen.server.current = meter(85)
    await $.tool.call({ tool: 'mcp__ctm__limit_wakeup', limit: 'five_hour', note: 'Go on.' } as never)
    await clock.advance(119 * 60_000) // 10:59
    expect(seen.prompts).toHaveLength(0)
    expect(seen.usageFetches.length).toBe(2) // arming at 09:00, the interval check at 10:00
    seen.server.current = meter(3, { five_hour: { utilization: 3, resets_at: '2026-10-08T16:00:00.000Z' } })
    await clock.advance(60_000) // 11:00: the new window, as the server counts it
    expect(seen.prompts).toHaveLength(1)
    expect(seen.prompts[0]).toMatch(/the 5-hour limit is below 80% again \(it is at 3%\)/)
    expect(seen.prompts[0]).toMatch(/5-hour limit: 3% used[^\n]* · resets at \d\d:\d\d \(in 5 h 0 min\)\n/)
    expect(seen.prompts[0]).not.toContain('as of')
    expect(seen.prompts[0]).toContain('Go on.')

    const { argv, init } = seen.usageFetches[0]!
    expect(argv).toEqual(expect.arrayContaining(['-p', '--no-session-persistence', '--strict-mcp-config', '--setting-sources', '']))
    expect(JSON.parse(init.stdin!).request).toEqual({ subtype: 'get_usage', skip_behaviors: true })
    expect(init.env).toEqual({})
  })

  test('status refresh=true reads the server on demand, at most every 30 s', async ($, on) => {
    const seen = world(on)
    const clock = mock.clock(on, { now: NINE })
    seen.server.current = meter(30)
    const r = await refresh($)
    expect(r).toMatch(/5-hour limit: 30% used · resets at \d\d:\d\d \(in 2 h 0 min\)\n/)
    expect(await status($)).toContain('5-hour limit: 30% used, Δ ±0')
    const again = await refresh($)
    expect(again).toContain('No fresh reading from the server: the last one was asked for <1 min ago (at most every 30 s).')
    expect(seen.usageFetches.length).toBe(1)

    seen.server.current = null // a login without rate limits
    await clock.advance(31_000)
    const none = await refresh($)
    expect(none).toContain('No fresh reading from the server: this login has no rate limits to read.')
    expect(none).toContain('5-hour limit: 30% used') // the last good reading stays
  })

  test('a cached answer does not pass as fresh', async ($, on) => {
    const seen = world(on, HIGH)
    const clock = mock.clock(on, { now: NINE })
    seen.server.current = meter(10, { limits: undefined }) // no limits[]: the engine's cache
    const r = await refresh($)
    expect(r).toContain('5-hour limit: 85% used')
    expect(r).toContain('No fresh reading from the server: only a cached answer')

    await clock.advance(6 * 60_000) // past the first back-off
    seen.server.current = meter(10, { seven_day_breakdown: { as_of: '2026-10-08T08:00:00.000Z' } }) // an hour old
    expect(await refresh($)).toContain('only a cached answer')

    await clock.advance(11 * 60_000) // 09:17, past the second back-off
    seen.server.current = meter(10, { seven_day_breakdown: { as_of: '2026-10-08T09:17:00.000Z' } })
    expect(await refresh($)).toContain('5-hour limit: 10% used')
  })

  test('while idle it asks at most every 3 minutes', async ($, on) => {
    const seen = world(on, HIGH)
    mock.store(on, { settings: { compactThreshold: 'off', intervalMinutes: 1 } })
    const clock = mock.clock(on, { now: NINE })
    await start($, on)
    seen.server.current = meter(85)
    await $.tool.call({ tool: 'mcp__ctm__limit_wakeup', limit: 'five_hour', belowPercent: 50 } as never)
    await clock.advance(10 * 60_000)
    expect(seen.prompts).toHaveLength(0)
    expect(seen.usageFetches.length).toBeGreaterThanOrEqual(3)
    expect(seen.usageFetches.length).toBeLessThanOrEqual(4)
  })

  test('after a failure it backs off, doubling', async ($, on) => {
    const seen = world(on, HIGH)
    mock.store(on, { settings: { compactThreshold: 'off', intervalMinutes: 1 } })
    const clock = mock.clock(on, { now: NINE })
    await start($, on)
    await $.tool.call({ tool: 'mcp__ctm__limit_wakeup', limit: 'five_hour', belowPercent: 50 } as never)
    await clock.advance(20 * 60_000) // tries at 09:00 (arming), 09:05 (+5 min), 09:15 (+10 min)
    expect(seen.usageFetches.length).toBe(3)
    const r = await refresh($)
    expect(r).toContain(
      'No fresh reading from the server: the last attempt failed (the second claude exited with 1: failed); next try possible in 15 min.',
    )
    expect(r).toContain('5-hour limit: 85% used') // the session's own, as the fallback
  })

  test('the newest reading counts: each response\'s while the model works, the server\'s when none is newer', { options: { timeZone: 'UTC' } }, async ($, on) => {
    const seen = world(on) // the session's own reading: 23.5%
    on('turn.step', async function* (_$, e) {
      return { turnId: e.turnId, index: e.index, answer: 'ok', toolUses: [] } as never
    })
    const clock = mock.clock(on, { now: NINE })
    let step = 0
    const respond = async () => {
      for await (const _ of $.turn.step({ turnId: 't1', index: step++, model: 'claude-opus-5-5', messageCount: 1 } as never)) void _
    }
    seen.server.current = meter(30)
    expect(await status($)).toContain('5-hour limit: 30% used') // no response yet: the server's
    await clock.advance(60_000)
    await respond() // 09:01: a model response brings the session's own, newer
    seen.server.current = meter(31)
    await clock.advance(60_000) // 09:02
    expect(await status($)).toContain('5-hour limit: 23.5% used, Δ -6.5 pts') // the response's
    expect(seen.usageFetches.length).toBe(1) // a reading a minute old is not taken again
    await clock.advance(3 * 60_000) // 09:05: the newest reading is 4 min old
    expect(await status($)).toContain('5-hour limit: 31% used, Δ +7.5 pts')
    expect(seen.usageFetches.length).toBe(2)

    seen.server.current = undefined // the server cannot be read any more
    await clock.advance(4 * 60_000) // 09:09
    expect(await status($)).toMatch(/5-hour limit: 31% used[^\n]* · as of 09:05\n/)
    await respond() // 09:09: newer than the last server reading
    const r = await status($)
    expect(r).toContain('5-hour limit: 23.5% used')
    expect(r).not.toContain('as of')
  })

  // A weekly limit of one model's own, as the meter names it beside the 7-day limit.
  const fable = (percent: number) => ({ kind: 'weekly_scoped', group: 'weekly', percent, resets_at: '2026-10-12T09:00:00.000Z', scope: { model: { display_name: 'Fable', id: null }, surface: null } })
  const withFable = (percent: number) => meter(30, { limits: [{ kind: 'session' }, { kind: 'weekly_all' }, fable(percent)] })

  test('a model\'s own weekly limit gets a line of its own, with its delta', { options: { timeZone: 'UTC' } }, async ($, on) => {
    const seen = world(on)
    const clock = mock.clock(on, { now: NINE })
    seen.server.current = withFable(36)
    const r = await status($)
    expect(r).toContain('7-day limit: 41.2% used')
    expect(r).toMatch(/\n7-day Fable limit: 36% used · resets Mon 10-12 at 09:00 \(in 4 d 0 h\)$/)
    seen.server.current = withFable(37.5)
    await clock.advance(4 * 60_000)
    expect(await status($)).toMatch(/\n7-day Fable limit: 37\.5% used, Δ \+1\.5 pts · resets Mon 10-12 at 09:00 \(in 3 d 23 h\)$/)
  })

  test('where limits[] names no model, model_scoped[] is read; a model without a number is left out', async ($, on) => {
    const seen = world(on)
    mock.clock(on, { now: NINE })
    seen.server.current = meter(30, {
      model_scoped: [
        { display_name: 'Fable', utilization: 12, resets_at: '2026-10-12T09:00:00.000Z' },
        { display_name: 'Opus', utilization: null, resets_at: null },
      ],
    })
    const r = await status($)
    expect(r).toContain('7-day Fable limit: 12% used')
    expect(r).not.toContain('Opus')
  })

  test('while the model works a model\'s own limit is read every 10 minutes, and says "as of" in between', { options: { timeZone: 'UTC' } }, async ($, on) => {
    const seen = world(on)
    on('turn.step', async function* (_$, e) {
      return { turnId: e.turnId, index: e.index, answer: 'ok', toolUses: [] } as never
    })
    const clock = mock.clock(on, { now: NINE })
    let step = 0
    const respond = async () => {
      for await (const _ of $.turn.step({ turnId: 't1', index: step++, model: 'claude-opus-5-5', messageCount: 1 } as never)) void _
    }
    await start($, on)
    seen.server.current = withFable(36)
    expect(await status($)).toContain('7-day Fable limit: 36% used')
    await respond() // 09:00
    seen.server.current = withFable(38)
    await clock.advance(5 * 60_000)
    await respond() // 09:05: the responses bring the 5-hour and 7-day limit, not the model's own
    const between = await status($)
    expect(between).toMatch(/\n7-day Fable limit: 36% used, Δ ±0 · resets [^\n]+ · as of 09:00$/)
    expect(between).toMatch(/\n5-hour limit: 23\.5% used[^\n]*\(in [^\n]+\)\n/) // the response's, no "as of"
    expect(seen.usageFetches.length).toBe(1)
    await clock.advance(5 * 60_000) // 09:10: the server reading is 10 min old, the model still at work
    expect(seen.usageFetches.length).toBe(2)
    expect(await status($)).toMatch(/\n7-day Fable limit: 38% used, Δ \+2 pts · resets [^\n]+\)$/)
    await clock.advance(30 * 60_000) // no response any more: nothing is read for an idle session
    expect(seen.usageFetches.length).toBe(2)
  })

  test('an account without a model\'s own limit is not read while the model works', async ($, on) => {
    const seen = world(on)
    on('turn.step', async function* (_$, e) {
      return { turnId: e.turnId, index: e.index, answer: 'ok', toolUses: [] } as never
    })
    const clock = mock.clock(on, { now: NINE })
    await start($, on)
    seen.server.current = meter(30)
    await status($)
    for (let i = 0; i < 6; i++) {
      for await (const _ of $.turn.step({ turnId: 't1', index: i, model: 'claude-opus-5-5', messageCount: 1 } as never)) void _
      await clock.advance(5 * 60_000)
    }
    expect(seen.usageFetches.length).toBe(1)
  })

  test('fallbackModel "off": past modelPauseAt the block asks to carry on with another model – only on that model', { options: { timeZone: 'UTC' } }, async ($, on) => {
    const seen = world(on)
    mock.store(on, { settings: { compactThreshold: 'off', pauseAt: { model: 90 }, fallbackModel: 'off' } })
    const clock = mock.clock(on, { now: NINE })
    on('turn.complete', () => ({ text: '' }) as never)
    seen.server.current = withFable(92)
    const onOpus = await status($) // the session runs on Opus: Fable's limit does not hold it back
    expect(onOpus).toContain('7-day Fable limit: 92% used')
    expect(onOpus).not.toContain('⚑')
    seen.model.current = 'claude-fable-5-2'
    const r = await status($)
    expect(r).toMatch(/⚑ 7-day Fable limit at 92% ≥ your pause threshold 90%: this is the weekly limit of the model you run on \(the window resets Mon 10-12 at 09:00\)/)
    expect(r).toContain('carry on with another model (mcp__ctm__models lists them, mcp__ctm__switch_model switches')
    expect(r).toContain('call mcp__ctm__limit_wakeup (limit "model")')
    expect(r).not.toContain('account-switcher') // not installed here
    expect(String((await $.tool.call({ tool: 'mcp__ctm__status', agentId: 'sub-1' } as never)).result)).not.toContain('⚑') // main agent only
    await $.turn.complete(turn)
    await clock.advance(2_000)
    expect(seen.commands.some(c => c.startsWith('model'))).toBe(false) // no automatic switch
  })

  test('past the model\'s own limit CTM falls back to Opus at the end of the turn and tells the model', { options: { timeZone: 'UTC' } }, async ($, on) => {
    const seen = world(on)
    mock.store(on, { settings: { compactThreshold: 'off' } })
    const clock = mock.clock(on, { now: NINE })
    await start($, on)
    seen.model.current = 'claude-fable-5-2'
    seen.server.current = withFable(98)
    expect(await status($)).toMatch(
      /⚑ 7-day Fable limit at 98% ≥ the built-in safety threshold 97%[^\n]*: this is the weekly limit of the model you run on \(the window resets Mon 10-12 at 09:00\)\. CTM switches this session to opus by itself at the end of this turn/,
    )
    await $.turn.complete(turn)
    await clock.advance(2_000)
    expect(seen.commands).toContain('model opus')
    expect(seen.model.current).toBe('claude-opus-5-5')
    expect(seen.prompts).toHaveLength(1)
    const told = seen.prompts[0]!
    expect(told).toContain('[CTM] Automatic model fallback: the 7-day Fable limit is at 98% (≥ the built-in safety threshold 97%; the window resets Mon 10-12 at 09:00')
    expect(told).toContain('This session now runs on claude-opus-5-5 instead of claude-fable-5-2.')
    expect(told).toContain('call mcp__ctm__limit_wakeup with limit "model" and end your turn')
    expect(told).toContain('Model fallback: on claude-opus-5-5 instead of claude-fable-5-2 since')
    expect(told).toContain('mark every decision you take and every change you make with "[fallback: claude-opus-5-5]"')
    expect(told).not.toContain('⚑') // on Opus the Fable limit holds nothing back
    expect(told).not.toContain('Your last request did not go through')
    // Another turn end on the fallback while the limit is still full: nothing more.
    await $.turn.complete(turn)
    await clock.advance(2_000)
    expect(seen.prompts).toHaveLength(1)
    expect(seen.commands.filter(c => c.startsWith('model'))).toEqual(['model opus'])
  })

  test('waiting on the fallback: limit_wakeup "model" waits for the old model\'s limit and switches back first', { options: { timeZone: 'UTC' } }, async ($, on) => {
    const seen = world(on)
    mock.store(on, { settings: { compactThreshold: 'off', intervalMinutes: 60 } })
    const clock = mock.clock(on, { now: NINE })
    const week = (percent: number, resets_at: string) => meter(30, { limits: [{ kind: 'session' }, { kind: 'weekly_all' }, { ...fable(percent), resets_at }] })
    await start($, on)
    seen.model.current = 'claude-fable-5-2'
    seen.server.current = week(99, '2026-10-08T12:00:00.000Z')
    await status($)
    await $.turn.complete(turn)
    await clock.advance(2_000)
    expect(seen.model.current).toBe('claude-opus-5-5')
    const r = String((await $.tool.call({ tool: 'mcp__ctm__limit_wakeup', limit: 'model', note: 'Go on with the refactoring.' } as never)).result)
    expect(r).toContain('wake-up armed for the 7-day Fable limit below 97%')
    expect(r).toContain('CTM switches you back to claude-fable-5-2 first')
    await $.turn.complete(turn) // the model ends its turn: no switch back while the wake-up waits
    await clock.advance(2_000)
    expect(seen.model.current).toBe('claude-opus-5-5')
    seen.server.current = week(0, '2026-10-15T12:00:00.000Z')
    await clock.advance(3 * 60 * 60_000) // past 12:00, its reset
    expect(seen.model.current).toBe('claude-fable-5-2')
    expect(seen.prompts).toHaveLength(2)
    expect(seen.prompts[1]).toMatch(/Limit wake-up: the 7-day Fable limit is below 97% again/)
    expect(seen.prompts[1]).toContain('CTM switched this session back from claude-opus-5-5 to claude-fable-5-2.')
    expect(seen.prompts[1]).toContain(
      'If work was done on claude-opus-5-5 since the automatic fallback at 09:00, check it briefly before you go on: the decisions and changes it marked with "[fallback: claude-opus-5-5]"',
    )
    expect(seen.prompts[1]).toContain('Go on with the refactoring.')
    expect(seen.prompts[1]).not.toContain('Model fallback: on')
  })

  test('carrying on with the fallback: back on the old model at a turn end once its limit has room, told in the next block', { options: { timeZone: 'UTC' } }, async ($, on) => {
    const seen = world(on)
    mock.store(on, { settings: { compactThreshold: 'off' } })
    const clock = mock.clock(on, { now: NINE })
    await start($, on)
    seen.model.current = 'claude-fable-5-2'
    seen.server.current = withFable(97)
    await status($)
    await $.turn.complete(turn)
    await clock.advance(2_000)
    expect(seen.model.current).toBe('claude-opus-5-5')
    seen.server.current = withFable(40) // e.g. after a switch to an account with room
    await clock.advance(4 * 60_000)
    await status($) // a fresh server reading
    await $.turn.complete(turn)
    await clock.advance(2_000)
    expect(seen.model.current).toBe('claude-fable-5-2')
    expect(seen.prompts).toHaveLength(1) // silently: no turn for it
    expect(await status($)).toContain(
      '[CTM] The 7-day Fable limit has room again (it is at 40%): CTM switched this session back from claude-opus-5-5 to claude-fable-5-2.',
    )
    expect(await status($)).not.toContain('has room again') // once
  })

  test('a switch by hand on the fallback ends it: CTM does not switch back on its own', { options: { timeZone: 'UTC' } }, async ($, on) => {
    const seen = world(on)
    mock.store(on, { settings: { compactThreshold: 'off' } })
    const clock = mock.clock(on, { now: NINE })
    await start($, on)
    seen.model.current = 'claude-fable-5-2'
    seen.server.current = withFable(99)
    await status($)
    await $.turn.complete(turn)
    await clock.advance(2_000)
    seen.model.current = 'claude-sonnet-5-5' // the person's own /model
    await $.turn.complete(turn)
    await clock.advance(2_000)
    expect(await status($)).not.toContain('Model fallback')
    seen.server.current = withFable(10)
    await clock.advance(4 * 60_000)
    await status($)
    await $.turn.complete(turn)
    await clock.advance(2_000)
    expect(seen.model.current).toBe('claude-sonnet-5-5')
  })

  test('a turn the API ended: a fresh reading first, then the fallback', { options: { timeZone: 'UTC' } }, async ($, on) => {
    const seen = world(on)
    mock.store(on, { settings: { compactThreshold: 'off' } })
    const clock = mock.clock(on, { now: NINE })
    await start($, on)
    seen.model.current = 'claude-fable-5-2'
    seen.server.current = withFable(90)
    expect(await status($)).not.toContain('⚑')
    seen.server.current = withFable(100) // ran out mid-turn
    await clock.advance(60_000)
    await $.turn.complete({ ...(turn as object), reason: 'error' } as never)
    await clock.advance(2_000)
    expect(seen.model.current).toBe('claude-opus-5-5')
    expect(seen.prompts[0]).toContain('the 7-day Fable limit is at 100%')
    expect(seen.prompts[0]).toContain('Your last request did not go through: pick up where it stopped.')
  })

  test('fallbackModel: the settings show it, the model or /ctm fallback changes it', { options: { timeZone: 'UTC' } }, async ($, on) => {
    const seen = world(on)
    mock.store(on, { settings: { compactThreshold: 'off' } })
    mock.clock(on, { now: NINE })
    seen.model.current = 'claude-fable-5-2'
    seen.server.current = withFable(99)
    expect(String((await $.tool.call({ tool: 'mcp__ctm__settings' } as never)).result)).toContain('- fallbackModel: opus (default) – past that limit CTM switches')
    expect((await $.tool.call({ tool: 'mcp__ctm__settings', fallbackModel: 'two words' } as never)).deny).toMatch(/fallbackModel must be/)
    const r = String((await $.tool.call({ tool: 'mcp__ctm__settings', fallbackModel: 'sonnet' } as never)).result)
    expect(r).toContain('- fallbackModel: sonnet – past')
    expect(r).toContain('CTM switches this session to sonnet by itself')
    const off = (await $.command.run({ command: 'ctm', args: 'fallback off' } as never)) as { text?: string }
    expect(String(off.text)).toContain('- fallbackModel: off')
    expect(String(off.text)).toContain('carry on with another model')
  })

  test('from 97% of the model\'s own limit the block asks with no threshold set; the settings name it', async ($, on) => {
    const seen = world(on)
    mock.store(on, { settings: { compactThreshold: 'off' } })
    mock.clock(on, { now: NINE })
    seen.model.current = 'claude-fable-5-2'
    seen.server.current = withFable(100)
    expect(await status($)).toMatch(/⚑ 7-day Fable limit at 100% ≥ the built-in safety threshold 97%/)
    const r = String((await $.tool.call({ tool: 'mcp__ctm__settings', modelPauseAt: 85 } as never)).result)
    expect(r).toContain('- modelPauseAt: 85%')
    expect(r).toMatch(/⚑ 7-day Fable limit at 100% ≥ your pause threshold 85%/)
  })

  test('limit_wakeup "model" waits for the limit of the model the session runs on', { options: { timeZone: 'UTC' } }, async ($, on) => {
    const seen = world(on)
    mock.store(on, { settings: { compactThreshold: 'off', intervalMinutes: 60, pauseAt: { model: 90 } } })
    const clock = mock.clock(on, { now: NINE })
    const week = (percent: number, resets_at: string) => meter(30, { limits: [{ kind: 'session' }, { kind: 'weekly_all' }, { ...fable(percent), resets_at }] })
    await start($, on)
    seen.server.current = week(95, '2026-10-08T12:00:00.000Z')
    const onOpus = await $.tool.call({ tool: 'mcp__ctm__limit_wakeup', limit: 'model' } as never)
    expect(onOpus.deny).toMatch(/no weekly limit of its own for the model you run on \(claude-opus-5-5\)/)
    seen.model.current = 'claude-fable-5-2'
    expect((await $.tool.call({ tool: 'mcp__ctm__limit_wakeup', limit: 'model', agentId: 'sub-1' } as never)).result).toMatch(/only the main agent/)
    const r = await $.tool.call({ tool: 'mcp__ctm__limit_wakeup', limit: 'model', note: 'Back on Fable.' } as never)
    expect(String(r.result)).toContain('wake-up armed')
    expect(await status($)).toMatch(/7-day Fable limit is past your pause threshold 90%; wake-up armed for below 90%/)
    await clock.advance(2 * 60 * 60_000) // 11:00
    expect(seen.prompts).toHaveLength(0)
    seen.server.current = week(0, '2026-10-15T12:00:00.000Z')
    await clock.advance(61 * 60_000) // past 12:00, its reset
    expect(seen.prompts).toHaveLength(1)
    expect(seen.prompts[0]).toMatch(/Limit wake-up: the 7-day Fable limit is below 90% again/)
    expect(seen.prompts[0]).toContain('Back on Fable.')
    expect(String((await $.tool.call({ tool: 'mcp__ctm__limit_wakeup', limit: 'model', cancel: true } as never)).result)).toContain('no wake-up was armed')
  })

  test('after /login to another account: fresh numbers for it, no deltas against the old one', async ($, on) => {
    const seen = world(on)
    const who = { current: 'acct-1' }
    on('env.get', (_$, e) => ({ value: (e as unknown as { name: string }).name === 'HOME' ? '/home/u' : undefined }) as never)
    on('fs.read', (_$, e) => {
      if ((e as unknown as { path: string }).path !== '/home/u/.claude.json') throw new Error('ENOENT')
      return { value: JSON.stringify({ oauthAccount: { accountUuid: who.current, emailAddress: 'x' } }) } as never
    })
    const clock = mock.clock(on, { now: NINE })
    await start($, on)
    seen.server.current = meter(20)
    const r0 = (await $.prompt.submit({ text: 'go on' } as never)).context?.join('\n') ?? ''
    expect(r0).toContain('5-hour limit: 20% used')
    expect(seen.usageFetches.length).toBe(1)

    who.current = 'acct-2'
    seen.server.current = meter(5)
    await clock.advance(60_000) // not due yet for the same account – but this is another one
    const r = (await $.prompt.submit({ text: 'go on' } as never)).context?.join('\n') ?? ''
    expect(seen.usageFetches.length).toBe(2)
    expect(r).toMatch(/5-hour limit: 5% used · resets/) // no Δ against acct-1

    who.current = 'acct-3'
    seen.server.current = undefined
    await clock.advance(60_000)
    const r2 = (await $.prompt.submit({ text: 'go on' } as never)).context?.join('\n') ?? ''
    expect(r2).toContain('Rate limits: account switched – no reading for the new account yet')
    expect(r2).not.toContain('5-hour limit')
  })

  test('an older install keeps the account in ~/.claude/.config.json, which the engine goes by', async ($, on) => {
    const seen = world(on)
    const files: Record<string, string> = {
      '/home/u/.claude/.config.json': JSON.stringify({ oauthAccount: { accountUuid: 'acct-1' } }),
      '/home/u/.claude.json': JSON.stringify({ oauthAccount: { accountUuid: 'acct-9' } }), // not the engine's here
    }
    on('env.get', (_$, e) => ({ value: (e as unknown as { name: string }).name === 'HOME' ? '/home/u' : undefined }) as never)
    on('fs.stat', (_$, e) => {
      const text = files[(e as unknown as { path: string }).path]
      if (text === undefined) throw new Error('ENOENT')
      return { value: { kind: 'file', size: text.length, mtimeMs: 0, isLink: false } } as never
    })
    on('fs.read', (_$, e) => {
      const text = files[(e as unknown as { path: string }).path]
      if (text === undefined) throw new Error('ENOENT')
      return { value: text } as never
    })
    const clock = mock.clock(on, { now: NINE })
    await start($, on)
    seen.server.current = meter(20)
    const prompt = async () => (await $.prompt.submit({ text: 'go on' } as never)).context?.join('\n') ?? ''
    expect(await prompt()).toContain('5-hour limit: 20% used')
    expect(seen.usageFetches.length).toBe(1)
    files['/home/u/.claude.json'] = JSON.stringify({ oauthAccount: { accountUuid: 'acct-8' } })
    await clock.advance(60_000)
    await prompt()
    expect(seen.usageFetches.length).toBe(1) // no switch: that file is not the engine's
    files['/home/u/.claude/.config.json'] = JSON.stringify({ oauthAccount: { accountUuid: 'acct-2' } })
    seen.server.current = meter(5)
    await clock.advance(60_000)
    expect(await prompt()).toMatch(/5-hour limit: 5% used · resets/)
    expect(seen.usageFetches.length).toBe(2)
  })

  test('the response to a request sent before an account switch is still the old account\'s', async ($, on) => {
    const seen = world(on) // the session's own reading: 23.5%
    const who = { current: 'acct-1' }
    on('env.get', (_$, e) => ({ value: (e as unknown as { name: string }).name === 'HOME' ? '/home/u' : undefined }) as never)
    on('fs.read', () => ({ value: JSON.stringify({ oauthAccount: { accountUuid: who.current } }) }) as never)
    const held = { release: () => {} }
    on('turn.step', async function* (_$, e) {
      await new Promise<void>(r => (held.release = r))
      return { turnId: e.turnId, index: e.index, answer: 'ok', toolUses: [], stopReason: 'end_turn', usage: null } as never
    })
    const clock = mock.clock(on, { now: NINE })
    await start($, on)
    const prompt = async () => (await $.prompt.submit({ text: 'go on' } as never)).context?.join('\n') ?? ''
    let step = 0
    const respond = async () => {
      for await (const _ of $.turn.step({ turnId: 't1', index: step++, model: 'claude-opus-5-5', messageCount: 1 } as never)) void _
    }
    expect(await prompt()).toContain('5-hour limit: 23.5% used') // the server cannot be read: the session's own

    const inFlight = respond() // goes out under acct-1
    await clock.advance(1_000)
    who.current = 'acct-2'
    expect(await prompt()).toContain('Rate limits: account switched – no reading for the new account yet')
    held.release()
    await inFlight
    await clock.advance(1_000)
    expect(await prompt()).toContain('Rate limits: account switched – no reading for the new account yet')

    const next = respond() // goes out under acct-2
    await clock.advance(1_000)
    held.release()
    await next
    expect(await prompt()).toContain('5-hour limit: 23.5% used')
  })

  test('while a request from before the switch is out, no response counts for the new account', async ($, on) => {
    world(on) // the session's own reading: 23.5%
    const who = { current: 'acct-1' }
    on('env.get', (_$, e) => ({ value: (e as unknown as { name: string }).name === 'HOME' ? '/home/u' : undefined }) as never)
    on('fs.read', () => ({ value: JSON.stringify({ oauthAccount: { accountUuid: who.current } }) }) as never)
    const holds = new Map<number, () => void>()
    on('turn.step', async function* (_$, e) {
      await new Promise<void>(r => holds.set(e.index, r))
      return { turnId: e.turnId, index: e.index, answer: 'ok', toolUses: [], stopReason: 'end_turn', usage: null } as never
    })
    const clock = mock.clock(on, { now: NINE })
    await start($, on)
    const prompt = async () => (await $.prompt.submit({ text: 'go on' } as never)).context?.join('\n') ?? ''
    const send = (index: number, agentId?: string) =>
      (async () => {
        for await (const _ of $.turn.step({ turnId: 't1', index, agentId, model: 'claude-opus-5-5', messageCount: 1 } as never)) void _
      })()
    const land = async (index: number, sent: Promise<void>) => {
      holds.get(index)!()
      await sent
      await clock.advance(1_000)
    }
    const SWITCHED = 'Rate limits: account switched – no reading for the new account yet'

    const a = send(0, 'sub-1') // a subagent's request under acct-1
    await clock.advance(1_000)
    who.current = 'acct-2'
    expect(await prompt()).toContain(SWITCHED)
    await clock.advance(1_000)
    const b = send(1) // under acct-2 – while sub-1's is still out
    await clock.advance(1_000)
    await land(1, b)
    expect(await prompt()).toContain(SWITCHED) // sub-1's headers may still come and overwrite these
    await land(0, a)
    expect(await prompt()).toContain(SWITCHED)

    // The old one comes back while the new one is out.
    const c = send(2, 'sub-2')
    await clock.advance(1_000)
    who.current = 'acct-3'
    expect(await prompt()).toContain(SWITCHED)
    const d = send(3)
    await clock.advance(1_000)
    await land(2, c)
    await land(3, d)
    expect(await prompt()).toContain(SWITCHED)

    const f = send(4) // nothing from before the switch is out any more
    await clock.advance(1_000)
    await land(4, f)
    expect(await prompt()).toContain('5-hour limit: 23.5% used')
  })

  test('with nonessential traffic turned off the server is not asked', async ($, on) => {
    const seen = world(on)
    on('env.get', (_$, e) => ({ value: (e as unknown as { name: string }).name === 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC' ? '1' : undefined }) as never)
    const clock = mock.clock(on, { now: NINE })
    seen.server.current = meter(20)
    const r = await refresh($)
    expect(r).toContain('No reading from the server in this session: CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC is set, and the usage meter is nonessential traffic.')
    expect(r).toContain('5-hour limit: 23.5% used') // the session's own
    await clock.advance(60_000)
    expect(await refresh($)).not.toContain('next try') // it does not change while the process runs
    expect(seen.usageFetches).toHaveLength(0)
  })

  test('a session on an apiKeyHelper reads no limits from the server', async ($, on) => {
    const seen = world(on)
    on('settings.read', () => ({ value: { apiKeyHelper: '~/bin/anthropic-key.sh' } }) as never)
    mock.clock(on, { now: NINE })
    seen.server.current = meter(20) // the claude.ai login's, which the session does not run on
    const r = await refresh($)
    expect(r).toContain('No reading from the server in this session: the session runs on an apiKeyHelper, which has no rate limits to read.')
    expect(r).not.toContain('20% used')
    expect(seen.usageFetches).toHaveLength(0)
  })

  test('in the desktop app the host\'s login wins over an apiKeyHelper, so the server is read', async ($, on) => {
    const seen = world(on)
    on('settings.read', () => ({ value: { apiKeyHelper: '~/bin/anthropic-key.sh' } }) as never)
    on('env.get', (_$, e) => ({ value: (e as unknown as { name: string }).name === 'CLAUDE_CODE_ENTRYPOINT' ? 'claude-desktop' : undefined }) as never)
    mock.clock(on, { now: NINE })
    seen.server.current = meter(20)
    expect(await refresh($)).toContain('5-hour limit: 20% used')
    expect(seen.usageFetches).toHaveLength(1)
  })

  test('the second claude leaves out an API key the session does not run on', async ($, on) => {
    const seen = world(on)
    const KEY = 'sk-ant-api03-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbbbbbb'
    const env: Record<string, string | undefined> = { HOME: '/home/u', ANTHROPIC_API_KEY: KEY }
    on('env.get', (_$, e) => ({ value: env[(e as unknown as { name: string }).name] }) as never)
    const responses = { current: { approved: [] as string[], rejected: [KEY.slice(-20)] } }
    const unreadable = { current: false }
    on('fs.read', () => {
      if (unreadable.current) throw new Error('EBUSY')
      return { value: JSON.stringify({ oauthAccount: { accountUuid: 'acct-1' }, customApiKeyResponses: responses.current }) } as never
    })
    const clock = mock.clock(on, { now: NINE })
    on('session.start', () => ({ cwd: '/' }) as never)
    seen.server.current = meter(20)
    const fetchEnv = async (isInteractive: boolean) => {
      await $.session.start({ cwd: '/', surface: isInteractive ? 'terminal' : null, isInteractive } as never)
      await clock.advance(31_000)
      await refresh($)
      return seen.usageFetches.at(-1)!.init.env
    }
    const kept = {}
    const dropped = { ANTHROPIC_API_KEY: '' }

    expect(await fetchEnv(true)).toEqual(dropped) // declined at the prompt: the session runs on the claude.ai login
    responses.current = { approved: [KEY.slice(-20)], rejected: [] }
    expect(await fetchEnv(true)).toEqual(kept) // approved: the session runs on the key, and has no rate limits
    responses.current = { approved: [], rejected: [] }
    expect(await fetchEnv(false)).toEqual(kept) // -p and the SDK take the key as it is
    env.CLAUDE_CODE_ENTRYPOINT = 'claude-vscode'
    expect(await fetchEnv(false)).toEqual(dropped) // VS Code asks first, as the terminal does
    unreadable.current = true // what was approved cannot be read: nothing is guessed
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true } as never)
    await clock.advance(31_000)
    expect(await refresh($)).toContain(
      'No fresh reading from the server: the global config cannot be read, so it is not known whether the session runs on ANTHROPIC_API_KEY.',
    )
    expect(seen.usageFetches).toHaveLength(4)
    unreadable.current = false
    env.ANTHROPIC_API_KEY = undefined
    await clock.advance(5 * 60_000) // the usual back-off after a failed try
    expect(await fetchEnv(true)).toEqual(kept) // no key, nothing to leave out
    expect(seen.usageFetches).toHaveLength(5)
  })
})

describe('wake-ups that must not get lost', () => {
  const NINE = Date.parse('2026-10-08T09:00:00.000Z')
  const ELEVEN = Date.parse('2026-10-08T11:00:00.000Z')
  const HIGH: Usage = {
    context: { tokens: 84_000, window: 200_000, percent: 42 },
    rateLimits: [
      { kind: 'five_hour', percentUsed: 85, resetsAt: '2026-10-08T11:00:00.000Z' },
      { kind: 'seven_day', percentUsed: 41.2, resetsAt: '2026-10-12T09:00:00.000Z' },
    ],
  }
  const meter = (five: number) => ({
    five_hour: { utilization: five, resets_at: '2026-10-08T11:00:00.000Z' },
    seven_day: { utilization: 41.2, resets_at: '2026-10-12T09:00:00.000Z' },
    limits: [{ kind: 'five_hour' }, { kind: 'seven_day' }],
  })
  const start = async ($: Engine, on: On) => {
    on('session.start', () => ({ cwd: '/' }) as never)
    await $.session.start({ cwd: '/' } as never)
  }
  const refresh = async ($: Engine) => String((await $.tool.call({ tool: 'mcp__ctm__status', refresh: true } as never)).result)

  test('the checks start from any hook, session.start or not', async ($, on) => {
    const seen = world(on, HIGH)
    mock.store(on, { settings: { compactThreshold: 'off', pauseAt: { five_hour: 80 } } })
    const clock = mock.clock(on, { now: NINE })
    // No session.start: the timer is not running; arming the wake-up starts it.
    const r = await $.tool.call({ tool: 'mcp__ctm__limit_wakeup', limit: 'five_hour', note: 'Go on.' } as never)
    expect(String(r.result)).toContain('wake-up armed')
    await clock.advance(121 * 60_000) // past 11:00
    expect(seen.prompts).toHaveLength(1)
    expect(seen.prompts[0]).toMatch(/Limit wake-up: the 5-hour limit is below 80% again \(its window reset at 11:00\)/)
    expect(seen.prompts[0]).toContain('Go on.')
  })

  test('an armed wake-up is kept in $.state and comes back after a reload', async ($, on) => {
    const seen = world(on, HIGH)
    mock.store(on, { settings: { compactThreshold: 'off' } })
    const clock = mock.clock(on, { now: NINE })
    on('session.id', () => ({ value: 'sess-1' }) as never)
    const writes: unknown[] = []
    on('state.set', (_$, e, next) => {
      if ((e as unknown as { key: string }).key === 'wakeups') writes.push((e as unknown as { value: unknown }).value)
      return next(e)
    })
    await $.tool.call({ tool: 'mcp__ctm__limit_wakeup', limit: 'five_hour', belowPercent: 50, note: 'n' } as never)
    expect(writes.at(-1)).toEqual({ session: 'sess-1', watches: [{ kind: 'five_hour', below: 50, note: 'n', resetsAt: ELEVEN }] })
    await $.tool.call({ tool: 'mcp__ctm__limit_wakeup', limit: 'five_hour', cancel: true } as never)
    expect(writes.at(-1)).toEqual({ session: 'sess-1', watches: [] })
    expect(seen.prompts).toHaveLength(0)
    void clock
  })

  test('a fresh copy of the module takes the wake-ups the previous one kept', { options: { timeZone: 'UTC' } }, async ($, on) => {
    const seen = world(on, HIGH)
    mock.store(on, { settings: { compactThreshold: 'off' } })
    const clock = mock.clock(on, { now: NINE })
    on('session.id', () => ({ value: 'sess-1' }) as never)
    // What the module's previous copy kept for this session before the hooks worker was replaced.
    on('state.get', (_$, e, next) => {
      if ((e as unknown as { key: string }).key !== 'wakeups') return next(e)
      const watches = [{ kind: 'five_hour', below: 80, note: 'Go on with step 4.', resetsAt: ELEVEN }]
      return { value: { value: { session: 'sess-1', watches }, version: 1 } } as never
    })
    await start($, on) // the engine raises session.start again in the fresh copy
    expect(await status($)).toContain('Wake-up armed: 5-hour limit below 80%')
    await clock.advance(121 * 60_000)
    expect(seen.prompts).toHaveLength(1)
    expect(seen.prompts[0]).toMatch(/the 5-hour limit is below 80% again \(its window reset at 11:00\)/)
    expect(seen.prompts[0]).toContain('Go on with step 4.')
  })

  test("a subagent's turn holds no wake-up back, a background one after the main turn included", async ($, on) => {
    const seen = world(on, HIGH)
    mock.store(on, { settings: { compactThreshold: 'off', pauseAt: { five_hour: 80 } } })
    const clock = mock.clock(on, { now: NINE })
    on('turn.start', (_$, e) => ({ turnId: e.turnId }) as never)
    on('turn.complete', () => ({ text: '' }) as never)
    await start($, on)
    await $.turn.start({ text: 'go on', turnId: 't1' } as never)
    await $.tool.call({ tool: 'mcp__ctm__limit_wakeup', limit: 'five_hour' } as never)
    await $.turn.complete(turn)
    await $.turn.start({ text: '', turnId: 't2', agentId: 'bg-1' } as never) // a background subagent goes on
    await clock.advance(121 * 60_000)
    expect(seen.prompts).toHaveLength(1)
    expect(seen.prompts[0]).toMatch(/its window reset at 11:00/)
  })

  test('a wake-up the engine does not take is kept and sent again', { options: { timeZone: 'UTC' } }, async ($, on) => {
    const seen = world(on, HIGH)
    mock.store(on, { settings: { compactThreshold: 'off', pauseAt: { five_hour: 80 } } })
    const clock = mock.clock(on, { now: NINE })
    await start($, on)
    await $.tool.call({ tool: 'mcp__ctm__limit_wakeup', limit: 'five_hour' } as never)
    seen.refusePrompts.on = true
    await clock.advance(121 * 60_000) // 11:01: the wake-up is due, the prompt refused
    expect(seen.prompts).toHaveLength(0)
    seen.refusePrompts.on = false
    await clock.advance(3 * 60_000) // the next check sends it
    expect(seen.prompts).toHaveLength(1)
    expect(seen.prompts[0]).toMatch(/its window reset at 11:00/)
  })

  test('a fetch that failed with nothing cached is tried again after the usual back-off, not after an hour', async ($, on) => {
    const seen = world(on, HIGH)
    const clock = mock.clock(on, { now: NINE })
    seen.server.current = 'unreached'
    expect(await refresh($)).toContain(
      'No fresh reading from the server: the server was not reached (or answered 429), and nothing was cached.',
    )
    await clock.advance(5 * 60_000 + 1_000)
    seen.server.current = meter(40)
    expect(await refresh($)).toContain('5-hour limit: 40% used')
  })

  test('a subagent waiting inside limit_wakeup goes by the server readings the ticker takes', async ($, on) => {
    const seen = world(on, HIGH)
    mock.store(on, { settings: { compactThreshold: 'off', pauseAt: { five_hour: 80 } } })
    const clock = mock.clock(on, { now: NINE })
    seen.server.current = meter(85)
    let done = false
    const call = $.tool.call({ tool: 'mcp__ctm__limit_wakeup', limit: 'five_hour', agentId: 'sub-1' } as never).then(
      r => ((done = true), r),
    )
    await clock.advance(2 * 60_000)
    expect(done).toBe(false)
    seen.server.current = meter(40) // other work on the account is done: the server counts less now
    await clock.advance(4 * 60_000)
    const r = await call
    expect(String(r.result)).toMatch(/the 5-hour limit is below 80% again \(it is at 40%\)\. Carry on/)
  })

  test('a newly passed pause mark comes with the next tool result, not only at the interval', async ($, on) => {
    const seen = world(on, { ...HIGH, rateLimits: [{ ...HIGH.rateLimits[0]!, percentUsed: 70 }, HIGH.rateLimits[1]!] })
    mock.store(on, { settings: { compactThreshold: 'off', pauseAt: { five_hour: 80 } } })
    const clock = mock.clock(on, { now: NINE })
    on('tool.call', { tool: 'Read' }, () => ({ result: 'content' }) as never)
    const read = async () => (await $.tool.call({ tool: 'Read', file_path: '/a' } as never)).context?.join('\n')
    expect(await read()).toContain('5-hour limit: 70% used')
    await clock.advance(60_000)
    expect(await read()).toBeUndefined() // within the interval and nothing new
    seen.usage.current = HIGH // 85%: past the mark
    expect(await read()).toMatch(/limit update[\s\S]*5-hour limit at 85% ≥ your pause threshold 80%: please pause/)
    expect(await read()).toBeUndefined() // told once; the interval goes on as before
  })

  test('an unreadable ~/.claude.json is no account switch', async ($, on) => {
    const seen = world(on)
    const unreadable = { current: false }
    on('env.get', (_$, e) => ({ value: (e as unknown as { name: string }).name === 'HOME' ? '/home/u' : undefined }) as never)
    on('fs.read', (_$, e) => {
      if (unreadable.current || (e as unknown as { path: string }).path !== '/home/u/.claude.json') throw new Error('EBUSY')
      return { value: JSON.stringify({ oauthAccount: { accountUuid: 'acct-1' } }) } as never
    })
    const clock = mock.clock(on, { now: NINE })
    await start($, on)
    seen.server.current = meter(20)
    const prompt = async () => (await $.prompt.submit({ text: 'go on' } as never)).context?.join('\n') ?? ''
    expect(await prompt()).toContain('5-hour limit: 20% used')
    unreadable.current = true
    await clock.advance(60_000)
    const r = await prompt()
    expect(r).not.toContain('account switched')
    expect(r).toContain('5-hour limit: 20% used, Δ ±0')
    unreadable.current = false
    await clock.advance(60_000)
    expect(await prompt()).toContain('5-hour limit: 20% used, Δ ±0')
  })

  test("another session's kept wake-ups are not taken", async ($, on) => {
    const seen = world(on, HIGH)
    mock.store(on, { settings: { compactThreshold: 'off' } })
    const clock = mock.clock(on, { now: NINE })
    on('session.id', () => ({ value: 'sess-2' }) as never)
    on('state.get', (_$, e, next) => {
      if ((e as unknown as { key: string }).key !== 'wakeups') return next(e)
      const watches = [{ kind: 'five_hour', below: 80, note: 'from sess-1', resetsAt: ELEVEN }]
      return { value: { value: { session: 'sess-1', watches }, version: 1 } } as never
    })
    await start($, on)
    expect(await status($)).not.toContain('Wake-up armed')
    await clock.advance(121 * 60_000)
    expect(seen.prompts).toHaveLength(0)
  })

  test("after /resume into another session, the ended one's wake-ups do not fire there", async ($, on) => {
    const seen = world(on, HIGH)
    mock.store(on, { settings: { compactThreshold: 'off', pauseAt: { five_hour: 80 } } })
    const clock = mock.clock(on, { now: NINE })
    const sid = { current: 'sess-a' }
    on('session.id', () => ({ value: sid.current }) as never)
    await start($, on)
    await $.tool.call({ tool: 'mcp__ctm__limit_wakeup', limit: 'five_hour', note: 'Step 4 of conversation A.' } as never)
    await $.session.end({ reason: 'resume', sessionId: 'sess-a' } as never)
    sid.current = 'sess-b'
    const r = (await $.prompt.submit({ text: 'hello B' } as never)).context?.join('\n') ?? ''
    expect(r).not.toContain('wake-up armed')
    await clock.advance(121 * 60_000)
    expect(seen.prompts.some(p => p.includes('Step 4 of conversation A.'))).toBe(false)
  })

  test('a wake-up the engine drops (a stop holds back plugin prompts) is kept and sent once it takes them', async ($, on) => {
    const seen = world(on, HIGH)
    mock.store(on, { settings: { compactThreshold: 'off', pauseAt: { five_hour: 80 } } })
    const clock = mock.clock(on, { now: NINE })
    await start($, on)
    await $.tool.call({ tool: 'mcp__ctm__limit_wakeup', limit: 'five_hour', note: 'Go on.' } as never)
    seen.dropPrompts.reason = 'the session was stopped and nobody has sent input since'
    await clock.advance(121 * 60_000) // 11:01: due, dropped
    expect(seen.prompts).toHaveLength(0)
    expect(await status($)).toContain('Wake-up armed: 5-hour limit below 80%') // still armed, not lost
    seen.dropPrompts.reason = null
    await clock.advance(3 * 60_000)
    expect(seen.prompts).toHaveLength(1)
    expect(seen.prompts[0]).toContain('Go on.')
  })

  test('a model request that brought no response is no reading', async ($, on) => {
    const seen = world(on, { ...HIGH, rateLimits: [{ ...HIGH.rateLimits[0]!, percentUsed: 70 }, HIGH.rateLimits[1]!] })
    on('turn.step', async function* (_$, e) {
      return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: null, usage: null } as never
    })
    const clock = mock.clock(on, { now: NINE })
    seen.server.current = meter(92)
    expect(await status($)).toContain('5-hour limit: 92% used')
    await clock.advance(60_000)
    for await (const _ of $.turn.step({ turnId: 't1', index: 0, model: 'claude-opus-5-5', messageCount: 1 } as never)) void _
    await clock.advance(60_000)
    expect(await status($)).toContain('5-hour limit: 92% used') // not the 70% of an older response
  })

  test('on Windows a waiting subagent sleeps in ping, there being no sleep', async ($, on) => {
    const seen = world(on, HIGH)
    mock.store(on, { settings: { compactThreshold: 'off', pauseAt: { five_hour: 80 } } })
    on('env.get', (_$, e) => ({ value: (e as unknown as { name: string }).name === 'OS' ? 'Windows_NT' : undefined }) as never)
    const clock = mock.clock(on, { now: Date.parse('2026-10-08T10:58:00.000Z') })
    const call = $.tool.call({ tool: 'mcp__ctm__limit_wakeup', limit: 'five_hour', agentId: 'sub-1' } as never)
    await clock.advance(3 * 60_000) // past 11:00
    expect(String((await call).result)).toMatch(/below 80% again \(its window reset at 11:00\)/)
    expect(seen.spawns).toContainEqual(['ping', '-n', '4', '127.0.0.1'])
  })
})

describe('the pane', () => {
  const PANE = {
    plugin: 'ctm',
    component: 'Pane',
    requestId: 'ctm',
    surface: 'terminal',
    props: { title: 'CTM', isFocused: true, bodyColumns: 80, placement: 'dock', scroll: { offset: 0, bodyRows: 34 }, view: {} },
  } as const
  type Found = { text?: string } | undefined
  type Mounted = Awaited<ReturnType<Engine['ui']['mount']>>
  const NOW = Date.parse('2026-10-08T14:00:00.000Z')
  const SCOPED_USAGE: Usage = {
    ...USAGE,
    rateLimits: [...USAGE.rateLimits, { kind: 'seven_day_scoped:Opus', percentUsed: 100, resetsAt: '2026-10-12T09:00:00.000Z' }],
  }

  // A surface that draws the pane, and what the model was told from it.
  function paneWorld(on: On, opts: { lang?: string; usage?: Usage } = {}) {
    const seen = world(on, opts.usage)
    const told: string[] = []
    on('ui.open', () => ({ value: { isPlaced: true } }) as never)
    on('session.append', (_$, e, next) => {
      told.push(JSON.stringify(e))
      return next(e)
    })
    if (opts.lang) on('env.get', (_$, e) => ({ value: (e as unknown as { name: string }).name === 'LANG' ? opts.lang : undefined }) as never)
    return { seen, told }
  }
  const text = async (ui: Mounted, re: RegExp) => ((await ui.find({ type: 'Text', text: re } as never)) as Found)?.text
  // A field is drawn anew after each save (set:compact, set:compact:1, …): typed into as drawn now.
  const type = async (ui: Mounted, key: string, value: string) => {
    const fields = (await ui.findAll({ type: 'Input' } as never)) as { key?: string }[]
    const drawn = fields.find(f => f.key === key || f.key?.startsWith(`${key}:`))?.key ?? key
    return (ui as unknown as { input: (a: unknown) => Promise<unknown> }).input({ key: drawn, text: value })
  }

  test('/ctm opens it: the context and each limit as a bar with its mark, then the settings', async ($, on) => {
    paneWorld(on, { usage: SCOPED_USAGE })
    mock.store(on, { settings: { pauseAt: { five_hour: 80 } } })
    mock.clock(on, { now: NOW })
    const r = await $.command.run({ command: 'ctm', args: '' } as never)
    expect(r.text).toContain('CTM pane opened')
    const ui = await $.ui.mount(PANE as never)
    expect(await text(ui, /^Context .*█.*░.*┃ +42%$/)).toBeTruthy()
    expect(await text(ui, /84k of 200k tokens · compact reminder from 350k/)).toBeTruthy()
    expect(await text(ui, /^5-hour .*┃.* 23\.5%$/)).toBeTruthy()
    expect(await text(ui, /resets .*\(in 3 h 0 min\) · pause from 80%/)).toBeTruthy()
    expect(await text(ui, /^7-day .* 41\.2%$/)).toBeTruthy()
    expect(await text(ui, /safety net 97%/)).toBeTruthy()
    // Another model's own limit is shown, but holds this session (on Opus) back only as its own.
    expect(await text(ui, /^Opus \(7-day\) .* 100%$/)).toBeTruthy()
    // The settings: a field each, − and + beside it.
    expect(await ui.find({ type: 'Input', key: 'set:pause5h' } as never)).toBeTruthy()
    expect(await ui.find({ type: 'Button', key: 'up:compact' } as never)).toBeTruthy()
    expect(await text(ui, /^safety net 95%|^ safety net 97%/)).toBeTruthy()
    await ui.unmount()
  })

  test('− and + and the fields change the settings; the pane says how it went, the model is told', async ($, on) => {
    const { told } = paneWorld(on)
    mock.store(on)
    mock.clock(on, { now: NOW })
    await $.command.run({ command: 'ctm', args: '' } as never)
    const ui = await $.ui.mount(PANE as never)
    await ui.press({ key: 'up:pause5h' } as never) // off → 90
    expect(await text(ui, /^✓ Saved: Pause at 5-hour 90%\.$/)).toBeTruthy()
    expect(told.join('\n')).toContain('[The user changed the CTM settings in the /ctm pane.]')
    expect(told.join('\n')).toContain('fiveHourPauseAt: 90%')
    await ui.press({ key: 'up:pause5h' } as never)
    await ui.press({ key: 'down:interval' } as never)
    expect(await text(ui, /^✓ Saved: Update interval 2 min\.$/)).toBeTruthy()
    await ui.press({ key: 'down:compact' } as never)
    expect(await text(ui, /^✓ Saved: Compact threshold 300k\.$/)).toBeTruthy()
    await type(ui, 'set:compact', '30 %')
    expect(await text(ui, /^✓ Saved: Compact threshold 30%\.$/)).toBeTruthy()
    expect(await text(ui, /compact reminder from 30%/)).toBeTruthy()
    await type(ui, 'set:pause7d', 'lots')
    expect(await text(ui, /^✗ Not saved: sevenDayPauseAt must be/)).toBeTruthy()
    await type(ui, 'set:compact', 'default')
    expect(await text(ui, /^✓ Saved: Compact threshold 350k \(default\)\.$/)).toBeTruthy()
    // Kept as /ctm keeps them.
    const shown = String((await $.command.run({ command: 'ctm', args: 'show' } as never)).text)
    expect(shown).toContain('fiveHourPauseAt: 91%')
    expect(shown).toContain('intervalMinutes: 2')
    expect(shown).toContain('compactThreshold: 350k (default)')
    await ui.unmount()
  })

  test('a threshold set below the current figure shows at once, for the model too', async ($, on) => {
    const { told } = paneWorld(on)
    mock.store(on)
    mock.clock(on, { now: NOW })
    await $.command.run({ command: 'ctm', args: '' } as never)
    const ui = await $.ui.mount(PANE as never)
    await type(ui, 'set:pause5h', '20')
    expect(await text(ui, /^5-hour .* 23\.5%$/)).toBeTruthy()
    expect(await text(ui, /pause from 20%/)).toBeTruthy()
    expect(told.join('\n')).toContain('a threshold you just set is already passed')
    await ui.unmount()
  })

  test('on mobile, no fields: − and + and a hint on /ctm', async ($, on) => {
    paneWorld(on)
    mock.store(on)
    mock.clock(on, { now: NOW })
    await $.command.run({ command: 'ctm', args: '' } as never)
    const ui = await $.ui.mount({ ...PANE, surface: 'mobile' } as never)
    expect(await ui.find({ type: 'Input' } as never)).toBeUndefined()
    expect(await text(ui, /\/ctm pause5h 90/)).toBeTruthy()
    expect(await text(ui, /^Pause at 7-day +off \(safety net 97%\)$/)).toBeTruthy()
    await ui.press({ key: 'up:pause7d' } as never)
    expect(await text(ui, /^Pause at 7-day +90%$/)).toBeTruthy()
    await ui.unmount()
  })

  test('German, where the locale is', async ($, on) => {
    paneWorld(on, { lang: 'de_DE.UTF-8' })
    mock.store(on)
    mock.clock(on, { now: NOW })
    expect((await $.command.run({ command: 'ctm', args: '' } as never)).text).toContain('CTM-Pane geöffnet')
    const ui = await $.ui.mount(PANE as never)
    expect(await text(ui, /^Kontext /)).toBeTruthy()
    expect(await text(ui, /84k von 200k Tokens · Compact-Erinnerung ab 350k/)).toBeTruthy()
    expect(await text(ui, /Reset .*\(in 3 h 0 min\) · Notbremse 95%/)).toBeTruthy()
    await ui.press({ key: 'up:pausemodel' } as never)
    expect(await text(ui, /^✓ Gespeichert: Pause bei Modell-Limit 90%\.$/)).toBeTruthy()
    await ui.unmount()
  })

  test('/ctm show and a surface that draws no pane give the settings as text', async ($, on) => {
    world(on)
    mock.store(on)
    mock.clock(on, { now: NOW })
    expect((await $.command.run({ command: 'ctm', args: 'show' } as never)).text).toContain('CTM settings:')
    expect((await $.command.run({ command: 'ctm', args: '' } as never)).text).toContain('CTM settings:')
  })
})
