import { afterEach, describe, expect, it } from 'vitest';
import { sealEnvelope, type Message } from '@drop/protocol';
import type { CapabilityImpl } from '@drop/runner';
import { fakeCapability, startMesh, until, type Mesh } from './helpers.ts';

const LOW = 'test.service_state';
const HIGH = 'test.private_answer';
const TTL_MS = 10 * 60_000;
let mesh: Mesh | undefined;
let executions = 0;

afterEach(async () => {
  await mesh?.close();
  mesh = undefined;
  executions = 0;
});

/** Counts its runs: a decision that comes too late must never execute it. */
function counted(id: string, sensitivity: 'low' | 'high'): CapabilityImpl<{ mode: string }> {
  const base = fakeCapability(id, sensitivity);
  return {
    ...base,
    execute: (input, context) => {
      executions += 1;
      return base.execute(input, context);
    },
  };
}

async function ask(capabilityId: string): Promise<{ m: Mesh; dropId: string }> {
  const m = (mesh = await startMesh([counted(LOW, 'low'), counted(HIGH, 'high')]));
  const { dropId } = await m.requester.engine.requestDrop({
    capabilityId,
    input: { mode: 'ok' },
    purpose: 'Comprendre un incident en prod',
    agent: 'claude_code',
  });
  await until(() => m.approver.engine.pending().some((item) => item.dropId === dropId));
  return { m, dropId };
}

/** Hands the executor a genuine message from the approver, as if the network had delayed it. */
async function arrive(m: Mesh, message: Message): Promise<void> {
  await m.executor.engine.handleEnvelope(
    await sealEnvelope(m.approver.identity, m.executor.identity.nodeId, message, { now: m.clock.now }),
  );
}

/** The next tick settles the drop as expired: the late decision changed nothing. */
async function expectExpired(m: Mesh, dropId: string): Promise<void> {
  await m.executor.engine.tick();
  await until(() => m.requester.engine.drop(dropId)?.error !== undefined);
  expect(m.requester.engine.drop(dropId)).toMatchObject({ state: 'expired', error: { code: 'E_EXPIRED' } });
  expect(m.requester.engine.drop(dropId)?.result).toBeUndefined();
}

// Every case moves the clock past the deadline without a tick: the daemon only ticks once a second.
describe('a decision that reaches the executor after the deadline', () => {
  it.each([0, 1])('ignores an approval given in time but received %i ms after the deadline', async (late) => {
    const { m, dropId } = await ask(LOW);
    const decidedAt = m.clock.now;
    m.clock.now += TTL_MS + late;
    await arrive(m, { type: 'approval_decision', dropId, decision: 'allow_once', decidedAt });
    await expectExpired(m, dropId);
    expect(executions).toBe(0);
    expect(m.executor.store.receiptList).toMatchObject([{ dropId, decision: 'expired' }]);
  });

  it('ignores a hand-written answer', async () => {
    const { m, dropId } = await ask(LOW);
    const decidedAt = m.clock.now;
    m.clock.now += TTL_MS + 1;
    await arrive(m, { type: 'human_answer', dropId, answer: { kind: 'human', text: 'Trop tard.' }, decidedAt });
    await expectExpired(m, dropId);
    expect(m.executor.store.receiptList).toMatchObject([{ dropId, decision: 'expired' }]);
  });

  it('ignores a review', async () => {
    const { m, dropId } = await ask(HIGH);
    await m.approver.engine.decide(dropId, 'allow_once');
    await until(() => m.approver.engine.pending().some((item) => item.kind === 'review'));
    m.clock.now += TTL_MS + 1;
    await arrive(m, { type: 'review_decision', dropId, decision: 'send' });
    await expectExpired(m, dropId);
    expect(m.executor.store.receiptList).toMatchObject([{ dropId, reviewed: false }]);
  });

  it('still accepts an approval received one millisecond before the deadline', async () => {
    const { m, dropId } = await ask(LOW);
    m.clock.now += TTL_MS - 1;
    await arrive(m, { type: 'approval_decision', dropId, decision: 'allow_once', decidedAt: m.clock.now });
    await until(() => m.requester.engine.drop(dropId)?.state === 'receipted');
    expect(executions).toBe(1);
  });
});

describe('an expired card on the approver side', () => {
  it('refuses a hand-written answer instead of reporting it as sent', async () => {
    const { m, dropId } = await ask(LOW);
    m.clock.now += TTL_MS + 1;
    expect(await m.approver.engine.answer(dropId, { text: 'Trop tard.' })).toBe(false);
    await expectExpired(m, dropId);
  });

  it('refuses a review instead of reporting it as sent', async () => {
    const { m, dropId } = await ask(HIGH);
    await m.approver.engine.decide(dropId, 'allow_once');
    await until(() => m.approver.engine.pending().some((item) => item.kind === 'review'));
    m.clock.now += TTL_MS + 1;
    expect(await m.approver.engine.review(dropId, 'send')).toBe(false);
    await expectExpired(m, dropId);
  });
});
