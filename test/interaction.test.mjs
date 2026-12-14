import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Store } from '../src/store.mjs';
import { Engine } from '../src/engine.mjs';
import { digest } from '../src/observe.mjs';
import { captureScript } from '../src/capture.mjs';
import { runWindowScript } from '../src/windows.mjs';
import { screenDecision, isCompletion } from '../src/feedback.mjs';
import { compactContext } from '../src/policy.mjs';

const step = (kind = 'file_exists') => ({ goal: '完成当前目标', action: '按要求操作', expected: '目标达成', standard: '核对当前目标', check: { kind, target: kind === 'screen' ? 'godot' : 'exercise.txt' } });
const windows = [{ id: '101:11:1000', title: 'Godot - 工程甲', pid: 101, process: 'godot' }, { id: '202:22:2000', title: 'Godot - 工程乙', pid: 202, process: 'godot' }];
function setup(t, { listing = async () => windows, observer } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'teach-me-dear-interaction-'));
  const store = new Store(path.join(root, 'data'));
  const engine = new Engine(store, observer, listing);
  let state, serial = 0;
  const call = async (name, extra = {}) => {
    const result = await engine.call(name, { hostSession: 'codex:a', lessonId: state.lessonId, revision: state.revision, ...extra });
    state = result.state; return state;
  };
  const reply = async text => {
    store.recordUser('codex:a', `event-${++serial}`, text);
    if (state) state = (await engine.call('coach_status', { hostSession: 'codex:a' })).state;
  };
  t.after(() => {
    store.close();
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('teach-me-dear-interaction-'));
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, store, engine, call, reply, get state() { return state; },
    start: async (steps = [step()]) => {
      await reply('教我完成练习');
      state = (await engine.call('coach_start', { hostSession: 'codex:a', title: '互动练习', workspace: root, steps })).state;
      return state;
    } };
}
const fakeScreen = async (lesson, _directory, user) => {
  const s = lesson.steps[lesson.index];
  return { id: `${s.attempt}-${user.event}`, kind: 'screen', target: s.check.target, stepId: s.id, attempt: s.attempt,
    ok: true, passed: null, userEvent: user.event, windowId: lesson.screenBindings?.[s.check.target]?.id,
    criteriaHash: digest({ standard: s.standard, check: s.check }), detail: 'synthetic window evidence' };
};

test('inspection and an existing file cannot complete successive steps without new feedback', async t => {
  const f = setup(t); await f.start([step(), step()]);
  fs.writeFileSync(path.join(f.root, 'exercise.txt'), 'already exists');
  await assert.rejects(f.call('coach_observe'), /新操作反馈/);
  await f.call('coach_observe', { purpose: 'inspect' });
  assert.equal(f.state.current.inspection.passed, true);
  assert.equal(f.state.current.verification, null);
  await assert.rejects(f.call('coach_next'), /尚未通过/);
  await f.reply('可以');
  await assert.rejects(f.call('coach_observe'), /新操作反馈/);
  await f.reply('这一步做完了');
  await f.call('coach_observe'); await f.call('coach_next');
  await assert.rejects(f.call('coach_observe'), /新操作反馈/);
  await assert.rejects(f.call('coach_control', { action: 'skip', reason: 'AI想省事' }), /新操作反馈/);
  await f.reply('给我一点提示');
  await assert.rejects(f.call('coach_observe'), /新操作反馈/);
  await f.reply('改了一下但还没弄好');
  await assert.rejects(f.call('coach_control', { action: 'skip', reason: 'AI想省事' }), /用户明确/);
});

test('short screenshot confirmation needs a fresh answer to the exact selected window', async t => {
  const f = setup(t, { listing: async () => [windows[0]], observer: fakeScreen });
  await f.start([step('screen')]); await f.call('coach_windows');
  await f.reply('可以');
  await assert.rejects(f.call('coach_control', { action: 'allow_screen' }), /明确授权/);
  await f.call('coach_control', { action: 'request_screen' });
  await assert.rejects(f.call('coach_control', { action: 'allow_screen' }), /明确授权/);
  await f.reply('可以'); await f.call('coach_control', { action: 'allow_screen' });
  assert.equal(f.state.current.screenshotAllowed, true);
  await assert.rejects(f.call('coach_observe'), /新操作反馈/);
  await f.reply('别截图了');
  assert.equal(f.state.current.screenshotAllowed, false);
  await f.call('coach_control', { action: 'request_screen' });
  await f.reply('给我一个提示'); await f.reply('可以');
  await assert.rejects(f.call('coach_control', { action: 'allow_screen' }), /明确授权/);
});

test('ambiguous windows require user choice; consent preserves earlier exercise feedback', async t => {
  const f = setup(t, { observer: fakeScreen });
  await f.start([step('screen')]); await f.reply('我做好了');
  await f.call('coach_windows'); assert.equal(f.state.current.selectedWindow, null);
  await assert.rejects(f.call('coach_select_window', { windowId: windows[0].id }), /用户明确选择/);
  await f.reply('第二个，可以截吧');
  await assert.rejects(f.call('coach_select_window', { windowId: windows[0].id }), /用户明确选择/);
  await f.call('coach_select_window', { windowId: windows[1].id });
  await f.call('coach_control', { action: 'allow_screen' });
  assert.equal(f.state.current.selectedWindow.title, windows[1].title);
  assert.equal(f.state.current.feedbackRequired, false);
  await f.call('coach_observe');
  await f.call('coach_verify', { evidenceId: f.state.current.evidence.id, verdict: 'pass', reason: '匹配选定窗口' });
  await f.call('coach_next'); assert.equal(f.state.phase, 'complete');
});

test('a reopened window does not inherit the old window permission', async t => {
  let currentWindows = [windows[0]];
  const f = setup(t, { listing: async () => currentWindows });
  await f.start([step('screen')]); await f.call('coach_windows');
  await f.reply('可以，截吧'); await f.call('coach_control', { action: 'allow_screen' });
  currentWindows = [{ ...windows[0], id: '101:11:9999' }];
  await f.call('coach_windows');
  assert.equal(f.state.current.screenshotAllowed, false);
  await assert.rejects(f.call('coach_control', { action: 'allow_screen' }), /另一窗口/);
});

test('self reports accept natural Chinese but retain their classification and reject questions', async t => {
  const f = setup(t); await f.start([step('manual')]);
  await f.reply('我这步算完成了吗？'); await f.call('coach_observe');
  await assert.rejects(f.call('coach_verify', { evidenceId: f.state.current.evidence.id, verdict: 'pass', reason: '猜测' }), /直接说明/);
  await f.reply('这步我自己做完了'); await f.call('coach_observe');
  await f.call('coach_verify', { evidenceId: f.state.current.evidence.id, verdict: 'pass', reason: '用户确认完成' });
  await f.call('coach_next'); assert.equal(f.state.progress.selfReported, 1);
});

test('replanning preserves assistance and resets feedback; capture errors are not learner failures', async t => {
  const f = setup(t); await f.start([{ ...step(), check: { kind: 'file_contains', target: 'absent.txt', expected: 'hello' } }]);
  await f.call('coach_control', { action: 'hint', reason: '给出提示' });
  await f.reply('我已经做完了'); await f.call('coach_observe');
  assert.equal(f.state.current.failures, 0); assert.equal(f.state.current.checkErrors, 1);
  await f.call('coach_replan', { steps: [step()], reason: '拆小目标' });
  assert.equal(f.state.current.hints, 1); assert.equal(f.state.current.feedbackRequired, true);
});

test('review selects non-independent steps in order without inheriting results', async t => {
  const f = setup(t);
  const source = await f.start([step(), step(), step('manual'), step()].map((s, i) => ({ ...s, goal: '目标' + (i + 1) })));
  const review = (options = {}) => f.engine.call('coach_review', { hostSession: 'codex:a', lessonId: source.lessonId, ...options });
  await assert.rejects(review(), /已完成/);
  fs.writeFileSync(path.join(f.root, 'exercise.txt'), 'done');
  await f.reply('做完了'); await f.call('coach_observe'); await f.call('coach_next');
  await f.call('coach_control', { action: 'demonstrate' });
  await f.reply('又做了一次'); await f.call('coach_observe'); await f.call('coach_next');
  await f.reply('我做完了'); await f.call('coach_observe');
  await f.call('coach_verify', { evidenceId: f.state.current.evidence.id, verdict: 'pass', reason: '明确自评' });
  await f.call('coach_next');
  await f.reply('这步先跳过'); await f.call('coach_control', { action: 'skip', reason: '稍后再做' });
  await f.call('coach_next');
  const [listed] = f.store.list();
  assert.equal(listed.current, listed.total);
  assert.equal(listed.currentGoal, null);
  assert.equal(listed.reviewCount, 3);
  assert.match(compactContext(f.state, 'codex:a'), /可复练 3 步/);
  await assert.rejects(review({ outcomes: ['independent'] }), /参数错误/);
  const { state } = await review();
  assert.notEqual(state.lessonId, source.lessonId);
  assert.equal(state.sourceLessonId, source.lessonId);
  assert.deepEqual(state.roadmap.map(s => s.goal), ['目标2', '目标3', '目标4']);
  assert.ok(state.roadmap.every(s => s.outcome === null));
  assert.equal(state.current.hints, 0);
  assert.equal(state.current.demonstrated, false);
  assert.equal(state.current.evidence, null);
  await assert.rejects(f.engine.call('coach_observe', { hostSession: 'codex:a', lessonId: state.lessonId, revision: state.revision }), /新操作反馈/);
  assert.deepEqual(f.store.get(source.lessonId).steps.map(s => s.outcome), ['independent', 'assisted', 'self_reported', 'skipped']);
  const filtered = (await review({ outcomes: ['skipped'] })).state;
  assert.equal(filtered.progress.total, 1);
  assert.equal(filtered.current.goal, '目标4');
  assert.equal(f.store.get(state.lessonId).phase, 'paused');
});

test('resume keeps coaching history but ignores paused chat and previous evidence', async t => {
  const f = setup(t); await f.start();
  await f.call('coach_control', { action: 'hint' });
  await f.reply('做完了'); await f.call('coach_observe');
  await f.call('coach_control', { action: 'pause' });
  await f.reply('与练习无关的消息');
  assert.equal(f.store.user('codex:a').text, '');
  assert.equal(f.store.exerciseUser('codex:a').text, '做完了');
  assert.match(compactContext(f.state, 'codex:a'), /提示 1 次，练习未通过 1 次/);
  await f.call('coach_control', { action: 'resume' });
  assert.equal(f.state.current.evidence, null);
  assert.equal(f.state.current.failures, 1);
  await assert.rejects(f.call('coach_observe'), /新操作反馈/);
  await f.call('coach_control', { action: 'exit' });
  assert.equal(f.state.phase, 'paused');
  assert.equal(f.store.bound('codex:a'), undefined);
});

test('screen consent and pre-checks do not follow a lesson into another chat', async t => {
  const f = setup(t, { listing: async () => [windows[0]], observer: fakeScreen });
  await f.start([step('screen')]); await f.call('coach_windows');
  await f.reply('可以，截吧'); await f.call('coach_control', { action: 'allow_screen' });
  await f.call('coach_observe', { purpose: 'inspect' });
  const other = { hostSession: 'dsh:b', lessonId: f.state.lessonId };
  const { state } = await f.engine.call('coach_open', other);
  assert.equal(state.current.selectedWindow, null);
  assert.equal(state.current.inspection, null);
  const listed = await f.engine.call('coach_windows', { ...other, revision: state.revision });
  assert.equal(listed.state.current.screenshotAllowed, false);
  await assert.rejects(f.engine.call('coach_control', { ...other, revision: listed.state.revision, action: 'allow_screen' }), /明确授权/);
});

test('a variant uses a fresh task, tracks independent transfer and rewinds the profile', async t => {
  const f = setup(t);
  const skill = '文件/创建';
  const original = { ...step(), skill };
  const { lessonId } = await f.start([original]);
  const source = { hostSession: 'codex:a', lessonId, stepNumber: 1 };
  const variant = step => f.engine.call('coach_variant', { ...source, step });
  await assert.rejects(variant(original), /完成原课/);
  fs.writeFileSync(path.join(f.root, 'exercise.txt'), 'done');
  await f.reply('做完了'); await f.call('coach_observe'); await f.call('coach_next');
  const status = await f.engine.call('coach_status', source);
  assert.deepEqual(status.exercise, original);
  await assert.rejects(variant(original), /实际任务/);
  const task = { goal: '新建说明', action: '写一行问候', expected: '可读到 hello', standard: 'note.txt 含 hello',
    check: { kind: 'file_contains', target: 'note.txt', expected: 'hello' } };
  await assert.rejects(variant({ ...task, skill: '另一技能' }), /原来的技能/);
  await assert.rejects(variant({ ...task, check: original.check }), /未占用/);
  fs.writeFileSync(path.join(f.root, 'existing.txt'), 'hello');
  await assert.rejects(variant({ ...task, check: { ...task.check, target: 'existing.txt' } }), /未占用/);
  assert.equal(f.store.bound('codex:a'), lessonId);
  let { state } = await variant(task);
  assert.equal(state.current.skill, skill);
  assert.deepEqual(state.current.variantOf, { lessonId, stepNumber: 1 });
  const args = () => ({ hostSession: 'codex:a', lessonId: state.lessonId, revision: state.revision });
  await assert.rejects(f.engine.call('coach_observe', args()), /新操作反馈/);
  fs.writeFileSync(path.join(f.root, 'note.txt'), 'hello');
  f.store.recordUser('codex:a', 'new-task', '写好了');
  state = (await f.engine.call('coach_observe', args())).state;
  state = (await f.engine.call('coach_next', args())).state;
  const profile = async () => (await f.engine.call('coach_profile', { skill })).profile;
  const record = (await profile()).skills[0];
  assert.equal(record.status, 'transferred');
  assert.equal(record.independentVariants, 1);
  assert.equal(record.attempts, 2);
  assert.equal(record.latest.lessonId, state.lessonId);
  assert.equal((await f.engine.call('coach_profile', { skill: '其他' })).profile.skills.length, 0);
  await f.engine.call('coach_control', { ...args(), action: 'back' });
  assert.equal((await profile()).skills[0].independentVariants, 0);
  assert.equal((await profile()).totals.independent, 1);
});

test('adaptive pace deduplicates failures, honors manual detail and keeps the original after scaffolding', async t => {
  const f = setup(t);
  const goal = { ...step(), skill: '文件/创建' };
  const initial = await f.start([goal, { ...step(), goal: '后续目标' }]);
  await f.reply('我做完了'); await f.call('coach_observe'); await f.call('coach_observe');
  assert.equal(f.state.current.failures, 1);
  assert.equal(f.state.detail, 3);
  assert.equal(f.state.guidance.pace, 'small');
  await f.call('coach_control', { action: 'detail', level: 1 });
  await f.reply('再试了一次'); await f.call('coach_observe');
  assert.equal(f.state.detail, 1);
  assert.equal(f.state.guidance.mode, 'manual');
  await f.call('coach_control', { action: 'auto_detail' });
  assert.equal(f.state.guidance.pace, 'scaffold');
  const support = { ...goal, goal: '先建一个空文件', check: { kind: 'file_exists', target: 'helper.txt' } };
  const scaffold = () => f.call('coach_replan', { scope: 'scaffold', steps: [support], reason: '补练创建文件' });
  await scaffold();
  await assert.rejects(scaffold(), /只能补一次/);
  assert.equal(f.state.progress.total, 3);
  assert.equal(f.state.current.scaffold, true);
  fs.writeFileSync(path.join(f.root, 'helper.txt'), '');
  await f.reply('做完了'); await f.call('coach_observe'); await f.call('coach_next');
  assert.equal(f.store.profile().skills.length, 0);
  assert.equal(f.state.current.id, initial.current.id);
  assert.equal(f.state.current.feedbackRequired, true);
  assert.equal(f.state.current.evidence, null);
  assert.equal(f.state.roadmap[2].goal, '后续目标');
  await assert.rejects(scaffold(), /只能补一次/);
  fs.writeFileSync(path.join(f.root, 'exercise.txt'), '');
  await f.reply('重新做完了'); await f.call('coach_observe'); await f.call('coach_next');
  assert.equal(f.store.profile().skills[0].assisted, 1);
  assert.equal(f.store.profile().skills[0].status, 'practice');
});

test('adaptive coaching reduces detail for consecutive independent results and ignores control messages', async t => {
  const f = setup(t);
  await f.start([step(), step(), step()]);
  fs.writeFileSync(path.join(f.root, 'exercise.txt'), '');
  for (let i = 0; i < 2; i++) {
    await f.reply('做完了'); await f.call('coach_observe'); await f.call('coach_next');
  }
  assert.equal(f.state.detail, 1);
  for (const text of ['查看我的学习档案', '给我一个提示', '只给要点']) {
    await f.reply(text); await assert.rejects(f.call('coach_observe'), /新操作反馈/);
  }
  await f.reply('这步先跳过');
  await f.call('coach_control', { action: 'skip', reason: '先不做' });
  assert.equal(f.store.profile().totals.skipped, 0);
  await f.call('coach_next');
  assert.equal(f.store.profile().totals.skipped, 1);
  assert.equal(f.store.profile().untagged, 3);
});

test('quoted grants and negated/question completion statements do not count', () => {
  assert.equal(screenDecision('可以，截吧'), 'grant');
  assert.equal(screenDecision('允许截图这句话是什么意思'), null);
  assert.equal(screenDecision('他说“允许截图”'), null);
  assert.equal(screenDecision('暂不截图'), 'deny');
  assert.equal(isCompletion('我还没有做完'), false);
  assert.equal(isCompletion('你说的“完成了”是什么意思'), false);
  assert.equal(isCompletion('完成了，继续吧'), true);
});

test('generated PowerShell window binding script parses without touching the desktop', { skip: process.platform !== 'win32' }, () => {
  const script = captureScript({ target: 'godot', outPath: '', maxWidth: 1440, maxHeight: 900, selfPid: process.pid, listOnly: true });
  const payload = Buffer.from(script, 'utf16le').toString('base64');
  const validator = '$text=[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())); $tokens=$null; $errors=$null; [void][Management.Automation.Language.Parser]::ParseInput($text,[ref]$tokens,[ref]$errors); if($errors.Count){$errors | ForEach-Object {$_.Message}; exit 1}';
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(validator, 'utf16le').toString('base64')], { input: payload, windowsHide: true, timeout: 15000 });
});

test('Windows bootstrap enumerates without capturing or exposing unrelated windows', { skip: process.platform !== 'win32' }, async () => {
  const result = await runWindowScript({ target: '__teach_me_dear_no_matching_window__', listOnly: true });
  assert.equal(result.ok, true, result.message);
  assert.deepEqual(result.windows, []);
});
