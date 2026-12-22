// An attempt that ran out of time or failed on a read: the next cycle on the same Guardian goes on from the
// progress of its discovery. After any other end, or when the evidence behind the progress changed, the whole
// window is read.
import assert from 'node:assert/strict';
import test from 'node:test';
import { BaseRpcProvider } from '../../src/core/index.ts';
import type { CycleOutcome, Guardian, ScreeningResult } from '../../src/core/index.ts';
import { rpcRequest } from './client.ts';
import type { NodeRequest } from './client.ts';
import { blockAt, CONTROLLER, CORE, fakeNode } from './fake-node.ts';
import type { FakeNode, Lot, Script } from './fake-node.ts';
import { guardianOver } from './setup.ts';

const DAY = 24 * 60 * 60;

const HEAD = 200_000;

/** The Guardian joined here, so its window starts 50,400 blocks earlier. */
const JOINED = 150_000;

const WINDOW_START = 99_600;

/** Past this many blocks the report block of `HEAD` is too old for a heartbeat. */
const AGED_OUT = 247;

/** The last supply of `SCRIPT`, more than 256 blocks below the report block. */
const LAST_SUPPLY = 160_000;

/** A supply at `blockNumber` that leaves `total` activating for a day from that block. */
function activating(blockNumber: number, amount: bigint, total: bigint): Lot {
  return {
    kind: 'activating',
    blockNumber,
    logIndex: 4,
    amount,
    position: { dust: 0n, activating: total, activatingStart: blockAt(blockNumber).timestamp, activatingDelay: DAY },
    supplied: amount,
  };
}

const SCRIPT: Script = {
  head: HEAD,
  guardianAddedAt: JOINED,
  lots: [activating(100_000, 5n, 5n), activating(LAST_SUPPLY, 3n, 8n)],
};

/** What a log read asks for: discovery's supplies, a controller's events, or anything else. */
interface LogRead {
  readonly kind: 'supplies' | 'events' | 'other';
  readonly fromBlock: number;
}

/** Gives the Guardian the answer to a log read, given what the node answered. */
type LogAnswer = (read: LogRead, logs: readonly unknown[]) => readonly unknown[];

const UNCHANGED: LogAnswer = (_read, logs) => logs;

/** A scripted node behind an endpoint that a test can slow down, break or replace between two cycles. */
class Endpoint {
  node: FakeNode;

  answerLogs = UNCHANGED;

  #supplyReads: number[] = [];

  constructor(script: Script) {
    this.node = fakeNode(script);
  }

  readonly request: NodeRequest = async (method, params) => {
    const answer = await this.node.transport(method, params);
    if (method !== 'eth_getLogs' || !Array.isArray(answer)) {
      return answer;
    }
    const query = this.node.logQueries.at(-1);
    assert.ok(query !== undefined);
    const kind = readKind(query);
    if (kind === 'supplies') {
      this.#supplyReads.push(query.fromBlock);
    }
    const logs: readonly unknown[] = answer;
    return this.answerLogs({ kind, fromBlock: query.fromBlock }, logs);
  };

  /** The first block of each discovery supply read since the last call. */
  takeSupplyReads(): number[] {
    const taken = this.#supplyReads;
    this.#supplyReads = [];
    return taken;
  }
}

function readKind({ address, topics }: FakeNode['logQueries'][number]): LogRead['kind'] {
  if (address.toLowerCase() === CONTROLLER.toLowerCase()) {
    return 'events';
  }
  // Discovery's supply reads name no market or borrower; a walk's name both.
  const isDiscovery = topics.length === 1;
  return isDiscovery && address.toLowerCase() === CORE.toLowerCase() ? 'supplies' : 'other';
}

function observerOver(endpoint: Endpoint): Guardian {
  const client = new BaseRpcProvider({ request: rpcRequest(endpoint.request), maxLogBlockRange: 1_000_000 });
  return guardianOver(SCRIPT, { mode: 'observe', client }).guardian;
}

/** Let the chain reach `head` during the next discovery. */
function moveHeadDuringDiscovery(endpoint: Endpoint, head: number): void {
  endpoint.answerLogs = ({ kind }, logs) => {
    if (kind === 'supplies') {
      endpoint.answerLogs = UNCHANGED;
      endpoint.node.advanceTo(head);
    }
    return logs;
  };
}

async function assertStale(cycle: Promise<CycleOutcome>, reason: string): Promise<void> {
  const outcome = await cycle;
  assert.equal(outcome.kind, 'stale');
  assert.equal(outcome.reason, reason);
}

/** A first cycle over `SCRIPT` and `laterLots` that ran out of time and kept its progress, and its endpoint. */
async function longFirstCycle(laterLots: readonly Lot[] = []) {
  const endpoint = new Endpoint({ ...SCRIPT, lots: [...(SCRIPT.lots ?? []), ...laterLots] });
  const guardian = observerOver(endpoint);
  moveHeadDuringDiscovery(endpoint, HEAD + AGED_OUT);
  await assertStale(guardian.cycle(), 'report-block-aged-out');
  assert.deepEqual(endpoint.takeSupplyReads(), [WINDOW_START]);
  return { endpoint, guardian };
}

/** The blocks of the anchors an observing cycle found, the oldest first. */
function anchorBlocks(outcome: CycleOutcome): number[] {
  assert.equal(outcome.kind, 'observed');
  return outcome.screened
    .work()
    .all()
    .map((anchor) => Number(BigInt(anchor.blockHash)))
    .sort((left, right) => left - right);
}

test('a cycle after one that ran out of time goes on after its last supply, and the one after that reads the whole window', async () => {
  const { endpoint, guardian } = await longFirstCycle();
  assert.deepEqual(anchorBlocks(await guardian.cycle()), [100_000, LAST_SUPPLY]);
  await guardian.cycle();
  assert.deepEqual(endpoint.takeSupplyReads(), [LAST_SUPPLY + 1, WINDOW_START]);
});

test('a signal cycle after one whose report block aged out during screening goes on after its last supply', async () => {
  const endpoint = new Endpoint(SCRIPT);
  let headAfterScreening = HEAD + AGED_OUT;
  const judged: ScreeningResult = { status: 'judged', requiresSuspect: false, requiresFlag: false };
  const { guardian } = guardianOver(SCRIPT, {
    endpoints: [{ node: endpoint.request }],
    screening: {
      screen: (request) => {
        endpoint.node.advanceTo(headAfterScreening);
        return Promise.resolve(request.anchors.map(() => judged));
      },
    },
  });
  await assertStale(guardian.cycle(), 'report-block-aged-out');
  headAfterScreening += 1;
  assert.equal((await guardian.cycle()).kind, 'attested');
  assert.deepEqual(endpoint.takeSupplyReads(), [WINDOW_START, LAST_SUPPLY + 1]);
});

test('a cycle after one that failed on a read goes on after the last supply it processed', async () => {
  const endpoint = new Endpoint(SCRIPT);
  const guardian = observerOver(endpoint);
  endpoint.answerLogs = ({ kind, fromBlock }, logs) => {
    if (kind === 'events' && fromBlock > LAST_SUPPLY) {
      throw new Error('the endpoint is down');
    }
    return logs;
  };
  await assert.rejects(guardian.cycle(), /the endpoint is down/);
  endpoint.answerLogs = UNCHANGED;
  await guardian.cycle();
  assert.deepEqual(endpoint.takeSupplyReads(), [WINDOW_START, LAST_SUPPLY + 1]);
});

test('cycles that fail without progress of their own leave the kept progress to the next one', async () => {
  const { endpoint, guardian } = await longFirstCycle();
  // The first one fails while it plans, the second on the last read of its discovery.
  for (const failing of ['other', 'events']) {
    endpoint.answerLogs = ({ kind }, logs) => {
      if (kind === failing) {
        throw new Error('the endpoint is down');
      }
      return logs;
    };
    await assert.rejects(guardian.cycle(), /the endpoint is down/);
  }
  endpoint.answerLogs = UNCHANGED;
  await guardian.cycle();
  assert.deepEqual(endpoint.takeSupplyReads(), [LAST_SUPPLY + 1, LAST_SUPPLY + 1]);
});

test('a cycle after one that ran out of time goes on after a supply that gave no candidate', async () => {
  const position = { dust: 1n, activating: 0n, activatingStart: 0, activatingDelay: 0 };
  const dust: Lot = { kind: 'dusted', blockNumber: LAST_SUPPLY, logIndex: 4, amount: 1n, position, supplied: 1n };
  const endpoint = new Endpoint({ ...SCRIPT, lots: [dust] });
  const guardian = observerOver(endpoint);
  moveHeadDuringDiscovery(endpoint, HEAD + AGED_OUT);
  await assertStale(guardian.cycle(), 'report-block-aged-out');
  await guardian.cycle();
  assert.deepEqual(endpoint.takeSupplyReads(), [WINDOW_START, LAST_SUPPLY + 1]);
});

test('a cycle after one that failed before any progress does not need the report block of that one', async () => {
  const endpoint = new Endpoint(SCRIPT);
  const guardian = observerOver(endpoint);
  // The events of the first piece arrive in halves: the first one gives a candidate, the second one fails.
  endpoint.answerLogs = ({ kind, fromBlock }, logs) => {
    const isRefused = logs.length > 1 || fromBlock > 100_000;
    if (kind === 'events' && isRefused) {
      throw new Error('the endpoint is down');
    }
    return logs;
  };
  await assert.rejects(guardian.cycle(), /the endpoint is down/);
  endpoint.answerLogs = UNCHANGED;
  endpoint.node = fakeNode({ ...SCRIPT, head: HEAD + 30, missingBlocks: [HEAD - 2] });
  assert.deepEqual(anchorBlocks(await guardian.cycle()), [100_000, LAST_SUPPLY]);
  assert.deepEqual(endpoint.takeSupplyReads(), [WINDOW_START, WINDOW_START]);
});

test('a cycle after one that ended stale for another reason reads the whole window', async () => {
  const endpoint = new Endpoint(SCRIPT);
  const guardian = observerOver(endpoint);
  moveHeadDuringDiscovery(endpoint, HEAD - 2);
  await assertStale(guardian.cycle(), 'head-not-past-report-block');
  endpoint.node.advanceTo(HEAD);
  await guardian.cycle();
  assert.deepEqual(endpoint.takeSupplyReads(), [WINDOW_START, WINDOW_START]);
});

test('a cycle after an incomplete one reads the whole window', async () => {
  const endpoint = new Endpoint(SCRIPT);
  const { guardian } = guardianOver(SCRIPT, {
    endpoints: [{ node: endpoint.request }],
    screening: { screen: (request) => Promise.resolve(request.anchors.map(() => ({ status: 'incomplete' }))) },
  });
  assert.equal((await guardian.cycle()).kind, 'incomplete');
  assert.equal((await guardian.cycle()).kind, 'incomplete');
  assert.deepEqual(endpoint.takeSupplyReads(), [WINDOW_START, WINDOW_START]);
});

test('a cycle after a nothing-due one reads the whole window', async () => {
  // The previous heartbeat covers both supplies, and it is too recent for an idle one.
  const { number: blockNumber, timestamp } = blockAt(199_000);
  const script: Script = { ...SCRIPT, heartbeatTimestamp: timestamp, heartbeats: [{ blockNumber, timestamp }] };
  const endpoint = new Endpoint(script);
  const { guardian } = guardianOver(script, { endpoints: [{ node: endpoint.request }] });
  assert.equal((await guardian.cycle()).kind, 'nothing-due');
  assert.equal((await guardian.cycle()).kind, 'nothing-due');
  assert.deepEqual(endpoint.takeSupplyReads(), [blockNumber - 50_400, blockNumber - 50_400]);
});

test('a cycle after one that stopped reads the whole window', async () => {
  const { endpoint, guardian } = await longFirstCycle();
  // The position is in the kept progress, and its walk finds no event.
  endpoint.answerLogs = ({ kind }, logs) => (kind === 'events' ? [] : logs);
  await assert.rejects(guardian.cycle(), { reason: 'position-without-history' });
  endpoint.answerLogs = UNCHANGED;
  await guardian.cycle();
  assert.deepEqual(endpoint.takeSupplyReads(), [LAST_SUPPLY + 1, WINDOW_START]);
});

/** A second cycle that went on from the first one, read a later supply and ran out of time again. */
async function longSecondCycle() {
  const laterSupply = HEAD + 10;
  const reportBlock = HEAD + 1_000 - 2;
  const { endpoint, guardian } = await longFirstCycle([activating(laterSupply, 2n, 10n)]);
  endpoint.node.advanceTo(reportBlock + 2);
  moveHeadDuringDiscovery(endpoint, reportBlock + 2 + AGED_OUT);
  await assertStale(guardian.cycle(), 'report-block-aged-out');
  assert.deepEqual(endpoint.takeSupplyReads(), [LAST_SUPPLY + 1]);
  return { endpoint, guardian, laterSupply, reportBlock };
}

test('a cycle that went on and ran out of time again hands its own progress on', async () => {
  const { endpoint, guardian, laterSupply } = await longSecondCycle();
  await guardian.cycle();
  assert.deepEqual(endpoint.takeSupplyReads(), [laterSupply + 1]);
});

test('progress is not used once the report block of the cycle that made it left the chain', async () => {
  const { endpoint, guardian, reportBlock } = await longSecondCycle();
  endpoint.node.reorgBlock(reportBlock);
  await guardian.cycle();
  assert.deepEqual(endpoint.takeSupplyReads(), [WINDOW_START]);
});

test('progress is not used while its report block is after the plan', async () => {
  const { endpoint, guardian } = await longFirstCycle();
  endpoint.node.advanceTo(HEAD - 1);
  await guardian.cycle();
  assert.deepEqual(endpoint.takeSupplyReads(), [WINDOW_START]);
});

test('progress is not used for another window', async () => {
  // The registry removed the Guardian and added it again 10 blocks later, still without a heartbeat.
  const { endpoint, guardian } = await longFirstCycle();
  endpoint.node = fakeNode({ ...SCRIPT, head: HEAD + AGED_OUT, guardianAddedAt: JOINED + 10 });
  await guardian.cycle();
  assert.deepEqual(endpoint.takeSupplyReads(), [WINDOW_START + 10]);
});

test('progress is not used after another heartbeat', async () => {
  // The window starts at the same block with either previous heartbeat, so only the heartbeat differs.
  const { endpoint, guardian } = await longFirstCycle();
  const { number: blockNumber, timestamp } = blockAt(JOINED);
  endpoint.node = fakeNode({
    ...SCRIPT,
    head: HEAD + AGED_OUT,
    heartbeatTimestamp: timestamp,
    heartbeats: [{ blockNumber, timestamp }],
  });
  await guardian.cycle();
  assert.deepEqual(endpoint.takeSupplyReads(), [WINDOW_START]);
});

test('the public phase method reads the whole window and leaves the kept progress as it is', async () => {
  const { endpoint, guardian } = await longFirstCycle();
  const plan = await guardian.buildScanPlan();
  assert.equal(plan.kind, 'plan');
  await guardian.discoverCandidatePositions(plan);
  await guardian.cycle();
  assert.deepEqual(endpoint.takeSupplyReads(), [WINDOW_START, LAST_SUPPLY + 1]);
});
