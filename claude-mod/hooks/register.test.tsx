import { expect, mock, test } from 'claude-code/testing'

import { countDue } from './register'

const CARD = 'cc31da19-4411-4da3-899e-e51d8169e971'
const json = (status: number, body: unknown) => ({ status, ok: status < 300, headers: {}, text: JSON.stringify(body) })
const BOARD = json(200, { statuses: [{ key: 'active', color: '#7bd88f' }, { key: 'blocked', color: '#e06c75' }] })
const fetched = (url: string, card: ReturnType<typeof json> | null, due = json(200, [])) =>
  url.includes('/api/due?') ? due : url.endsWith('/api/board') ? BOARD : card

for (
  const [id, port, response, shown] of [
    ['on a card', 8787, json(200, { id: CARD, title: 'Agent presence on todos' }), { type: 'Text', text: /Agent presence on todos/ }],
    ['no card', 8787, json(404, { error: 'not found' }), { type: 'Text', text: /no card/ }],
    ['offline: no port file', null, null, { type: 'Text', text: /offline/ }],
  ] as const
) {
  test(`band: ${id}`, async ($, on) => {
    mock.clock(on)
    mock.env(on, { HOME: '/home/me' })
    on('session.start', async (_$, e) => ({ cwd: e.cwd }))
    on('session.id', async () => ({ value: 'a-claude-session' }))
    on('session.cwd', async () => ({ value: '/repo' }))
    on('fs.read', async () => {
      if (port === null) throw new Error('ENOENT')
      return { value: JSON.stringify({ port }) }
    })
    on('http.fetch', async (_$, e) => ({ value: fetched(e.url, response) }))
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
    const ui = await $.ui.mount({ plugin: 'trame', surface: 'terminal', component: 'AbovePrompt', props: { hasSurvey: false, isWorking: false } as never })
    expect(await ui.find(shown)).toBeDefined()
    await ui.unmount()
  })
}

for (
  const [id, exits, opened, copied] of [
    ['xdg-open works', { 'xdg-open': 0 }, ['xdg-open'], []],
    ['macOS: falls back to open', { 'xdg-open': null, open: 0 }, ['xdg-open', 'open'], []],
    ['no opener: copies the link', { 'xdg-open': 1, open: null }, ['xdg-open', 'open'], ['url']],
  ] as const
) {
  test(`open: ${id}`, async ($, on) => {
    const ran: string[] = []
    const clip: string[] = []
    const url = `http://127.0.0.1:8787/?view=card&card=${CARD}`
    mock.clock(on)
    mock.env(on, { HOME: '/home/me' })
    on('session.start', async (_$, e) => ({ cwd: e.cwd }))
    on('session.id', async () => ({ value: 'a-claude-session' }))
    on('session.cwd', async () => ({ value: '/repo' }))
    on('fs.read', async () => ({ value: JSON.stringify({ port: 8787 }) }))
    on('http.fetch', async (_$, e) => ({ value: fetched(e.url, json(200, { id: CARD, title: 'x', status: 'active' })) }))
    on('process.run', async (_$, e) => {
      const cmd = e.argv[0] as keyof typeof exits
      ran.push(cmd)
      expect(e.argv[1]).toBe(url)
      const code = (exits as Record<string, number | null>)[cmd]
      if (code == null) throw new Error('ENOENT')
      return { value: { exitCode: code, stdout: '', stderr: '' } }
    })
    on('ui.copy', async (_$, e) => {
      clip.push(e.text === url ? 'url' : e.text)
      return { value: { isCopied: true } }
    })
    on('ui.toast', async () => ({ value: undefined }))
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
    const ui = await $.ui.mount({ plugin: 'trame', surface: 'terminal', component: 'AbovePrompt', props: { hasSurvey: false, isWorking: false } as never })
    await ui.press({ key: 'open' })
    expect([ran, clip]).toEqual([[...opened], [...copied]])
    await ui.unmount()
  })
}

const TODOS = [{ due: '2026-10-06' }, { due: '2026-10-11' }, { due: '2026-10-13' }, { due: '2026-12-01' }]
for (
  const [id, card, body, where] of [
    ["the card's project", json(200, { id: CARD, title: 'x', status: 'active' }), { project: { id: 'p', name: 'Acme' }, due: TODOS }, /2 due in Acme/],
    ["no card: the folder's project", json(404, {}), { project: { id: 'p', name: 'Acme' }, due: TODOS }, /2 due in Acme/],
    ['no project', json(404, {}), { project: null, due: TODOS }, /2 due in all projects/],
    ['an older app: every todo', json(404, {}), TODOS, /2 due in all projects/],
  ] as const
) {
  test(`band due todos: ${id}`, async ($, on) => {
    const asked: string[] = []
    mock.clock(on, { now: Date.parse('2026-10-09T10:00:00') })
    mock.env(on, { HOME: '/home/me' })
    on('session.start', async (_$, e) => ({ cwd: e.cwd }))
    on('session.id', async () => ({ value: 'a-claude-session' }))
    on('session.cwd', async () => ({ value: '/my repo' }))
    on('fs.read', async () => ({ value: JSON.stringify({ port: 8787 }) }))
    on('http.fetch', async (_$, e) => {
      if (e.url.includes('/api/due')) asked.push(e.url)
      return { value: fetched(e.url, card, json(200, body)) }
    })
    await $.session.start({ cwd: '/my repo', surface: 'terminal', isInteractive: true })
    const ui = await $.ui.mount({ plugin: 'trame', surface: 'terminal', component: 'AbovePrompt', props: { hasSurvey: false, isWorking: false } as never })
    expect(asked[0]).toBe('http://127.0.0.1:8787/api/due?session=a-claude-session&cwd=%2Fmy%20repo')
    expect(await ui.find({ type: 'Text', text: /1 late/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: where })).toBeDefined()
    await ui.unmount()
  })
}

for (
  const [id, status, color] of [
    ['board status color', 'blocked', '#e06c75'],
    ['unknown status: gray', 'gone', 'gray'],
  ] as const
) {
  test(`band dot: ${id}`, async ($, on) => {
    mock.clock(on)
    mock.env(on, { HOME: '/home/me' })
    on('session.start', async (_$, e) => ({ cwd: e.cwd }))
    on('session.id', async () => ({ value: 'a-claude-session' }))
    on('session.cwd', async () => ({ value: '/repo' }))
    on('fs.read', async () => ({ value: JSON.stringify({ port: 8787 }) }))
    on('http.fetch', async (_$, e) => ({ value: fetched(e.url, json(200, { id: CARD, title: 'x', status })) }))
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
    const ui = await $.ui.mount({ plugin: 'trame', surface: 'terminal', component: 'AbovePrompt', props: { hasSurvey: false, isWorking: false } as never })
    expect((await ui.find({ type: 'Text', text: /●/ }))?.props.color).toBe(color)
    await ui.unmount()
  })
}

test('countDue: late is before today, due is today up to a week out', () => {
  expect(countDue(['2026-10-08', '2026-10-09', '2026-10-16', '2026-10-17'], '2026-10-09')).toEqual({ late: 1, soon: 2 })
})

const DONE_OUT = `ok: session s1 tracked in Trame (done — repo — x) — http://127.0.0.1:8787/?view=card&card=${CARD}`
for (
  const [id, out, choice, commands] of [
    ['card done, Exit runs /exit', DONE_OUT, 'Exit', ['exit']],
    ['card done, Stay keeps the session', DONE_OUT, 'Stay', []],
    ['card paused, Exit runs /exit', DONE_OUT.replace('(done', '(paused'), 'Exit', ['exit']],
    ['card still active: no prompt', DONE_OUT.replace('(done', '(active'), 'Exit', []],
  ] as const
) {
  test(`exit prompt: ${id}`, async ($, on) => {
    const ran: string[] = []
    mock.env(on, { HOME: '/home/me' })
    on('fs.read', async () => {
      throw new Error('ENOENT') // app offline: refresh is a no-op
    })
    on('tool.call', { tool: 'Bash' }, () => ({ result: { stdout: out, stderr: '', interrupted: false }, text: out }))
    on('tool.call', { tool: 'AskUserQuestion' }, (_$, e) => ({
      result: { questions: e.questions, answers: { [e.questions[0]?.question ?? '']: choice } },
      text: choice,
    }))
    on('turn.complete', (_$, e) => ({ text: e.answer }))
    on('command.run', (_$, e) => {
      ran.push(e.command)
      return { text: '' }
    })
    await $.tool.call({ tool: 'Bash', command: 'tramecli track' })
    await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
    for (let i = 0; i < 200; i++) await Promise.resolve()
    expect(ran).toEqual([...commands])
  })
}
