import { describe, expect, test } from 'claude-code/testing'

import { FAILURE_MEMORY_MS, MAX_CLAUDE_QUESTS, apply } from '../hooks/engine'
import { COMMIT, PASSIVE, QUEST_XP, TESTS, commandWords, freshSave, levelOf, loadSave, xpForLevel } from '../hooks/rules'

const NOW = Date.UTC(2026, 9, 13, 12)
const start = () => freshSave('2026-10-13')

describe('passive XP', () => {
  test('a commit pays and ticks the first quest', async () => {
    const out = apply(start(), { kind: 'commit' }, NOW)
    // 20 for the commit, then 25 for the First Mark deed.
    expect(out.save.counters.commits).toBe(1)
    expect(out.save.xp).toBe(PASSIVE.commit + 25)
    expect(out.save.achievements['first-mark']).toBeDefined()
    expect(out.save.quests[0]?.tasks[0]?.done).toBe(true)
  })

  test('passive XP stops at the daily cap', async () => {
    let save = start()
    for (let i = 0; i < 20; i += 1) save = apply(save, { kind: 'commit' }, NOW).save
    const day = Object.keys(save.passiveDayXp)[0]!
    expect(save.passiveDayXp[day]).toBe(PASSIVE.dailyCap)
  })

  test('a failing run fixed to passing slays a bug', async () => {
    let save = apply(start(), { kind: 'tests', passed: false }, NOW).save
    expect(save.lastTestFailed).toBe(true)
    const out = apply(save, { kind: 'tests', passed: true }, NOW + 1000)
    expect(out.save.counters.bugsSlain).toBe(1)
    expect(out.notes.some(n => n.includes('bug slain'))).toBe(true)
    expect(out.save.achievements['bug-slayer']).toBeDefined()
    expect(out.save.titles).toContain('Bug Slayer')
  })

  test('repeat green runs inside the cooldown pay nothing more', async () => {
    const once = apply(start(), { kind: 'tests', passed: true }, NOW).save
    const twice = apply(once, { kind: 'tests', passed: true }, NOW + 60_000).save
    expect(twice.xp).toBe(once.xp)
    expect(twice.counters.testPasses).toBe(2)
  })

  test('a pass after this session failed slays the bug even when the save lost the failure', async () => {
    const out = apply(start(), { kind: 'tests', passed: true, afterFailure: { id: 'a1', at: NOW - 1000 } }, NOW)
    expect(out.save.counters.bugsSlain).toBe(1)
    expect(out.save.slainFailures).toEqual([{ id: 'a1', at: NOW }])
  })

  test('each failure is slain once, whichever session passes first', async () => {
    // Session A fails, session B passes and slays it, then A passes.
    const failed = apply(start(), { kind: 'tests', passed: false, runId: 'a1' }, NOW).save
    const bPassed = apply(failed, { kind: 'tests', passed: true, runId: 'b1' }, NOW + 1000).save
    expect(bPassed.counters.bugsSlain).toBe(1)
    const own = { id: 'a1', at: NOW }
    const aPassed = apply(bPassed, { kind: 'tests', passed: true, runId: 'a2', afterFailure: own }, NOW + 2000).save
    expect(aPassed.counters.bugsSlain).toBe(1)
    expect(aPassed.counters.testPasses).toBe(2)
  })

  test('a slain failure is remembered for as long as a session can still pass after it', async () => {
    // A fails and stays open; B slays it; other sessions then slay 150 more over three days.
    let save = apply(start(), { kind: 'tests', passed: false, runId: 'a1' }, NOW).save
    save = apply(save, { kind: 'tests', passed: true, runId: 'b1' }, NOW + 1000).save
    for (let i = 0; i < 150; i += 1) {
      const at = NOW + 2000 + i * 1000
      save = apply(save, { kind: 'tests', passed: false, runId: `o${i}` }, at).save
      save = apply(save, { kind: 'tests', passed: true, runId: `p${i}` }, at + 500).save
    }
    expect(save.counters.bugsSlain).toBe(151)
    const later = NOW + 3 * 86_400_000
    const aPassed = apply(save, { kind: 'tests', passed: true, afterFailure: { id: 'a1', at: NOW } }, later).save
    expect(aPassed.counters.bugsSlain).toBe(151)
  })

  test('past the failure memory, an old failure slays nothing and its record is let go', async () => {
    const slain = apply(start(), { kind: 'tests', passed: true, afterFailure: { id: 'a1', at: NOW } }, NOW).save
    const later = NOW + FAILURE_MEMORY_MS + 1
    const stale = apply(slain, { kind: 'tests', passed: true, afterFailure: { id: 'z1', at: NOW } }, later).save
    expect(stale.counters.bugsSlain).toBe(1)
    expect(stale.slainFailures).toEqual([])
  })

  test('a run older than the latest status, from any session, cannot reorder it', async () => {
    const failed = apply(start(), { kind: 'tests', passed: false, runId: 'b1' }, NOW + 1000).save
    const older = apply(failed, { kind: 'tests', passed: true, runId: 'a1' }, NOW).save
    expect(older.counters.testPasses).toBe(1)
    expect(older.counters.bugsSlain).toBe(0)
    expect(older.lastTestFailed).toBe(true)
    expect(older.lastTestAt).toBe(NOW + 1000)
  })

  test('a replayed run adds its pass but leaves the status and any bug to the newer run', async () => {
    const failing = apply(start(), { kind: 'tests', passed: false }, NOW + 2000).save
    const own = { id: 'a1', at: NOW - 1000 }
    const pass = apply(failing, { kind: 'tests', passed: true, afterFailure: own, replay: true }, NOW).save
    expect(pass.counters.testPasses).toBe(1)
    expect(pass.counters.bugsSlain).toBe(0)
    expect(pass.lastTestFailed).toBe(true)

    const passed = apply(start(), { kind: 'tests', passed: true }, NOW + 2000).save
    const fail = apply(passed, { kind: 'tests', passed: false, replay: true }, NOW).save
    expect(fail.lastTestFailed).toBe(false)
    expect(fail.lastTestRewardAt).toBe(NOW + 2000)
  })
})

describe('quests', () => {
  test('claiming First Light pays its tier and opens the next step', async () => {
    let save = apply(start(), { kind: 'commit' }, NOW).save
    save = apply(save, { kind: 'tests', passed: true }, NOW).save
    const before = save.xp
    const out = apply(save, { kind: 'claim', questId: 'awakening-1', roll: 0.99, pick: 0 }, NOW)
    expect(out.error).toBeUndefined()
    // Quest XP plus the Quest Taker deed.
    expect(out.save.xp).toBe(before + QUEST_XP.common + 25)
    expect(out.save.quests.map(q => q.id)).toContain('awakening-2')
  })

  test('an unfinished quest cannot be claimed', async () => {
    const out = apply(start(), { kind: 'claim', questId: 'awakening-1', roll: 0, pick: 0 }, NOW)
    expect(out.error).toBeDefined()
    expect(out.save.xp).toBe(0)
  })

  test('a lucky roll drops loot', async () => {
    let save = apply(start(), { kind: 'commit' }, NOW).save
    save = apply(save, { kind: 'tests', passed: true }, NOW).save
    const out = apply(save, { kind: 'claim', questId: 'awakening-1', roll: 0, pick: 0 }, NOW)
    expect(out.save.inventory).toHaveLength(1)
  })

  test('Claude proposes by tier, never legendary, and cannot tick auto tasks', async () => {
    const legendary = apply(start(), { kind: 'propose', quest: { name: 'Big', objective: 'x', category: 'build', tier: 'legendary', tasks: ['a'] } }, NOW)
    expect(legendary.error).toBeDefined()

    const out = apply(start(), { kind: 'propose', quest: { name: 'Ship the README', objective: 'Docs exist', category: 'build', tier: 'uncommon', tasks: ['Write it', 'Commit it'] } }, NOW)
    expect(out.questId).toBe('q-1')
    const auto = apply(out.save, { kind: 'task-done', questId: 'awakening-1', task: 1, evidence: 'did it' }, NOW)
    expect(auto.error).toBeDefined()
    const noEvidence = apply(out.save, { kind: 'task-done', questId: 'q-1', task: 1, evidence: ' ' }, NOW)
    expect(noEvidence.error).toBeDefined()
    const done = apply(out.save, { kind: 'task-done', questId: 'q-1', task: 1, evidence: 'README.md written' }, NOW)
    expect(done.save.quests.find(q => q.id === 'q-1')?.tasks[0]?.done).toBe(true)
  })

  test('the log holds 40 of Claude quests until one is finished or abandoned', async () => {
    const propose = (save: ReturnType<typeof start>, n: number) =>
      apply(save, { kind: 'propose', quest: { name: `Quest ${n}`, objective: 'x', category: 'build', tier: 'common', tasks: ['a'] } }, NOW)
    expect(MAX_CLAUDE_QUESTS).toBe(40)
    let save = start()
    for (let i = 1; i <= MAX_CLAUDE_QUESTS; i += 1) {
      const out = propose(save, i)
      expect(out.error).toBeUndefined()
      save = out.save
    }
    const full = propose(save, MAX_CLAUDE_QUESTS + 1)
    expect(full.error).toBeDefined()
    expect(full.save.quests).toHaveLength(save.quests.length)

    save = apply(save, { kind: 'abandon', questId: 'q-1' }, NOW).save
    expect(propose(save, MAX_CLAUDE_QUESTS + 1).error).toBeUndefined()
  })
})

test('the level curve', async () => {
  expect(levelOf(0)).toBe(1)
  expect(levelOf(99)).toBe(1)
  expect(levelOf(100)).toBe(2)
  expect(levelOf(xpForLevel(10))).toBe(10)
})
describe('what counts as a command', () => {
  const commits = (c: string) => COMMIT.test(commandWords(c))
  const tests = (c: string) => TESTS.test(commandWords(c))

  test('real commits and test runs count', async () => {
    expect(commits('git add -A && git commit -m "fix tests"')).toBe(true)
    expect(commits('git -C repo commit -q -F msg.txt')).toBe(true)
    expect(tests('npm test')).toBe(true)
    expect(tests('cd x && claude plugin test .')).toBe(true)
  })

  test('words inside quotes, heredocs and here-strings do not', async () => {
    expect(tests('git commit -m "run pytest before merging"')).toBe(false)
    expect(commits('echo "remember to git commit"')).toBe(false)
    expect(commits("cat > README.md <<'EOF'\nA commit lands (git commit succeeds)\nclaude plugin test .\nEOF")).toBe(false)
    expect(tests("cat > README.md <<'EOF'\nclaude plugin test .\nEOF")).toBe(false)
    expect(commits("$readme = @'\ngit commit\n'@\nSet-Content README.md $readme")).toBe(false)
  })

  test('a heredoc commit message still counts as the commit', async () => {
    expect(commits("git commit -q -F - <<'EOF'\nAdd the thing\n\nRan pytest first\nEOF")).toBe(true)
    expect(tests("git commit -q -F - <<'EOF'\nAdd the thing\n\nRan pytest first\nEOF")).toBe(false)
  })
})
describe('saves survive updates', () => {
  test('an older save keeps its progress and gains the new fields', async () => {
    const old = { version: 1, xp: 640, counters: { commits: 12 }, titles: ['Wanderer', 'Toolsmith'], equipped: 'Toolsmith', quests: [] }
    const save = loadSave(old, '2026-10-13')
    expect(save.xp).toBe(640)
    expect(save.counters.commits).toBe(12)
    expect(save.counters.bugsSlain).toBe(0)
    expect(save.equipped).toBe('Toolsmith')
    expect(save.titles).toContain('Vault Architect')
    expect(save.quests).toEqual([])
  })

  test('a save from a newer version is kept, not reset', async () => {
    const save = loadSave({ ...freshSave('2026-10-01'), version: 2, xp: 900 }, '2026-10-13')
    expect(save.xp).toBe(900)
    expect(save.startedOn).toBe('2026-10-01')
  })

  test('only nothing at all starts a fresh world', async () => {
    expect(loadSave(undefined, '2026-10-13').xp).toBe(0)
    expect(loadSave('junk', '2026-10-13').quests[0]?.id).toBe('awakening-1')
  })
})
