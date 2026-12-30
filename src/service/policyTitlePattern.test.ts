import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { defaultPolicy } from '../shared/defaults';
import type { AppRule, DesktopAction, PolicyDocument } from '../shared/protocol';
import { PolicyEngine, titlePatternCompiles } from './policy';

const ACTIONS: DesktopAction[] = ['launch', 'focus', 'read', 'click', 'invoke'];

/** A rule whose title pattern cannot be compiled — the "(" the report was about. */
function brokenRule(pattern = '('): AppRule {
  return { id: 'mytool', name: 'My tool', exe: ['mytool.exe'], actions: [...ACTIONS], windowTitlePattern: pattern };
}

async function scratch(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'bee-policy-title-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  return root;
}

test('a policy.json with a broken window title pattern loads, warns, and denies that rule', async (t) => {
  const root = await scratch(t);
  const file = join(root, 'policy.json');
  await writeFile(file, JSON.stringify({ ...defaultPolicy(), allowedApps: [brokenRule()] }, null, 2), 'utf8');

  const warnings: string[] = [];
  const engine = new PolicyEngine(defaultPolicy(), [root], [], (line) => warnings.push(line));
  await engine.load(file);

  const warned = warnings.find((line) => line.includes('mytool') && line.includes('windowTitlePattern'));
  assert.ok(warned, `loading must warn about the rule, got: ${JSON.stringify(warnings)}`);
  assert.ok(warned.includes('"("'), 'the warning names the pattern that does not compile');

  // Every action, with and without the window title that would have driven the pattern.
  for (const action of ACTIONS) {
    for (const target of [{ appId: 'mytool' }, { exe: 'mytool.exe', title: 'My tool — untitled' }, { appId: 'mytool', title: 'My tool' }]) {
      const decision = engine.evaluateDesktop(action, target);
      assert.equal(decision.allowed, false, `${action} on ${JSON.stringify(target)} must be denied`);
      assert.ok(
        decision.reason.includes('windowTitlePattern') && decision.reason.includes('"("'),
        `the reason must name the invalid pattern, got: ${decision.reason}`,
      );
    }
  }
});

test('saving a broken window title pattern is refused and the policy is unchanged', (t) => {
  const engine = new PolicyEngine({ ...defaultPolicy(), allowedApps: [] }, [process.cwd()]);
  const before = engine.get();
  const next: PolicyDocument = { ...before, allowedApps: [brokenRule()] };

  assert.throws(() => engine.set(next), /mytool.*windowTitlePattern.*not a valid regular expression/s);
  assert.deepEqual(engine.get(), before, 'the refused save must not have been applied');

  // A pattern that compiles is stored, and then decides the rule.
  const good = { ...before, allowedApps: [brokenRule('^My tool')] };
  engine.set(good);
  assert.equal(engine.get().allowedApps[0].windowTitlePattern, '^My tool');
  assert.equal(engine.evaluateDesktop('read', { title: 'My tool — notes' }).allowed, true);
  assert.equal(engine.evaluateDesktop('read', { title: 'Something else' }).allowed, false);
});

test('two thousand desktop calls compile a valid pattern once', (t) => {
  const engine = new PolicyEngine({ ...defaultPolicy(), allowedApps: [brokenRule(`^My tool .*${'x'.repeat(200)}`)] }, [process.cwd()]);
  titlePatternCompiles.count = 0;

  for (let i = 0; i < 2_000; i += 1) {
    const decision = engine.evaluateDesktop('read', { title: `My tool ${'x'.repeat(200)} — window ${i}` });
    assert.equal(decision.allowed, true);
  }
  assert.equal(titlePatternCompiles.count, 0, 'no gate call may compile a pattern');

  // ...and one policy change compiles it exactly once more.
  engine.set({ ...engine.get(), allowedApps: [brokenRule(`^My tool .*${'y'.repeat(200)}`)] });
  assert.equal(titlePatternCompiles.count, 1);
  for (let i = 0; i < 2_000; i += 1) engine.evaluateDesktop('read', { title: 'nothing' });
  assert.equal(titlePatternCompiles.count, 1, 'the gate must reuse the compiled pattern');
});
