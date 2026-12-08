// Pieces of the UserOperation replay harness (scripts/accuracy-4337.ts): its token side, account by account
// (scripts/userop-tokens.ts), and what a replay has warm (src/simulation.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allMovedBy, balanceAtTime, compareTokens, controlAgrees, couldNotLook, DEPOSIT, differingTokens, differsIn, feesIn, firstDifference, firstHead, heldToBalance, keptEarlier, lateAsMined, replayedBlock, replayLines, stateGone, movedAlike, standInsEffect, tally, TRANSFER, transfersOf, WITHDRAWAL, type Compared, type Log } from '../scripts/userop-tokens.ts';
import { RpcSimulator } from '../src/simulation.ts';
import { headerOf, nodeOverrides } from '../src/block.ts';

const word = (a: string) => `0x${a.slice(2).padStart(64, '0')}`;
const amount = (v: bigint) => `0x${v.toString(16).padStart(64, '0')}`;
const transfer = (token: string, from: string, to: string, v: bigint): Log => ({ address: token, topics: [TRANSFER, word(from), word(to)], data: amount(v) });
const ACCOUNT = '0x91b3fa363a0cd1177edf6b6deb6a8de4233786e3', SAFE = '0x117232f4df15282f99522dc9f7dda84b562f1ff3';
const USDT = '0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9', WETH = '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', OTHER = '0x56fa326c5a17d9b6f34381d5d1e9df7656ab63ae';
const isToken = async () => true;

test("A Safe's movements, shown by the preview of an operation running a transaction on it, are compared with the Safe's", async () => {
  // Arbitrum One, 2026-11-14: the account (an owner) runs execTransaction on its Safe, which sends 14,783 USDT; the
  // account itself moves nothing. Compared as the account's, the Safe's change showed as the account's 14,783 out.
  const own = [transfer(USDT, SAFE, OTHER, 14_783_285_303n)];
  const tokens = await compareTokens(own, ACCOUNT, [{ account: SAFE, asset: USDT, raw: '14783285303', direction: 'out', basis: 'simulated_state' }], isToken);
  assert.deepEqual(tokens, [{ token: USDT, actual: '-14783285303', simulated: '-14783285303', account: SAFE }]);
});

test('The same token moving between the account and its Safe is two comparisons, not one', async () => {
  const own = [transfer(USDT, SAFE, ACCOUNT, 100n)];
  const tokens = await compareTokens(own, ACCOUNT, [
    { account: ACCOUNT, asset: USDT, raw: '100', direction: 'in', basis: 'simulated_state' },
    { account: SAFE, asset: USDT, raw: '100', direction: 'out', basis: 'simulated_state' },
  ], isToken);
  assert.deepEqual(tokens, [{ token: USDT, actual: '100', simulated: '100' }, { token: USDT, actual: '-100', simulated: '-100', account: SAFE }]);
});

test("The account's own: Transfers and a token's Deposit; a preview's requested amounts and other contracts' Deposit events left out", async () => {
  const own = [transfer(USDT, ACCOUNT, OTHER, 5n), { address: WETH, topics: [DEPOSIT, word(ACCOUNT)], data: amount(7n) }, { address: OTHER, topics: [DEPOSIT, word(ACCOUNT)], data: amount(9n) }];
  const tokens = await compareTokens(own, ACCOUNT, [
    { account: ACCOUNT, asset: USDT, raw: '5', direction: 'out', basis: 'simulated_events' },
    { account: ACCOUNT, asset: WETH, raw: '7', direction: 'in', basis: 'requested' },
  ], async a => a === WETH);
  assert.deepEqual(tokens, [{ token: USDT, actual: '-5', simulated: '-5' }, { token: WETH, actual: '7', simulated: '0' }]);
});

test("NFTs are compared as the receipt logs them: an ERC-1155 token's by ID, an ERC-721 collection's by how many came or went", async () => {
  // A batch on Polygon (0x5339…3761, 2026-12-04): two outcome tokens of a prediction market redeemed, one ID paying
  // nothing and the other one for one. Its account's part of the receipt, as logged.
  const WHO = '0x17dea5a4fcc9056edc127bb6b0ac931c87accb7b', CTF = '0x006f54f7f9a22e0000cc2ab60031000000ae9fef', PAID = '0xc011a7e12a19f7b1f670d46f03b03f3342e82dfb';
  const REDEEMER = '0x12121212006e4cd160d18e3f00711da5c3372600', ADAPTER = '0x1000008dd9001b968442c1000017eae6e0da00ba', ZERO = `0x${'0'.repeat(40)}`;
  const SINGLE = '0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62';
  const LOST = BigInt(`0x016ecedb3388dc49d7433e26449263198d${'0'.repeat(30)}`), WON = LOST + 1n;
  const single = (operator: string, from: string, to: string, id: bigint, v: bigint): Log => ({ address: CTF, topics: [SINGLE, word(operator), word(from), word(to)], data: `${amount(id)}${amount(v).slice(2)}` });
  const own: Log[] = [
    single(REDEEMER, WHO, ADAPTER, LOST, 3_636_364n), transfer(PAID, ZERO, WHO, 0n), single(ADAPTER, ADAPTER, ZERO, LOST, 3_636_364n),
    single(REDEEMER, WHO, ADAPTER, WON, 17_507_143n), transfer(PAID, ZERO, WHO, 17_507_143n), single(ADAPTER, ADAPTER, ZERO, WON, 17_507_143n),
  ];
  // What its preview shows, as a preview reports NFTs (src/evm/effects.ts, nftChanges): each ID a change of its own.
  const erc1155 = (id: bigint, raw: string, direction = 'out') => ({ asset: CTF, raw, direction, basis: 'simulated_events', standard: 'erc1155', tokenId: id.toString() });
  const shown = [erc1155(LOST, '3636364'), erc1155(WON, '17507143'), { asset: PAID, raw: '17507143', direction: 'in', basis: 'simulated_state', standard: 'erc20' }];
  const tokens = await compareTokens(own, WHO, shown, isToken);
  assert.deepEqual(tokens, [
    { token: PAID, actual: '17507143', simulated: '17507143' },
    { token: CTF, id: LOST.toString(), actual: '-3636364', simulated: '-3636364' },
    { token: CTF, id: WON.toString(), actual: '-17507143', simulated: '-17507143' },
  ]);
  assert.ok(!tokens.some(differsIn));
  // An ID the preview has otherwise than the receipt is that ID's difference, named with it; one it leaves out, too.
  const off = await compareTokens(own, WHO, [erc1155(LOST, '3636364'), erc1155(WON, '17507000'), shown[2]], isToken);
  assert.deepEqual(off.filter(differsIn), [{ token: CTF, id: WON.toString(), actual: '-17507143', simulated: '-17507000' }]);
  assert.equal(differingTokens(off), `${CTF} #${WON}: the receipt -17507143, the preview -17507000`);
  assert.deepEqual((await compareTokens(own, WHO, [erc1155(WON, '17507143'), shown[2]], isToken)).filter(differsIn), [{ token: CTF, id: LOST.toString(), actual: '-3636364', simulated: '0' }]);
  // The mined transaction run where the preview ran is counted the same way (the control: controlAgrees).
  assert.deepEqual([...await allMovedBy(own, WHO, isToken)], [[PAID, 17_507_143n], [`${CTF}#${LOST}`, -3_636_364n], [`${CTF}#${WON}`, -17_507_143n]]);
  assert.equal(await controlAgrees(off, own, WHO, isToken), false);
  assert.equal(await controlAgrees(off, own.map(l => (l === own[3] ? single(REDEEMER, WHO, ADAPTER, WON, 17_507_000n) : l)), WHO, isToken), true);
  // An ERC-721 collection: how many of its tokens came or went, whichever they are (a mint's ID can follow from what
  // ran before it). Two minted and one sent on is one more held, as the preview's three changes add up to.
  const NFT = '0xbc4ca0eda7647a8ab7c2061c2e118a18a936f13d', minted = (to: string, id: bigint, from = ZERO): Log => ({ address: NFT, topics: [TRANSFER, word(from), word(to), amount(id)], data: '0x' });
  const erc721 = (id: bigint, direction: string) => ({ asset: NFT, raw: '1', direction, basis: 'simulated_events', standard: 'erc721', tokenId: id.toString() });
  const mints = [minted(WHO, 41n), minted(WHO, 42n), minted(OTHER, 41n, WHO)];
  assert.deepEqual(await compareTokens(mints, WHO, [erc721(41n, 'in'), erc721(42n, 'in'), erc721(41n, 'out')], isToken), [{ token: NFT, actual: '1', simulated: '1' }]);
  assert.deepEqual(await compareTokens(mints, WHO, [erc721(43n, 'in')], isToken), [{ token: NFT, actual: '1', simulated: '1' }]);
  assert.deepEqual(await compareTokens(mints, WHO, [], isToken), [{ token: NFT, actual: '1', simulated: '0' }]);
});

test("A token's Transfers to and from an account, for telling whether a run moved it as the receipt did", () => {
  const mined = [transfer(USDT, OTHER, ACCOUNT, 315n), transfer(USDT, ACCOUNT, SAFE, 316n), transfer(WETH, ACCOUNT, SAFE, 1n), transfer(USDT, OTHER, SAFE, 2n)];
  assert.equal(transfersOf(mined, USDT, ACCOUNT), `${OTHER}>${ACCOUNT}:315,${ACCOUNT}>${SAFE}:316`);
  assert.equal(transfersOf([transfer(USDT, OTHER, ACCOUNT, 315n), transfer(USDT, ACCOUNT, SAFE, 316n)], USDT, ACCOUNT), transfersOf(mined, USDT, ACCOUNT));
  assert.notEqual(transfersOf([transfer(USDT, OTHER, ACCOUNT, 314n), transfer(USDT, ACCOUNT, SAFE, 316n)], USDT, ACCOUNT), transfersOf(mined, USDT, ACCOUNT));
});

test("A run moved a token as the receipt did only if it logged the same for the account, a wrapper's Deposit and Withdrawal included, and the receipt logged some", () => {
  // A WETH-style wrapper's Withdrawal moves the account's balance as a Transfer does (movedBy counts it): a receipt
  // withdrawing 10,000 and a replay withdrawing 7,000 moved it differently, and the replay's balance change can't
  // stand for the receipt's.
  const withdrawal = (v: bigint): Log => ({ address: WETH, topics: [WITHDRAWAL, word(ACCOUNT)], data: amount(v) });
  const deposit = (v: bigint): Log => ({ address: WETH, topics: [DEPOSIT, word(ACCOUNT)], data: amount(v) });
  assert.equal(transfersOf([withdrawal(10_000n), deposit(3n), { address: WETH, topics: [WITHDRAWAL, word(OTHER)], data: amount(5n) }], WETH, ACCOUNT), `${ACCOUNT}>withdrawal:10000,deposit>${ACCOUNT}:3`);
  assert.ok(!movedAlike([withdrawal(7_000n)], [withdrawal(10_000n)], WETH, ACCOUNT));
  assert.ok(movedAlike([withdrawal(10_000n)], [withdrawal(10_000n)], WETH, ACCOUNT));
  assert.ok(movedAlike([transfer(USDT, OTHER, ACCOUNT, 315n)], [transfer(USDT, OTHER, ACCOUNT, 315n)], USDT, ACCOUNT));
  // A receipt that logs nothing for the token and the account: nothing tells a run that did what happened from one that didn't.
  assert.ok(!movedAlike([], [], WETH, ACCOUNT));
  assert.ok(!movedAlike([], [transfer(USDT, OTHER, ACCOUNT, 315n)], WETH, ACCOUNT));
});

test("A replay's warm addresses and slots (a bundle's earlier operations') are in each simulated call's access list", async () => {
  const bodies: { method: string; params: unknown[] }[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { method: string; params: unknown[] };
    bodies.push(body);
    const result = body.method === 'eth_simulateV1' ? [{ number: '0x65', calls: [{ status: '0x1', gasUsed: '0x5208', logs: [], returnData: '0x' }] }] : '0x';
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }));
  }) as unknown as typeof fetch;
  const slot = `0x${'0'.repeat(63)}9`;
  const sim = new RpcSimulator({ 8453: 'http://base.invalid' }, { fetchImpl, replay: () => ({ block: '0x64', warm: [OTHER, { address: USDT, storageKeys: [slot] }] }) });
  await sim.simulate({ chainId: 8453, from: ACCOUNT, to: SAFE, data: '0x', value: 0n, accessList: [{ address: WETH, storageKeys: [] }] });
  const call = (bodies.find(b => b.method === 'eth_simulateV1')!.params[0] as { blockStateCalls: { calls: { accessList?: unknown }[] }[] }).blockStateCalls[0].calls[0];
  assert.deepEqual(call.accessList, [{ address: WETH, storageKeys: [] }, { address: OTHER, storageKeys: [] }, { address: USDT, storageKeys: [slot] }]);
});

test("Past 400 earlier transactions, a replay keeps those that logged the bundle's own contracts' events, not its tokens'", () => {
  // Ethereum, block 26,449,645: the operation's bundle was its 689th transaction; the 91st had traded in the same
  // DacityCoin/WETH pair (Sync, Swap) and Uniswap v4 pool. With only the last 400 run first, the operation met the
  // pool without that trade: 0.4% short in USDC and 6% over in gas, and judged as if it had met the block.
  const PAIR = '0x2405e4c5417321976256018b683b31383cd9acba', V4 = '0x000000000004444c5dc75cb358380d2e3de08a90', USDC = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
  const SYNC = '0x1c411e9a96e071241c2f21f7726b17ae89e3cab4c78be50e062b03a9fffbbad1', V4_SWAP = '0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f';
  const event = (address: string, topic: string): Log => ({ address, topics: [topic, word(ACCOUNT)], data: '0x' });
  const earlier = Array.from({ length: 689 }, (_, i) => ({ hash: `0x${i.toString(16).padStart(64, '0')}` }));
  const receipts = new Map(earlier.map(t => [t.hash, { logs: [] as Log[] }]));
  receipts.get(earlier[91].hash)!.logs.push(event(PAIR, SYNC), event(V4, V4_SWAP));
  // Moving the same token, or another pool's events, isn't trading in the bundle's pool.
  receipts.get(earlier[50].hash)!.logs.push(transfer(USDC, OTHER, ACCOUNT, 5n));
  receipts.get(earlier[60].hash)!.logs.push(event(OTHER, SYNC));
  const own = [transfer(USDC, ACCOUNT, OTHER, 1n), event(PAIR, SYNC), event(V4, V4_SWAP)];
  const kept = keptEarlier(earlier, receipts, own, 400);
  // No more than 400 all told: the 91st, then the latest 399.
  assert.equal(kept.length, 400);
  assert.deepEqual(kept.slice(0, 2), [91, 290]);
  assert.equal(kept.at(-1), 688);
  // More related ones than room: the latest of them.
  const busy = new Map(earlier.map((t, i) => [t.hash, { logs: i % 2 ? [event(PAIR, SYNC)] : [] as Log[] }]));
  const most = keptEarlier(earlier, busy, own, 400);
  assert.equal(most.length, 400);
  assert.ok(most.every((i, n) => n === 0 || i > most[n - 1]));
  assert.ok(most.slice(0, -1).every(i => i % 2 === 1 || i >= 689 - 400), String(most.slice(0, 5)));
  // No more than the cap: all of them, in order.
  assert.deepEqual(keptEarlier(earlier.slice(0, 3), receipts, own, 400), [0, 1, 2]);
});

test("An operation that failed on the chain logged nothing of what it called: the preview's run says which earlier transactions to keep", () => {
  // Ethereum, block 26,587,092 (2026-12-08): the operation's bundle was its 837th transaction, a mint of one of a
  // SeaDrop collection, which failed on the chain. The 295th, 301st and 353rd had minted the collection's last
  // thirteen, each logging SeaDrop's SeaDropMint; the 264th and 356th moved tokens of it between holders. The
  // bundle's receipt holds the EntryPoint's three events and no other, so by it alone the last 400 ran first, the
  // collection had tokens left, and the preview (and the operation as mined) went through.
  const SEADROP = '0x00005ea00ac477b1030ce78506496e8c2de24bf5', NFT = '0xcd7abef19e678f755367280f0b8db6e80cda702e', EP = '0x5ff137d4b0fdcd49dca30c7cf57e578a026d2789';
  const MINTED = '0xe90cf9cc0a552cf52ea6ff74ece0f1c8ae8cc9ad630d3181f55ac43ca076b7d6', ZERO = '0x0000000000000000000000000000000000000000';
  const event = (address: string, topic: string): Log => ({ address, topics: [topic], data: '0x' });
  const earlier = Array.from({ length: 836 }, (_, i) => ({ hash: `0x${i.toString(16).padStart(64, '0')}` }));
  const receipts = new Map(earlier.map(t => [t.hash, { logs: [] as Log[] }]));
  for (const [i, minted] of [[294, 10], [300, 2], [352, 1]]) receipts.get(earlier[i].hash)!.logs.push(...Array.from({ length: minted }, () => transfer(NFT, ZERO, OTHER, 1n)), event(SEADROP, MINTED));
  for (const i of [263, 355]) receipts.get(earlier[i].hash)!.logs.push(transfer(NFT, OTHER, ACCOUNT, 1n));
  const receipt = ['0xbb47ee3e183a558b1a2ff0874b079f3fc5478b7454eacf2bfc5af2ff5878f972', '0x1c4fada7374c0a9ee8841fc38afe82932dc0f8e69012e927f061a8bae611a201', '0x49628fd1471006c1482da88028e9ce4dbb080b815c9b0344d39e5a8e6ec1419f'].map(topic => event(EP, topic));
  const byReceipt = keptEarlier(earlier, receipts, receipt, 400);
  assert.deepEqual([byReceipt.length, byReceipt[0], byReceipt.at(-1)], [400, 436, 835]);
  // The preview's run logs the mint: the three that logged it from SeaDrop are kept, and the latest 397 others. Not
  // the two that moved the collection's tokens: a Transfer is any transaction's that moves the token.
  const run = [transfer(NFT, ZERO, ACCOUNT, 1n), event(SEADROP, MINTED)];
  const byRun = keptEarlier(earlier, receipts, [...receipt, ...run], 400);
  assert.deepEqual([byRun.length, byRun.slice(0, 4), byRun.at(-1)], [400, [294, 300, 352, 439], 835]);
});

test("A balance that time alone wears away is read, before the transaction, at the time of the transaction's block", async () => {
  // Inverse FiRM's borrowing-rights token (DBR): a debt wears the balance away by the second, and the token logs
  // what was worn away as burned at the borrower's next movement. A batch on Ethereum (2026-11-24, 0x5c20ffdd…4055)
  // repaid part of a debt of 50,000: its receipt burned 11,495.6 DBR, its preview showed none moving, and the
  // balance, 2,617.14 after it, was 0.019 more on the parent block: twelve seconds of the debt.
  type Row = Compared & { balance?: string; unjudged?: string };
  const E = 10n ** 18n, burned = 11_495_605022831050228310n, after = 2_617_146081304479787386n, twelveSeconds = 50_000n * E * 12n / 31_536_000n;
  const row = (): Row[] => [{ token: USDT, actual: (-burned).toString(), simulated: '0' }];
  const balances = (before: bigint) => async (_t: string, when: 'before' | 'after') => (when === 'before' ? before : after);
  // Read at the parent's own time, the balance across the block is neither the logs' nor the preview's: seven
  // millionths of what is held, where a block's interest is allowed one.
  const drifted = row();
  await heldToBalance(drifted, ACCOUNT, [], balances(after + twelveSeconds));
  assert.deepEqual([drifted[0].balance, differsIn(drifted[0])], [undefined, true]);
  // Read at the block's time, it didn't move: the preview's.
  const aligned = row();
  await heldToBalance(aligned, ACCOUNT, [], balances(after));
  assert.deepEqual([aligned[0].balance, differsIn(aligned[0])], ['0', false]);

  // balanceAtTime asks the node's simulation for the balance on a block's state at another time.
  const asked: [string, unknown[]][] = [];
  const word = (v: bigint) => `0x${v.toString(16).padStart(64, '0')}`;
  const node = (simulate: () => unknown) => async (method: string, params: unknown[]) => { asked.push([method, params]); if (method === 'eth_simulateV1') return simulate(); return word(after + twelveSeconds); };
  assert.equal(await balanceAtTime(node(() => [{ calls: [{ status: '0x1', returnData: word(after) }] }]), USDT, ACCOUNT, '0x1942737', 1_795_532_435), after);
  assert.deepEqual(asked, [['eth_simulateV1', [{ blockStateCalls: [{ blockOverrides: { time: '0x6b05a693' }, calls: [{ to: USDT, data: `0x70a08231${ACCOUNT.slice(2).toLowerCase().padStart(64, '0')}` }] }] }, '0x1942737']]]);
  // A node that won't simulate, or whose simulated call fails, answers with the balance at the block's own time.
  for (const simulate of [() => { throw new Error('the method eth_simulateV1 does not exist/is not available'); }, () => [{ calls: [{ status: '0x0', returnData: '0x' }] }], () => undefined])
    assert.equal(await balanceAtTime(node(simulate), USDT, ACCOUNT, '0x1942737', 1_795_532_435), after + twelveSeconds);
  // State the node no longer has is said, not answered around.
  await assert.rejects(balanceAtTime(async () => { throw new Error('missing trie node'); }, USDT, ACCOUNT, '0x1942737', 1_795_532_435), /missing trie node/);
});

test("A token whose logs carry its interest is held to the account's balance across the block, within what a block adds to the whole of it", async () => {
  // Aave's aTokens log the interest since their holder's last movement with the next one: a withdrawal of 5,000
  // from a position of a million logs less than 5,000, and the preview shows the 5,000 the balance loses. Across
  // the block the balance also grows by the block's interest on all of it (0.0152 at 4% a year in twelve seconds).
  type Row = Compared & { balance?: string; unjudged?: string };
  const M = 1_000_000n, held = 1_000_000n * M, token = (actual: bigint, simulated: bigint): Row => ({ token: USDT, actual: actual.toString(), simulated: simulated.toString() });
  const balances = (before: bigint, after: bigint) => async (_t: string, when: 'before' | 'after') => (when === 'before' ? before : after);
  // The logs say 4,990, the preview 5,000, and the balance fell 5,000 less a block's interest: the preview's.
  const aave = [token(-4_990n * M, -5_000n * M)];
  await heldToBalance(aave, ACCOUNT, [], balances(held, held - 5_000n * M + 15_210n));
  assert.deepEqual([aave[0].balance, differsIn(aave[0])], [(-(5_000n * M) + 15_210n).toString(), false]);
  // (A millionth of the amount moved, the tolerance it had, is 5,000 base units: under the interest.)
  // A balance that says something else than the preview is a difference.
  const off = [token(-4_990n * M, -5_000n * M)];
  await heldToBalance(off, ACCOUNT, [], balances(held, held - 4_000n * M));
  assert.deepEqual([off[0].balance, off[0].unjudged, differsIn(off[0])], [undefined, undefined, true]);
  // Where the balance can't say, the token isn't judged: another transaction of the block moved it for the
  // account, or the node no longer has the balance.
  const moved = [token(-4_990n * M, -5_000n * M)];
  await heldToBalance(moved, ACCOUNT, [{ logs: [transfer(USDT, OTHER, ACCOUNT, 1n)] }], balances(held, held));
  assert.deepEqual([moved[0].unjudged, differsIn(moved[0])], ['another transaction of the block moved the token for the account', false]);
  const gone = [token(-4_990n * M, -5_000n * M)];
  await heldToBalance(gone, ACCOUNT, [], async () => { throw new Error('missing trie node'); });
  assert.deepEqual([gone[0].unjudged, differsIn(gone[0])], ["its balance across the block isn't served by the node any more", false]);
  // Amounts that agree are left alone.
  const same = [token(-5n, -5n)];
  await heldToBalance(same, ACCOUNT, [], async () => { throw new Error('not asked'); });
  assert.deepEqual(same.map(t => [t.balance, t.unjudged, differsIn(t)]), [[undefined, undefined, false]]);
  // Another account's token, which the preview shows too, is held to that account's balance: a Safe closing its
  // owner's Aave position (Ethereum, 2026-12-07) burned the owner's debt token, which logged 30,097.692743 and the
  // interest since the owner's last movement, 7.095162, beside it; the preview showed the 30,104.787905 held.
  const debt = 30_104_787_905n, asked: [string, string][] = [];
  const owners = [{ ...token(-30_097_692_743n, -debt), account: SAFE }, token(-4_990n * M, -5_000n * M)];
  await heldToBalance(owners, ACCOUNT, [], async (_t, when, holder) => { asked.push([when, holder]); return holder === SAFE ? (when === 'before' ? debt : 0n) : when === 'before' ? held : held - 5_000n * M; });
  assert.deepEqual(owners.map(t => [t.balance, differsIn(t)]), [[(-debt).toString(), false], [(-5_000n * M).toString(), false]]);
  assert.deepEqual(asked.map(([, holder]) => holder), [SAFE, SAFE, ACCOUNT, ACCOUNT]);
  // And what else in the block moved the token is looked for under that account: the previewed one's are still read.
  const others = [{ ...token(-30_097_692_743n, -debt), account: SAFE }, token(-4_990n * M, -5_000n * M)];
  await heldToBalance(others, ACCOUNT, [{ logs: [transfer(USDT, OTHER, SAFE, 1n)] }], async (_t, when) => (when === 'before' ? held : held - 5_000n * M));
  assert.deepEqual(others.map(t => [t.balance, t.unjudged]), [[undefined, 'another transaction of the block moved the token for the account'], [(-5_000n * M).toString(), undefined]]);
});

test("a run's first read of the chain's head waits out a node that refuses it, for two minutes", async () => {
  // Polygon's public node, 2026-12-08: HTTP 429 to the batch replays' first request, after the client's own retries.
  const node = (refusals: number) => { let asked = 0; const waits: number[] = [], said: string[] = []; return { waits, said, asked: () => asked, read: async () => { if (asked++ < refusals) throw new Error('eth_blockNumber: HTTP 429'); return '0x4f2a1c3'; }, options: { wait: async (ms: number) => { waits.push(ms); }, say: (line: string) => { said.push(line); } } }; };
  const once = node(0);
  assert.deepEqual([await firstHead(once.read, once.options), once.waits, once.said], [0x4f2a1c3, [], []]);
  const thrice = node(3);
  assert.deepEqual([await firstHead(thrice.read, thrice.options), thrice.waits], [0x4f2a1c3, [15_000, 15_000, 15_000]]);
  assert.match(thrice.said[0], /^the node didn't give its block number \(eth_blockNumber: HTTP 429\): asked again in 15 seconds$/);
  // Two minutes of it, nine requests in all, and the run ends on what the node said.
  const down = node(Infinity);
  await assert.rejects(firstHead(down.read, down.options), /eth_blockNumber: HTTP 429/);
  assert.deepEqual([down.asked(), down.waits.length, down.waits.reduce((a, b) => a + b, 0)], [9, 8, 120_000]);
  // An answer that is no block number is no head either (null and '' are 0 to Number: the chain's first block).
  for (const answer of [null, '', '0x', 'latest', {}, -1, 1.5]) await assert.rejects(firstHead(async () => answer, { ...once.options, forMs: 0 }), /^Error: the node gave no block number \(/);
  assert.deepEqual([await firstHead(async () => 83_010_755, once.options), await firstHead(async () => '0x0', once.options)], [83_010_755, 0]);
});

test('a run that could not look is not a pass: blocks unread, or more failed reads than transactions compared', () => {
  // The node answered for no block it was asked for.
  assert.match(couldNotLook({}, 0, { read: 0, unread: 40 })!, /none of the 40 blocks/);
  assert.equal(couldNotLook({}, 0, { read: 40, unread: 3 }), null);
  // A quiet chain: nothing found, or only transactions that aren't the harness's to judge.
  assert.equal(couldNotLook({}, 0, { read: 300, unread: 0 }), null);
  assert.equal(couldNotLook({ "calldata that isn't a batch's": 30, 'the account was used earlier in the same block': 12, 'not an account running delegated code': 50 }, 0, { read: 300, unread: 0 }), null);
  // Reads that failed: a few beside many compared pass, most of what was found does not.
  const failed = { "its block's receipts could not be read": 6, 'error: fetch failed': 5, 'its state is no longer served by the node': 2 };
  assert.equal(couldNotLook(failed, 80, { read: 300, unread: 0 }), null);
  assert.match(couldNotLook(failed, 4, { read: 300, unread: 0 })!, /13 transactions could not be looked at .* against 4 compared/);
  // The reasons the harnesses record when the node fails them, as they word them: a replay it can't serve
  // (src/replay.ts wraps every failed read so), state it no longer has. Forty of either with none compared passed.
  assert.match(couldNotLook({ 'not replayable (UNAVAILABLE)': 40 }, 0)!, /40 transactions could not be looked at/);
  assert.match(couldNotLook({ 'its state is no longer served by the node': 40 }, 0)!, /40 transactions/);
  assert.equal(couldNotLook({ 'not replayable (UNSUPPORTED)': 40, "not a Safe whose configuration reads (another contract's execTransaction)": 40 }, 0), null);
  // Most blocks unread, and nine reads failed against one compared.
  assert.match(couldNotLook({}, 5, { read: 1, unread: 99 })!, /99 of the 100 blocks asked for could not be read/);
  assert.equal(couldNotLook({}, 5, { read: 60, unread: 9 }), null);
  assert.match(couldNotLook({ 'error: fetch failed': 9 }, 1)!, /9 transactions .* against 1 compared/);
  assert.equal(couldNotLook({ 'error: fetch failed': 2 }, 0), null);
  // (Three or more, and more than were compared, isn't a quiet chain; nor are previews that weren't simulated a pass.)
  assert.match(couldNotLook({ 'error: fetch failed': 9 }, 0)!, /9 transactions/);
  assert.match(couldNotLook({ 'not simulated': 4 }, 0)!, /4 transactions could not be looked at/);
  assert.equal(couldNotLook({ 'not simulated': 4 }, 30), null);
  assert.match(couldNotLook({ 'a read of the Safe failed': 10 }, 0)!, /10 transactions/);
});

test('a balance that moved as the logs say leaves the difference standing, and only state the node no longer has excuses a token', async () => {
  type Row = Compared & { balance?: string; unjudged?: string };
  const M = 1_000_000n, held = 1_000_000n * M, row = (actual: bigint, simulated: bigint): Row => ({ token: USDT, actual: actual.toString(), simulated: simulated.toString() });
  // The logs and the balance both say 5,000 left; the preview, 4,999.5. Within a millionth of what is held, it passed.
  const off = [row(-5_000n * M, -4_999n * M - M / 2n)];
  await heldToBalance(off, ACCOUNT, [], async (_t, when) => (when === 'before' ? held : held - 5_000n * M));
  assert.deepEqual([off[0].balance, off[0].unjudged, differsIn(off[0])], [undefined, undefined, true]);
  // A balance three base units off its logs is no reason to take a preview half a token off both: the balance
  // is the one to hold the preview to only where it is nearer the preview than the logs are.
  const drift = [row(-5_000n * M, -4_999n * M - M / 2n)];
  await heldToBalance(drift, ACCOUNT, [], async (_t, when) => (when === 'before' ? held : held - 5_000n * M + 3n));
  assert.deepEqual([drift[0].balance, differsIn(drift[0])], [undefined, true]);
  // A token that doesn't answer balanceOf (a revert, or nothing to read) isn't one whose state is gone.
  for (const failure of ['execution reverted', 'Cannot convert 0x to a BigInt']) {
    const unanswered = [row(-5_000n * M, -4_000n * M)];
    await heldToBalance(unanswered, ACCOUNT, [], async () => { throw new Error(failure); });
    assert.deepEqual([unanswered[0].unjudged, differsIn(unanswered[0])], [undefined, true], failure);
  }
  // State the node no longer has is.
  for (const failure of ['missing trie node 5f3a (path ) state 0x12 is not available', 'header not found', 'state at block #123 is pruned', 'historical state not available', 'No state available for block 0x12']) {
    assert.equal(stateGone(new Error(failure)), true, failure);
    const gone = [row(-5_000n * M, -4_000n * M)];
    await heldToBalance(gone, ACCOUNT, [], async () => { throw new Error(failure); });
    assert.deepEqual([typeof gone[0].unjudged, differsIn(gone[0])], ['string', false], failure);
  }
  assert.equal(stateGone(new Error('execution reverted: ERC20: no such function')), false);
});

test("Where a run's events first part from a receipt's: the event, whose it is, and the words that differ", () => {
  // A swap as mined and as previewed: the pool's event carries another amount out, and the transfers after it follow.
  const ENTRY_POINT = '0x0000000071727de22e5e9d8baf0edac6f37da032', POOL = '0x28e2ea090877bf75740558f6bfb36a5ffee9e9df', SWAP = `0x40e9cecb${'00'.repeat(28)}`;
  const swap = (out: bigint, fee: bigint): Log => ({ address: POOL, topics: [SWAP, word(ACCOUNT)], data: `0x${[400n, out, 7n, fee].map(v => v.toString(16).padStart(64, '0')).join('')}` });
  const own = (gas: bigint): Log => ({ address: ENTRY_POINT, topics: [`0x49628fd1${'00'.repeat(28)}`], data: amount(gas) });
  const receipt = [own(1n), transfer(USDT, ACCOUNT, POOL, 400n), swap(399_779n, 95n), transfer(WETH, POOL, ACCOUNT, 399_779n), own(541_765n)];
  const run = [transfer(USDT, ACCOUNT, POOL, 400n), swap(399_912n, 77n), transfer(WETH, POOL, ACCOUNT, 399_912n), own(552_333n)];
  // The EntryPoint's own events are left out of both (their gas is never the same, and a simulation logs fewer).
  assert.equal(firstDifference(receipt, run, ENTRY_POINT), `event 2 of 3 (${POOL} 0x40e9cecb): word 2 is 399779 in the receipt and 399912 in the run; word 4 is 95 in the receipt and 77 in the run`);
  assert.equal(firstDifference(receipt, receipt.slice(1), ENTRY_POINT), undefined);
  // Another contract's event, one side stopping short, and indexed values that differ.
  assert.equal(firstDifference(receipt, [transfer(WETH, ACCOUNT, POOL, 400n)], ENTRY_POINT), `event 1: ${USDT} 0xddf252ad in the receipt, ${WETH} 0xddf252ad in the run`);
  assert.equal(firstDifference(receipt, receipt.slice(0, 3), ENTRY_POINT), `event 3: only the receipt has it (${WETH} 0xddf252ad); the receipt has 3 events, the run 2`);
  assert.equal(firstDifference(receipt, [transfer(USDT, ACCOUNT, SAFE, 400n)], ENTRY_POINT), `event 1 (${USDT} 0xddf252ad): its indexed values differ`);
  // A word too large for an amount is shown in hex.
  assert.match(firstDifference([{ address: POOL, topics: [SWAP], data: `0x${'ff'.repeat(32)}` }], [{ address: POOL, topics: [SWAP], data: amount(1n) }], ENTRY_POINT) ?? '', /word 1 is 0xf{64} in the receipt and 1 in the run$/);
});

test('A replay a second late whose preview has what the mined operation has there, not what the receipt has, is the second’s', () => {
  // BNB Chain, 2026-12-03: a swap with no minimum, 0.09% over its receipt in the token bought.
  const TOKEN = '0xa184d5ad47c9e756117c6590371bee0d0d477777', OTHER = '0x55d398326f99059ff775485246999027b3197955';
  const diffs: Compared[] = [{ token: TOKEN, actual: '52526888147565958192', simulated: '52573989273220009592' }];
  const moved = (...of: [string, bigint][]) => new Map(of);
  // The mined operation, run where the preview ran, bought what the preview shows.
  assert.equal(lateAsMined(diffs, moved([TOKEN, 52573989273220009592n])), true);
  assert.equal(lateAsMined([{ ...diffs[0], token: TOKEN.toUpperCase().replace('0X', '0x') }], moved([TOKEN, 52573989273220009592n])), true);
  // It bought what the receipt says, or something else again: the preview's difference is its own.
  assert.equal(lateAsMined(diffs, moved([TOKEN, 52526888147565958192n])), false);
  assert.equal(lateAsMined(diffs, moved([TOKEN, 52573989273220009591n])), false);
  assert.equal(lateAsMined(diffs, moved()), false);
  // Every token that differs has to be so: one of two isn't enough.
  const two: Compared[] = [...diffs, { token: OTHER, actual: '-1000', simulated: '-1003' }];
  assert.equal(lateAsMined(two, moved([TOKEN, 52573989273220009592n], [OTHER, -1003n])), true);
  assert.equal(lateAsMined(two, moved([TOKEN, 52573989273220009592n], [OTHER, -1000n])), false);
  // A token of another account's (its events aren't read for the run), no run made, or nothing differing: not said.
  assert.equal(lateAsMined([{ ...diffs[0], account: '0x00000000000000000000000000000000000000aa' }], moved([TOKEN, 52573989273220009592n])), false);
  assert.equal(lateAsMined(diffs, undefined), false);
  assert.equal(lateAsMined([], moved([TOKEN, 52573989273220009592n])), false);
});

test('A preview that differs as the mined operation does under its stand-ins: the earlier transactions’ doing, or the operation’s own', () => {
  const TOKEN = '0x55d398326f99059ff775485246999027b3197955';
  const diffs: Compared[] = [{ token: TOKEN, actual: '-1000', simulated: '-1003' }];
  const moved = (amount: bigint) => new Map([[TOKEN, amount]]);
  // The pattern: with the stand-ins in the block the preview's amount, without them the receipt's. Anything else isn't it.
  assert.equal(standInsEffect(diffs, moved(-1000n), moved(-1003n)), 'untold');
  assert.equal(standInsEffect(diffs, moved(-1000n), moved(-1001n)), null);
  assert.equal(standInsEffect(diffs, moved(-999n), moved(-1003n)), null);
  assert.equal(standInsEffect(diffs, undefined, moved(-1003n)), null);
  assert.equal(standInsEffect([], moved(-1000n), moved(-1003n)), null);
  // Alone, with none of the block's earlier transactions, the stand-ins change nothing it moves: they changed what
  // came before it (the replay's artefact).
  assert.equal(standInsEffect(diffs, moved(-1000n), moved(-1003n), { plain: moved(-990n), under: moved(-990n) }), 'earlier');
  // Alone too, it moves otherwise with them: the stand-ins change the operation itself, which a wallet's preview has.
  assert.equal(standInsEffect(diffs, moved(-1000n), moved(-1003n), { plain: moved(-990n), under: moved(-993n) }), 'own');
  // It doesn't run alone (one of the two runs has nothing to show): untold.
  assert.equal(standInsEffect(diffs, moved(-1000n), moved(-1003n), { plain: moved(-990n) }), 'untold');
  // A token it doesn't move at all in a run counts as none.
  assert.equal(standInsEffect([{ token: TOKEN, actual: '0', simulated: '5' }], new Map(), moved(5n), { plain: new Map(), under: new Map() }), 'earlier');
});

test('A preview that differs from its receipt as the mined transaction does, run where the preview ran, is the replay’s doing: reported, not judged', async () => {
  // BNB Chain, 2026-12-01: a Safe's swap of 30 USDT was previewed as bringing 303.6635 of a token a second after
  // its block and 304.0808 at the block's own time, where its receipt has 303.6544. The mined transaction itself,
  // run the same two ways, brought the same two amounts: transactions before it, run again, hadn't left the pool
  // as the swap found it. The preview said what the SafeTx does on the state it was given.
  const TOKEN = '0x5bfdaa3f7c28b9994b56135403bf1acea02595b0', receipt = 303654386029155426069n, previewed = 304080844267877831419n;
  const tokens: Compared[] = [{ token: USDT, actual: '-30000000000000000000', simulated: '-30000000000000000000' }, { token: TOKEN, actual: receipt.toString(), simulated: previewed.toString() }];
  const mined = (got: bigint): Log[] => [transfer(USDT, SAFE, OTHER, 30_000_000_000_000_000_000n), transfer(TOKEN, OTHER, SAFE, got)];
  assert.equal(await controlAgrees(tokens, mined(previewed), SAFE, isToken), true);
  // Within a share token's rounding of the preview's is the preview's; the receipt's amount, or any other, is not:
  // then the mined transaction ran as it did on the chain and the preview is what differs.
  assert.equal(await controlAgrees(tokens, mined(previewed + 2n), SAFE, isToken), true);
  assert.equal(await controlAgrees(tokens, mined(receipt), SAFE, isToken), false);
  assert.equal(await controlAgrees(tokens, mined(previewed + 3n), SAFE, isToken), false);
  // Every token that differs has to be the mined run's, and a token it didn't move isn't.
  const two: Compared[] = [...tokens, { token: WETH, actual: '5', simulated: '9' }];
  assert.equal(await controlAgrees(two, mined(previewed), SAFE, isToken), false);
  assert.equal(await controlAgrees(two, [...mined(previewed), transfer(WETH, OTHER, SAFE, 9n)], SAFE, isToken), true);
  // Nothing differing is nothing for the mined run to explain; a token already put down to something else
  // (its balance, state the node no longer has) isn't asked of it; another account's is counted as that account's.
  assert.equal(await controlAgrees([tokens[0]], mined(previewed), SAFE, isToken), false);
  assert.equal(await controlAgrees([tokens[0], { ...tokens[1], unjudged: 'its state is gone' }], mined(receipt), SAFE, isToken), false);
  assert.equal(await controlAgrees([{ ...tokens[1], account: SAFE }], mined(previewed), ACCOUNT, isToken), true);
  assert.equal(await controlAgrees([{ ...tokens[1], account: SAFE }], [transfer(TOKEN, OTHER, ACCOUNT, previewed)], ACCOUNT, isToken), false);

  // The summary says which run was judged and what wasn't: previews a second after their block that were then made
  // at the block's own time, and each transaction whose own replay has the preview's difference.
  const H1 = `0x${'11'.repeat(32)}`, H2 = `0x${'22'.repeat(32)}`, H3 = `0x${'33'.repeat(32)}`;
  assert.deepEqual(replayLines([{ hash: H1 }]), []);
  const lines = replayLines([{ hash: H1, late: { differed: ['tokens'], ownTime: true } }, { hash: H2, late: { differed: ['tokens'], ownTime: false }, control: { agrees: ['tokens'] } }, { hash: H3, control: { agrees: ['outcome', 'native'] } }]);
  assert.equal(lines.length, 4);
  assert.match(lines[0], /previewed a second after their block .* not as the receipt so: 2, of which previewed again at the block's own time, on its second's earlier blocks, and judged on that: 1$/);
  assert.match(lines[1], /^  not judged: 2 whose mined transaction, run where the preview ran, comes out as the preview and not as its receipt/);
  assert.deepEqual(lines.slice(2), [`    ${H2}: tokens`, `    ${H3}: outcome and native`]);
  assert.equal(tally(['a read failed', 'no simulation', 'a read failed']), '2 "a read failed", 1 "no simulation"');
  assert.equal(tally([]), '');
});

test("A paymaster's fee is its charge where the token logs the allowance left, between the transfer and the paymaster's event", () => {
  // Polygon, 2026-12-05 (0xb97d1675…15cf, the operation's part of its receipt from its calls on): a ZeroDev passkey
  // account sends 43,820,862 USDT base units through a router and pays Pimlico's singleton paymaster 26,072, sent to
  // the paymaster's treasury. Polygon's USDT logs an Approval for what a transferFrom leaves of the allowance, so the
  // paymaster's UserOperationSponsored isn't the event after the fee's transfer. The fee was then taken for the
  // smallest transfer out, not the paymaster's charge, and held to 1% where the gas wasn't judged at all (the
  // preview had said it didn't know the account's passkey verifier, and was 36.1% short in gas and in the fee).
  const POL_USDT = '0xc2132d05d31c914a87c6611c10748aeb04b58e8f', PAYMASTER = '0x777777777777aec03fd955926dbf81597e66834c', TREASURY = '0xd8baa107006c93a030d1455a2ef43261b384f21c';
  const SENDER = '0x1bfd082cbfd273af76f4a5d15d727a9c60c64168', ROUTER = '0x4cd00e387622c35bddb9b4c962c136462338bc31', EP = '0x0000000071727de22e5e9d8baf0edac6f37da032';
  const APPROVAL = '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925';
  const approval = (token: string, owner: string, spender: string, v: bigint): Log => ({ address: token, topics: [APPROVAL, word(owner), word(spender)], data: amount(v) });
  // (The paymaster's and the router's events with their topics cut to four bytes: only who logged them is read.)
  const sponsored: Log = { address: PAYMASTER, topics: [`0x7a270f29${'0'.repeat(56)}`, word(SENDER)], data: '0x' };
  const userOperationEvent: Log = { address: EP, topics: ['0x49628fd1471006c1482da88028e9ce4dbb080b815c9b0344d39e5a8e6ec1419f', word(SENDER), word(SENDER), word(PAYMASTER)], data: '0x' };
  const mined = [
    approval(POL_USDT, SENDER, PAYMASTER, 100_000_000n),
    approval(POL_USDT, SENDER, ROUTER, (1n << 256n) - 1n),
    transfer(POL_USDT, SENDER, ROUTER, 43_820_862n),
    approval(POL_USDT, SENDER, ROUTER, (1n << 256n) - 1n - 43_820_862n),
    { address: ROUTER, topics: [`0x49fed1d0${'0'.repeat(56)}`], data: '0x' },
    transfer(POL_USDT, SENDER, TREASURY, 26_072n),
    approval(POL_USDT, SENDER, PAYMASTER, 99_973_928n),
    sponsored,
    userOperationEvent,
  ];
  const fee = (logs: Log[], paymaster: string | null = PAYMASTER) => { const f = feesIn(logs, SENDER, paymaster); return [[...f.fees], [...f.charged]]; };
  assert.deepEqual(fee(mined), [[[POL_USDT, 26_072n]], [POL_USDT]]);
  // (What that allows: 1.3 times the gas's 36.102%, of the charge. The fee was 9,405 short.)
  assert.ok(9_405n * 100n <= 26_072n * 48n && 9_405n * 100n > 26_072n);
  // The same from a token that logs none (as most do), and sent to the paymaster itself.
  assert.deepEqual(fee(mined.filter((_, i) => i !== 6)), [[[POL_USDT, 26_072n]], [POL_USDT]]);
  assert.deepEqual(fee([transfer(POL_USDT, SENDER, ROUTER, 43_820_862n), transfer(POL_USDT, SENDER, PAYMASTER, 26_072n), userOperationEvent]), [[[POL_USDT, 26_072n]], [POL_USDT]]);
  // Checksummed addresses, as a caller may have them.
  assert.deepEqual(fee(mined, '0x777777777777AeC03fd955926DbF81597e66834C'), [[[POL_USDT, 26_072n]], [POL_USDT]]);
  // Only that token's Approval for the account and the paymaster is passed over: another spender's, another
  // token's or another owner's between the two leaves the transfer as any other, the smallest out.
  for (const between of [approval(POL_USDT, SENDER, ROUTER, 1n), approval(USDT, SENDER, PAYMASTER, 1n), approval(POL_USDT, OTHER, PAYMASTER, 1n), transfer(POL_USDT, OTHER, TREASURY, 1n)]) {
    assert.deepEqual(fee([...mined.slice(0, 6), between, sponsored, userOperationEvent]), [[[POL_USDT, 26_072n]], []]);
  }
  // No paymaster, or one that takes nothing in a token: the smallest transfer out, which is not a charge.
  assert.deepEqual(fee(mined, null), [[[POL_USDT, 26_072n]], []]);
  assert.deepEqual(fee(mined.slice(0, 5)), [[[POL_USDT, 43_820_862n]], []]);
  // Two charges of a token add up (a prefund, then the rest), a transfer of nothing is no fee, and what another
  // account sends isn't the operation's.
  assert.deepEqual(fee([transfer(POL_USDT, SENDER, PAYMASTER, 20_000n), transfer(POL_USDT, SENDER, ROUTER, 5n), transfer(POL_USDT, SENDER, ROUTER, 0n), transfer(POL_USDT, OTHER, PAYMASTER, 7n), ...mined.slice(5)]), [[[POL_USDT, 46_072n]], [POL_USDT]]);
});

test("A BNB Chain block in its parent's second runs a second later, on the node and in the local EVM alike", () => {
  // BNB Chain's node refuses a simulated block that isn't later than its parent, and its blocks come several a
  // second. The node's run had the later time, the local EVM's block the block's own: the state after the block's
  // earlier transactions, which the local EVM asks of the node in a block of its header, was then refused ("block
  // timestamps must be in order"), and its run wasn't had (2026-12-08: 198 of the 403 runs asked of it).
  const MINER = '0x00000000000000000000000000000000000000c1', block = { number: '0x83cd2d5', timestamp: '0x6b05a693', miner: MINER, gasLimit: '0x5f5e100', baseFeePerGas: '0x0', difficulty: '0x2', mixHash: `0x${'00'.repeat(30)}02ee` };
  const own = headerOf(56, block), same = replayedBlock(56, block, 0x6b05a693n), later = replayedBlock(56, block, 0x6b05a692n);
  // In its parent's second: one second on, in the header the local EVM runs and in what the node is given for it
  // (by the harness, `time`; by the local EVM, nodeOverrides of that header), with no milliseconds, as the node has none.
  assert.deepEqual([same.late, same.time, same.header.timestamp, nodeOverrides(same.header).time, same.header.milliseconds, same.header.ownMilliseconds], [true, '0x6b05a694', 0x6b05a694n, '0x6b05a694', 0n, 750n]);
  assert.deepEqual({ ...same.header, timestamp: own.timestamp, milliseconds: own.milliseconds, ownMilliseconds: undefined }, { ...own, ownMilliseconds: undefined }, 'nothing else of the header moves');
  // A second after its parent, or more: as it was.
  assert.deepEqual([later.late, later.time, later.header], [false, '0x6b05a693', own]);
  // A chain whose node takes its parent's second (Base, Arbitrum One) isn't asked its parent's time, and runs as it was.
  for (const chain of [8453, 42161, 1]) assert.deepEqual([replayedBlock(chain, block).late, replayedBlock(chain, block).time, replayedBlock(chain, block).header], [false, '0x6b05a693', headerOf(chain, block)]);
});
