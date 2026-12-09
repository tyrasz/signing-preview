// Stand-ins in the layout of accounts that rejected the plain one (src/erc4337-sim.ts): Bleap's first cosigning
// module (CosigningModuleV1) on Kernel v3 accounts its FactoryStaker deploys, Send's passkey account, and session keys'
// operations through Rhinestone's SmartSession. Whole operations run by the fork simulator on test/evm-chain.ts (in a
// file of its own: the fork simulator keeps the code it reads at an address for the process, and these tests put mocks
// at Send's implementation and SmartSession's addresses).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { concatHex, decodeAbiParameters, decodeFunctionData, encodeAbiParameters, encodeFunctionData, getAddress, hashTypedData, keccak256, numberToHex, parseAbi, sha256, stringToHex, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { previewRequest } from '../src/preview.ts';
import { StaticTokenRegistry } from '../src/chains.ts';
import { RpcSimulator } from '../src/simulation.ts';
import { JsonRpcClient } from '../src/rpc.ts';
import { ForkSimulator } from '../src/fork-simulator.ts';
import { ENTRY_POINT_SIMULATIONS_V07 } from '../src/entrypoint-simulations.ts';
import { readOperation, userOpHash } from '../src/userop-hash.ts';
import { cosigningOwner, kernelEnableStub, P256_STUB, SEND_IMPLEMENTATION, sendStandIn, simulateOperation, smartSessionOf, STUB_COSIGNATURE, STUB_SIGNATURE, stubSignature, type KernelEnable } from '../src/erc4337-sim.ts';
import type { Dependencies, Preview, SimulationRequest } from '../src/types.ts';
import { NOW } from './helpers.ts';
import { compiled, testChain } from './evm-chain.ts';

const EP = '0x0000000071727de22e5e9d8baf0edac6f37da032';
const KEY = privateKeyToAccount('0x7777777777777777777777777777777777777777777777777777777777777777').address.toLowerCase();
const BOB = '0xb0b0000000000000000000000000000000000002';
const URL_ = 'http://hyperevm.invalid';
const E = 10n ** 18n;
const V1 = '0x61576d9ef23514bfe6f080e22ccfff473cf11a1a', BLEAP_COSIGNER = '0x9162521efc719578b3e238b153df04ad248c0569';

const chain = await testChain();
const usdc = await chain.deploy('Token', 'string,uint8', ['USDC', 6]);
await chain.putCode(EP, ENTRY_POINT_SIMULATIONS_V07 as Hex);
const A = parseAbi(['function mint(address,uint256)', 'function transfer(address,uint256)', 'function execute(address,uint256,bytes)']);
const call = (fn: string, args: unknown[]) => encodeFunctionData({ abi: A, functionName: fn, args } as never);
const deps: Dependencies = {
  tokens: new StaticTokenRegistry({ 999: [{ address: usdc, symbol: 'USDC', decimals: 6, name: 'USD Coin' }] }),
  rpc: new JsonRpcClient({ 999: URL_ }, { fetchImpl: chain.fetchImpl }),
  simulator: new RpcSimulator({ 999: URL_ }, { fetchImpl: chain.fetchImpl, fork: new ForkSimulator({ 999: URL_ }, { fetchImpl: chain.fetchImpl }) }),
};
const sendUsdc = call('execute', [usdc, 0n, call('transfer', [BOB, 50_000_000n])]);
const operation = (m: Record<string, unknown>) => ({ nonce: '0x0', callData: sendUsdc, callGasLimit: '0x30d40', verificationGasLimit: '0x30d40', preVerificationGas: '0xc350', maxFeePerGas: '0x77359400', maxPriorityFeePerGas: '0x3b9aca00', ...m });
const preview = (op: Record<string, unknown>, signer: string, d = deps): Promise<Preview> =>
  previewRequest({ method: 'personal_sign', params: [userOpHash(readOperation(op, '0.7')!, EP, 999, '0.7'), signer] }, { now: NOW, chainId: 999, userOperation: { entryPoint: EP, operation: op } }, d);
/** A run in which every 32 random bytes drawn begin with `first`: a stand-in signature's first byte, chosen. */
const drawing = async <T>(first: number, run: () => Promise<T>): Promise<T> => {
  const real = globalThis.crypto.getRandomValues.bind(globalThis.crypto);
  Object.defineProperty(globalThis.crypto, 'getRandomValues', { configurable: true, value: <A extends ArrayBufferView>(a: A): A => { real(a as never); if (a instanceof Uint8Array && a.length === 32) a[0] = first; return a; } });
  try { return await run(); } finally { delete (globalThis.crypto as { getRandomValues?: unknown }).getRandomValues; }
};
const usdcChange = (p: Preview) => p.assetChanges.filter(c => c.symbol === 'USDC').map(c => `${c.direction} ${c.amount}`);
const wholeNote = (p: Preview) => p.decoding.notes.find(n => /whole operation was simulated/.test(n)) ?? p.decoding.notes.join(' | ');
const funded = async (account: string) => { await chain.exec(usdc, call('mint', [account, 100_000_000n])); await chain.setBalance(account, E); };

test('Bleap’s cosigning modules: the owner in either’s install data, V1’s its 20 bytes, V2’s abi-encoded', () => {
  assert.equal(cosigningOwner('0x263255d53d33426a01d9e5dd761baa06f95555ce'), '0x263255d53d33426a01d9e5dd761baa06f95555ce');
  assert.equal(cosigningOwner(encodeAbiParameters([{ type: 'address' }], ['0x263255D53D33426A01d9E5DD761BAa06f95555CE'])), '0x263255d53d33426a01d9e5dd761baa06f95555ce');
  for (const data of ['0x', `0x${'00'.repeat(20)}`, `0x${'ff'.repeat(32)}`, `0x${'12'.repeat(21)}`] as Hex[]) assert.equal(cosigningOwner(data), undefined, data);
});

// A Kernel v3 account deployed through ZeroDev's FactoryStaker with Bleap's CosigningModuleV1 as its root permission:
// the initCode of an operation on Arbitrum One (0x933f…3c40), whose owner (the install data) and Bleap's cosigner
// signed it, each over the operation's hash as a message.
const BLEAP_INIT = '0xd703aae79538628d27099b8c4f621be4ccd142d5c5265d5d000000000000000000000000aac5d4240af87249b3f71bc8e4a2cae074a3e4190000000000000000000000000000000000000000000000000000000000000060000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000001c43c3b752b02ac0dfb91000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000a0000000000000000000000000000000000000000000000000000000000000018000000000000000000000000000000000000000000000000000000000000001a000000000000000000000000000000000000000000000000000000000000000c0000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000002a000061576d9ef23514bfe6f080e22ccfff473cf11a1a263255d53d33426a01d9e5dd761baa06f95555ce000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000' as Hex;
const BLEAP_OWNER = '0x263255d53d33426a01d9e5dd761baa06f95555ce';

test('A Kernel v3 being deployed with Bleap’s CosigningModuleV1 as its root: 0xff, the owner’s stand-in and the cosigner’s; asked by anyone else, the preview names the owner', async () => {
  const OP = '(address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature)';
  const HANDLE = parseAbi([`function simulateHandleOp(${OP} op, address target, bytes targetCallData)`]);
  // A node that answers the module's cosigner(), the operation's hash and the latest block; and a simulator that keeps
  // what it was asked to run and answers as the EntryPoint does a validation that reverts (AA23).
  const tried: SimulationRequest[] = [];
  const word = (a: string) => `0x${a.slice(2).padStart(64, '0')}`;
  const node = { has: () => true, call: async (_c: number, method: string, params: unknown[]) => {
    if (method === 'eth_getBlockByNumber') return { number: '0x10', baseFeePerGas: '0x1' };
    if (method === 'eth_maxPriorityFeePerGas') return '0x0';
    if (method === 'eth_call') {
      const { to, data } = params[0] as { to: string; data: string };
      if (to === V1 && data === '0x681232ad') return word(BLEAP_COSIGNER); // cosigner()
      if (to === EP) return `0x${'4a'.repeat(32)}`; // getUserOpHash
    }
    throw new Error(`unexpected ${method}`);
  } };
  const failed = concatHex(['0x220266b6', encodeAbiParameters([{ type: 'uint256' }, { type: 'string' }], [0n, 'AA23 reverted'])]);
  const simulator = { simulate: async (q: SimulationRequest) => { tried.push(q); return { status: 'reverted' as const, returnData: failed, transfers: [] }; } };
  const sender = '0x1562fcfc045e2265a43cf45887726096c6c8581c';
  const op = { chainId: 42161, entryPoint: EP, sender, nonce: BigInt(`0x0000ac0dfb91${'00'.repeat(16)}5c2b${'00'.repeat(8)}`), initCode: BLEAP_INIT, callData: '0x' as Hex,
    callGasLimit: 100_000n, verificationGasLimit: 400_000n, preVerificationGas: 50_000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 0n, paymasterAndData: '0x' as Hex };
  const signatureOf = (q: SimulationRequest) => (decodeFunctionData({ abi: HANDLE, data: q.data as Hex }).args[0] as { signature: Hex }).signature;
  const asOwner = await simulateOperation({ ...op, signer: BLEAP_OWNER }, { rpc: node, simulator, writtenStandIns: true } as never);
  assert.equal(signatureOf(tried[0]), concatHex(['0xff', STUB_SIGNATURE, STUB_COSIGNATURE]));
  // ecrecover's stand-in recovers the cosigner's stand-in as Bleap's cosigner (and the owner's as the signer).
  const recover = String(tried[0].stateOverrides?.['0x0000000000000000000000000000000000000001']?.code);
  assert.ok(recover.includes(BLEAP_COSIGNER.slice(2)) && recover.includes(BLEAP_OWNER.slice(2)) && recover.includes(STUB_COSIGNATURE.slice(2, 66)));
  assert.equal(asOwner?.why, undefined);
  tried.length = 0;
  const asBob = await simulateOperation({ ...op, signer: BOB }, { rpc: node, simulator, writtenStandIns: true } as never);
  assert.equal(signatureOf(tried[0]), concatHex(['0xff', STUB_SIGNATURE, STUB_COSIGNATURE]));
  assert.match(asBob?.why ?? '', new RegExp(`Bleap's cosigning module \\(0x6157…1a1a\\) takes the signature of the owner it records for the account, ${BLEAP_OWNER}`));
});

test('Kernel’s enable mode installing a CosigningModuleV1 permission: the key from its 20-byte install data, and the cosigner, after the policies’ parts', async () => {
  const ACCOUNT = '0xacc0000000000000000000000000000000000acc', KERNEL_V31 = '0xbac849bb641841b44e965fb01a4bf5f074f84b4d', VALIDATOR = '0x845adb2c711129d4f3966735ed98a9f09fc4ce57';
  const OWNER = '0x0000000000000000000000000000000000000a11';
  const word = (v: string) => `0x${v.replace(/^0x/, '').padStart(64, '0')}`;
  const rpc = { has: () => true, call: async (_c: number, method: string, params: unknown[]) => {
    const { to, data } = params[0] as { to: string; data: string };
    if (method !== 'eth_call') throw new Error(method);
    if (data.startsWith('0xf1f7f0f9')) return `0x01${VALIDATOR.slice(2)}${'00'.repeat(11)}`; // rootValidator()
    if (data.startsWith('0xadb610a3')) return word('2'); // currentNonce()
    if (data.startsWith('0x20709efc')) return word(OWNER); // ecdsaValidatorStorage(account)
    if (to === V1 && data === '0x681232ad') return word(BLEAP_COSIGNER); // cosigner()
    throw new Error(`unexpected ${data.slice(0, 10)}`);
  } };
  const policy = concatHex(['0x00', '0x0000000000000002', '0xabcd']);
  const validatorData = encodeAbiParameters([{ type: 'bytes[]' }], [[concatHex(['0x0000', V1, KEY as Hex])]]);
  const e: KernelEnable = { replayable: false, hook: `0x${'00'.repeat(20)}`, validatorData, hookData: '0x', selectorData: '0xe9ae5c53', enableSig: STUB_SIGNATURE, userOpSig: concatHex([policy, '0xff', STUB_SIGNATURE, STUB_SIGNATURE]) };
  const context = { deps: { rpc }, chainId: 8453, sender: ACCOUNT, signer: KEY, nonce: BigInt(`0x01024e48b87d${'00'.repeat(26)}`), runs: KERNEL_V31, hash: async () => `0x${'4a'.repeat(32)}` as Hex, replayableHash: () => undefined } as never;
  const [stub] = await kernelEnableStub(context, e);
  assert.ok(stub?.enable, 'a stand-in is made');
  assert.deepEqual(stub.cosigners!.map(c => [c.signature, c.signer]), [[stubSignature(6), OWNER], [stubSignature(3), KEY], [stubSignature(14), BLEAP_COSIGNER]]);
  assert.ok(stub.signature.toLowerCase().includes(concatHex([policy, '0xff', stubSignature(3), stubSignature(14)]).slice(2)));
});

test('Send’s account: version 1, validUntil, the key’s slot and its WebAuthn assertion, laid out as its app’s own', () => {
  // An operation's real signature on Base (0xf6f1…a2bf), key slot 0.
  const real = '0x0100006af9771400000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000000c000000000000000000000000000000000000000000000000000000000000001200000000000000000000000000000000000000000000000000000000000000017000000000000000000000000000000000000000000000000000000000000000175777295ae6b628b1f7368d67742e4feeabf184f18139d553e3425268eb599e21ed47d429fd2039b61c29f46c5b691f251730ea8b0e34ab48ba7a06c700067a3000000000000000000000000000000000000000000000000000000000000002524cc9f9995c0d360cc08f23cfca3d1c8020687f1047d78064a0783ad6ea3f0221d00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000008a7b2274797065223a22776562617574686e2e676574222c226368616c6c656e6765223a224151414161766c3346446a713454374b5049636255306b7150357a7576514f524b4f69493045754f5a557a4f66304d6362397373222c226f726967696e223a2268747470733a2f2f73656e642e617070222c2263726f73734f726967696e223a66616c73657d00000000000000000000000000000000000000000000' as Hex;
  const SIG = [{ type: 'tuple', components: [{ name: 'authenticatorData', type: 'bytes' }, { name: 'clientDataJSON', type: 'string' }, { name: 'challengeLocation', type: 'uint256' }, { name: 'responseTypeLocation', type: 'uint256' }, { name: 'r', type: 'uint256' }, { name: 's', type: 'uint256' }] }] as const;
  const hash = `0x${'38'.repeat(32)}` as Hex, until = 0x6af97714n;
  const stand = sendStandIn(hash, 0, until);
  assert.equal(stand.length, real.length, 'the same length: its checks walk the same bytes');
  assert.equal(stand.slice(0, 18), real.slice(0, 18), 'version, validUntil and slot');
  const [mine] = decodeAbiParameters(SIG, `0x${stand.slice(18)}`), [theirs] = decodeAbiParameters(SIG, `0x${real.slice(18)}`);
  assert.equal(mine.authenticatorData, theirs.authenticatorData);
  assert.equal(mine.authenticatorData, concatHex([sha256(stringToHex('send.app')), '0x1d', '0x00000000']));
  assert.deepEqual([mine.challengeLocation, mine.responseTypeLocation], [theirs.challengeLocation, theirs.responseTypeLocation]);
  const client = JSON.parse(mine.clientDataJSON);
  assert.deepEqual(Object.keys(client), Object.keys(JSON.parse(theirs.clientDataJSON)));
  assert.equal(`0x${Buffer.from(client.challenge, 'base64url').toString('hex')}`, concatHex(['0x01', numberToHex(until, { size: 6 }), hash]));
  assert.deepEqual([mine.r, mine.s], [BigInt(P256_STUB.r), BigInt(P256_STUB.s)]);
  assert.equal(sendStandIn(hash, 3, until).slice(16, 18), '03');
});

test('A Send account’s operation runs whole: the stand-in’s assertion passes the WebAuthn checks, through the P256 precompile’s stand-in', async () => {
  // Send's implementation address runs SendLike (its validation, Daimo's WebAuthn checks), behind an ERC-1967 proxy.
  await chain.putCode(SEND_IMPLEMENTATION, `0x${compiled('SendLike').evm.deployedBytecode.object}`);
  const send = await chain.deploy('Proxy1967', 'address', [SEND_IMPLEMENTATION]);
  await chain.exec(send, encodeFunctionData({ abi: parseAbi(['function init(address,uint8,bytes32,bytes32)']), functionName: 'init', args: [EP, 0, `0x${'65'.repeat(32)}`, `0x${'4a'.repeat(32)}`] }));
  await funded(send);
  // The account itself is asked to sign: a passkey wallet's way.
  const p = await preview(operation({ sender: send }), send);
  assert.match(wholeNote(p), /a passkey's assertion over the operation's hash/);
  assert.doesNotMatch(wholeNote(p), /doesn't accept/);
  assert.deepEqual(usdcChange(p), ['out 50']);
  // Asked by an Ethereum key, which isn't one of its keys: the plain stand-in, which the account refuses, and the note
  // says who signs (not a passkey's assertion validating for any signer).
  // (The stand-in's numbers are each run's own, random, and this account reads a signature's first byte as its
  // version: 1 is an assertion's, whose decoding a key's signature then fails. One draw in 256 begins so, as a
  // signature of the key's own would as often, and this test failed in CI on it once, 2026-12-09. Each case is
  // asked for here: a first byte that isn't 1, and one that is.)
  const q = await drawing(0x7f, () => preview(operation({ sender: send }), BOB));
  assert.match(wholeNote(q), /ecrecover attributes it to the signer, but the account doesn't accept it as theirs \(Send's account is signed by its passkeys \(a passkey wallet signs as the account itself\), and the signer asked isn't the account\)/);
  assert.deepEqual(usdcChange(q), ['out 50']);
  // Beginning with the 1: the account's validation reverts on what it takes for an assertion. The preview says the
  // same of who signs, and shows what the calls do.
  const one = await drawing(1, () => preview(operation({ sender: send }), BOB));
  assert.match(one.decoding.notes.join(' | '), /The account's validation reverts on a stand-in for the signature \(AA23 reverted\): Send's account is signed by its passkeys \(a passkey wallet signs as the account itself\), and the signer asked isn't the account, so only its calls were simulated\./);
  assert.deepEqual(usdcChange(one), ['out 50']);
  assert.equal(typeof globalThis.crypto.getRandomValues, 'function');
});

test('The SmartSession module an operation’s nonce names, whatever the account puts around it', () => {
  const SS = '0x00000000002b0ecfbd0496ee71e01257da0e37de', OLD = '0x00000000008bdaba73cd9815d79069c247eb4bda';
  assert.equal(smartSessionOf(BigInt(SS) << 96n | 0x3bn), SS); // Safe7579: the top 20 bytes
  assert.equal(smartSessionOf(0xc2f1fd0000000000008bdaba73cd9815d79069c247eb4bda0000000000000000n), OLD); // Biconomy Nexus (Base): after a key of its own
  // Nexus's key starts with 3 bytes of its own, which MEE varies, the first of them 0x01 too (Base, 0x0fb9…d93f): not
  // Kernel's enable mode, which names the module in its validator slot (after its mode and type bytes) to install it.
  assert.equal(smartSessionOf(0x010caa0000000000008bdaba73cd9815d79069c247eb4bda0000000000000000n), OLD);
  assert.equal(smartSessionOf(BigInt(`0x0101${SS.slice(2)}0000${'00'.repeat(7)}05`)), undefined);
  assert.equal(smartSessionOf(BigInt(`0x0001${SS.slice(2)}0000${'00'.repeat(7)}05`)), SS); // Kernel's default mode: a session
  assert.equal(smartSessionOf(0x3bn), undefined);
  // (Only the nonce's key: a sequence number can't name it.)
  assert.equal(smartSessionOf(BigInt(SS) & ((1n << 64n) - 1n)), undefined);
});

test('A session key’s operation through SmartSession: the session whose owners include the signer, with stand-ins to its threshold; anyone else, the preview names the session’s keys', async () => {
  const SS = '0x00000000002b0ecfbd0496ee71e01257da0e37de', ID = `0x${'32'.repeat(32)}` as Hex;
  const COSIGNER = '0xc051000000000000000000000000000000000c05';
  await chain.putCode(SS, `0x${compiled('SmartSessionLike').evm.deployedBytecode.object}`);
  const safe = await chain.deploy('Account7579', 'address', [EP]);
  // A 2-of-2 session (as Safes' on Arbitrum One and Base): the Safe's own key and a cosigner, sorted as OwnableValidator keeps them.
  const owners = [KEY, COSIGNER].sort() as Hex[];
  await chain.exec(safe, encodeFunctionData({ abi: parseAbi(['function enableSession(address,bytes32,uint256,address[])']), functionName: 'enableSession', args: [SS, ID, 2n, owners] }));
  await funded(safe);
  const op = operation({ sender: safe, nonce: numberToHex(BigInt(SS) << 96n) });
  const p = await preview(op, KEY);
  assert.match(wholeNote(p), /ecrecover attributes it to the signer/);
  assert.doesNotMatch(wholeNote(p), /doesn't accept/);
  assert.deepEqual(usdcChange(p), ['out 50']);
  // Asked by someone who isn't one of the session's keys: the session's check runs, fails, and the note says who signs.
  const q = await preview(op, BOB);
  assert.match(wholeNote(q), /doesn't accept it as theirs \(it validates through Rhinestone's SmartSession \(0x0000…37de\), as a session key's operation signed by its session's keys \(2 of 0x[0-9a-f]{4}…[0-9a-f]{4}, 0x[0-9a-f]{4}…[0-9a-f]{4}\), not by the account's owners, and the signer asked isn't one of them\)/);
  assert.deepEqual(usdcChange(q), ['out 50']);
  // An account with no session enabled: validation reverts, and the note says why.
  const bare = await chain.deploy('Account7579', 'address', [EP]);
  await funded(bare);
  const r = await preview(operation({ sender: bare, nonce: numberToHex(BigInt(SS) << 96n) }), KEY);
  // (Safe7579 reports the module's revert as ExecutionFailed(), which the note names.)
  assert.ok(r.decoding.notes.some(n => /validation reverts on a stand-in for the signature \(AA23 reverted: ExecutionFailed: .*\): it validates through Rhinestone's SmartSession \(0x0000…37de\), as a session key's operation, and the account has no session enabled, so only its calls were simulated/.test(n)), r.decoding.notes.join(' | '));
});

test('A Nexus account’s session operation whose nonce’s first byte is 0x01 (one of its own, not Kernel’s enable mode) takes the session’s stand-in', async () => {
  const SS = '0x00000000002b0ecfbd0496ee71e01257da0e37de', ID = `0x${'33'.repeat(32)}` as Hex;
  await chain.putCode(SS, `0x${compiled('SmartSessionLike').evm.deployedBytecode.object}`);
  const nexus = await chain.deploy('NexusLike', 'address', [EP]);
  await chain.exec(nexus, encodeFunctionData({ abi: parseAbi(['function enableSession(address,bytes32,uint256,address[])']), functionName: 'enableSession', args: [SS, ID, 1n, [KEY as Hex]] }));
  await funded(nexus);
  // 3 bytes of Nexus's own (0x010caa, as MEE sent one on Base), its mode byte, the validator, the sequence.
  const p = await preview(operation({ sender: nexus, nonce: `0x010caa00${SS.slice(2)}${'00'.repeat(8)}` }), KEY);
  assert.match(wholeNote(p), /ecrecover attributes it to the signer/);
  assert.doesNotMatch(wholeNote(p), /doesn't accept/);
  assert.deepEqual(usdcChange(p), ['out 50']);
});

test('A Kernel v3 account another factory deploys with deployWithFactory and a deployer’s signature (BNB Chain, Base): its root passkey validator’s stand-in, from the initialize call it hands on', async () => {
  // Factory 0xf928…7053's deployWithFactory(factory, createData, salt, signature): createData is Kernel's
  // initialize, whose root validator here is a passkey's in webauthn-sol's form (0xbbbe…5b1e). With the plain
  // stand-in, validation refused it and the passkey's check didn't run.
  const OP = '(address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature)';
  const HANDLE = parseAbi([`function simulateHandleOp(${OP} op, address target, bytes targetCallData)`]);
  const DEPLOY = parseAbi(['function deployWithFactory(address factory, bytes createData, bytes32 salt, bytes signature)', 'function initialize(bytes21 rootValidator, address hook, bytes validatorData, bytes hookData, bytes[] initConfig)']);
  const PASSKEY_VALIDATOR = '0xbbbe97d3d0e926231975e0b69acb54d534d35b1e', FACTORY = '0xf928242559279b7666ab9c9810b2ce53eac77053';
  const tried: SimulationRequest[] = [];
  const node = { has: () => true, call: async (_c: number, method: string, params: unknown[]) => {
    if (method === 'eth_getBlockByNumber') return { number: '0x10', baseFeePerGas: '0x1' };
    if (method === 'eth_maxPriorityFeePerGas') return '0x0';
    if (method === 'eth_call' && (params[0] as { to: string }).to === EP) return `0x${'4a'.repeat(32)}`; // getUserOpHash
    throw new Error(`unexpected ${method}`);
  } };
  const failed = concatHex(['0x220266b6', encodeAbiParameters([{ type: 'uint256' }, { type: 'string' }], [0n, 'AA23 reverted'])]);
  const simulator = { simulate: async (q: SimulationRequest) => { tried.push(q); return { status: 'reverted' as const, returnData: failed, transfers: [] }; } };
  const initialize = (root: Hex) => encodeFunctionData({ abi: DEPLOY, functionName: 'initialize', args: [root, `0x${'00'.repeat(20)}`, `0x${'ab'.repeat(96)}`, '0x', []] });
  const initCode = (createData: Hex) => concatHex([FACTORY, encodeFunctionData({ abi: DEPLOY, functionName: 'deployWithFactory', args: ['0x43d08cc6b19dd9ef558b3f5162fcb13fca18b9c0', createData, `0x${'9f'.repeat(32)}`, `0x${'65'.repeat(65)}`] })]);
  const op = { chainId: 56, entryPoint: EP, sender: '0x918c61660419e4f45d1584f2f83c9eb7f768036a', nonce: 0n, initCode: initCode(initialize(`0x01${PASSKEY_VALIDATOR.slice(2)}`)), callData: '0x' as Hex,
    callGasLimit: 100_000n, verificationGasLimit: 500_000n, preVerificationGas: 50_000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 0n, paymasterAndData: '0x' as Hex };
  const signatureOf = (q: SimulationRequest) => (decodeFunctionData({ abi: HANDLE, data: q.data as Hex }).args[0] as { signature: Hex }).signature;
  const { webAuthnStub } = await import('../src/erc4337-sim.ts');
  await simulateOperation({ ...op, signer: op.sender }, { rpc: node, simulator, writtenStandIns: true } as never);
  assert.equal(signatureOf(tried[0]), webAuthnStub(`0x${'4a'.repeat(32)}`));
  assert.ok(tried[0].stateOverrides?.['0x0000000000000000000000000000000000000100'], 'P256VERIFY stood in for');
  // createData that isn't Kernel's initialize: the plain stand-in.
  tried.length = 0;
  await simulateOperation({ ...op, initCode: initCode('0x12345678'), signer: op.sender }, { rpc: node, simulator, writtenStandIns: true } as never);
  assert.equal(signatureOf(tried[0]), STUB_SIGNATURE);
});

test('ZeroDev passkey accounts: deployed by the KernelFactory’s own createAccount, and on its passkey validator 0.0.2, both stood in for in its WebAuthn form', async () => {
  // Arbitrum One, 2026-11-18: both got the plain stand-in, and their validation reverted (AA23).
  const OP = '(address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature)';
  const HANDLE = parseAbi([`function simulateHandleOp(${OP} op, address target, bytes targetCallData)`]);
  const ABI = parseAbi(['function createAccount(bytes data, bytes32 salt)', 'function initialize(bytes21 rootValidator, address hook, bytes validatorData, bytes hookData, bytes[] initConfig)']);
  const WEBAUTHN = '0x7ab16ff354acb328452f1d445b3ddee9a91e9e69', V002 = '0xba45a2bfb8de3d24ca9d7f1b551e14dff5d690fd', FACTORY = '0xaac5d4240af87249b3f71bc8e4a2cae074a3e419';
  const SENDER = '0xe6fec47dadb9203a4c31549d8b514631310c0fb7';
  const tried: SimulationRequest[] = [];
  const node = { has: () => true, call: async (_c: number, method: string, params: unknown[]) => {
    if (method === 'eth_getBlockByNumber') return { number: '0x10', baseFeePerGas: '0x1' };
    if (method === 'eth_maxPriorityFeePerGas') return '0x0';
    if (method === 'eth_getLogs') return [];
    if (method === 'eth_getCode') return (params[0] as string).toLowerCase() === SENDER ? '0x' : `0x363d3d373d3d363d7f360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc545af43d6000803e6038573d6000fd5b3d6000f3`;
    if (method === 'eth_getStorageAt') return `0x${'00'.repeat(12)}bac849bb641841b44e965fb01a4bf5f074f84b4d`;
    if (method === 'eth_call') {
      const { to, data } = params[0] as { to: string; data: string };
      if (to === EP) return `0x${'4a'.repeat(32)}`; // getUserOpHash
      if (data === '0xf1f7f0f9') return `0x01${V002.slice(2)}${'00'.repeat(11)}`; // rootValidator()
    }
    throw new Error(`unexpected ${method}`);
  } };
  const failed = concatHex(['0x220266b6', encodeAbiParameters([{ type: 'uint256' }, { type: 'string' }], [0n, 'AA23 reverted'])]);
  const simulator = { simulate: async (q: SimulationRequest) => { tried.push(q); return { status: 'reverted' as const, returnData: failed, transfers: [] }; } };
  const signatureOf = (q: SimulationRequest) => (decodeFunctionData({ abi: HANDLE, data: q.data as Hex }).args[0] as { signature: Hex }).signature;
  const webAuthn = (sig: Hex) => decodeAbiParameters([{ type: 'bytes' }, { type: 'string' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'bool' }], sig);
  const op = { chainId: 42161, entryPoint: EP, nonce: 0n, callData: '0x' as Hex, callGasLimit: 100_000n, verificationGasLimit: 500_000n, preVerificationGas: 50_000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 0n, paymasterAndData: '0x' as Hex };
  // Deployed by the factory's createAccount, its root ZeroDev's WebAuthn validator.
  const data = encodeFunctionData({ abi: ABI, functionName: 'initialize', args: [`0x01${WEBAUTHN.slice(2)}`, `0x${'00'.repeat(20)}`, `0x${'ab'.repeat(96)}`, '0x', []] });
  await simulateOperation({ ...op, sender: SENDER, initCode: concatHex([FACTORY, encodeFunctionData({ abi: ABI, functionName: 'createAccount', args: [data, `0x${'00'.repeat(32)}`] })]), signer: SENDER }, { rpc: node, simulator, writtenStandIns: true } as never);
  assert.equal(JSON.parse(webAuthn(signatureOf(tried[0]))[1]).type, 'webauthn.get');
  // An existing account whose root is ZeroDev's passkey validator 0.0.2.
  tried.length = 0;
  const EXISTING = '0x7cdbc9592aa39df3e659e8d5fc498af3e9060817';
  await simulateOperation({ ...op, sender: EXISTING, initCode: '0x', signer: EXISTING }, { rpc: node, simulator, writtenStandIns: true } as never);
  assert.equal(JSON.parse(webAuthn(signatureOf(tried[0]))[1]).type, 'webauthn.get');
  // Another factory's createAccount whose data isn't Kernel's initialize: not taken for Kernel's.
  tried.length = 0;
  await simulateOperation({ ...op, sender: SENDER, initCode: concatHex([FACTORY, encodeFunctionData({ abi: ABI, functionName: 'createAccount', args: ['0x12345678', `0x${'00'.repeat(32)}`] })]), signer: SENDER }, { rpc: node, simulator, writtenStandIns: true } as never);
  assert.equal(signatureOf(tried[0]), STUB_SIGNATURE);
});

test('An account with session keys (Sepolia): its owner’s bare signature, a session key’s after a 0x01 type byte with an empty proof, else the proof of that key’s own last signature', async () => {
  // Sepolia, 2026-11-18: its session keys' operations were replayed as signed by its owner, 7-16% low.
  const OP = '(address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature)';
  const HANDLE = parseAbi([`function simulateHandleOp(${OP} op, address target, bytes targetCallData)`]);
  const HANDLE_OPS = parseAbi([`function handleOps(${OP}[] ops, address beneficiary)`]);
  const SENDER = '0x0cc1e0744bdfa58760669727daba167cc47a1fdb', UOE = '0x49628fd1471006c1482da88028e9ce4dbb080b815c9b0344d39e5a8e6ec1419f';
  const key = privateKeyToAccount('0x5555555555555555555555555555555555555555555555555555555555555555');
  const sessionForm = (sig: Hex, proof: Hex[]) => concatHex(['0x01', encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes32[]' }], [sig, proof])]);
  // The key's earlier operation: its signature over that operation's hash (EIP-191), with a one-leaf proof.
  const leaf = `0x${'68'.repeat(32)}` as Hex, earlierHash = `0x${'4b'.repeat(32)}` as Hex;
  const earlier = sessionForm(await key.signMessage({ message: { raw: earlierHash } }), [leaf]);
  const word = (v: bigint) => v.toString(16).padStart(64, '0');
  const fields = { nonce: 0n, initCode: '0x' as Hex, callData: '0x' as Hex, accountGasLimits: `0x${word(1n)}` as Hex, preVerificationGas: 0n, gasFees: `0x${word(1n)}` as Hex, paymasterAndData: '0x' as Hex };
  const input = encodeFunctionData({ abi: HANDLE_OPS, functionName: 'handleOps', args: [[{ sender: SENDER, ...fields, signature: earlier }], SENDER] });
  const node = { has: () => true, call: async (_c: number, method: string, params: unknown[]) => {
    if (method === 'eth_getBlockByNumber') return { number: '0x100', baseFeePerGas: '0x1' };
    if (method === 'eth_maxPriorityFeePerGas') return '0x0';
    if (method === 'eth_getLogs') {
      const topics = (params[0] as { topics: (string | null)[] }).topics;
      return topics[0] === UOE && topics[2]?.endsWith(SENDER.slice(2)) ? [{ transactionHash: `0x${'aa'.repeat(32)}`, topics: [UOE, earlierHash, topics[2], `0x${'00'.repeat(32)}`] }] : [];
    }
    if (method === 'eth_getTransactionByHash') return { input };
    if (method === 'eth_getCode') return `0x363d3d373d3d363d7f360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc545af43d6000803e6038573d6000fd5b3d6000f3`;
    if (method === 'eth_getStorageAt') return `0x${'00'.repeat(12)}7e92fa838fd4c3c7602094f0a9c70ec81f8991c7`;
    if (method === 'eth_call' && (params[0] as { to: string }).to === EP) return `0x${'4a'.repeat(32)}`; // getUserOpHash
    throw new Error(`unexpected ${method}`);
  } };
  // The account takes one signature (validation data 0), and refuses the rest (1: the signature failed).
  let accepted: Hex = '0x';
  const tried: Hex[] = [];
  const signatureOf = (q: SimulationRequest) => (decodeFunctionData({ abi: HANDLE, data: q.data as Hex }).args[0] as { signature: Hex }).signature;
  const simulator = { simulate: async (q: SimulationRequest) => {
    const signature = signatureOf(q);
    tried.push(signature);
    const returnData = encodeAbiParameters([{ type: 'tuple', components: [{ name: 'a', type: 'uint256' }, { name: 'b', type: 'uint256' }, { name: 'c', type: 'uint256' }, { name: 'd', type: 'uint256' }, { name: 'e', type: 'bool' }, { name: 'f', type: 'bytes' }] }],
      [{ a: 0n, b: 1n, c: signature === accepted ? 0n : 1n, d: 0n, e: true, f: '0x' }]);
    const event = { address: EP, topics: [UOE, `0x${'4a'.repeat(32)}`, `0x${'00'.repeat(12)}${SENDER.slice(2)}`, `0x${'00'.repeat(32)}`], data: encodeAbiParameters([{ type: 'uint256' }, { type: 'bool' }, { type: 'uint256' }, { type: 'uint256' }], [0n, true, 1n, 1n]) };
    return { status: 'success' as const, returnData, transfers: [], logs: [event] };
  } };
  const op = { chainId: 11155111, entryPoint: EP, sender: SENDER, ...fields, callGasLimit: 100_000n, verificationGasLimit: 500_000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 0n };
  // Its owner: the bare stand-in.
  accepted = STUB_SIGNATURE;
  let run = await simulateOperation({ ...op, signer: '0x478702d5736489c0b9eb608a750fa9683166b266' }, { rpc: node, simulator, writtenStandIns: true } as never);
  assert.equal(run?.account?.signatureFailed, false);
  assert.deepEqual([...new Set(tried)], [STUB_SIGNATURE]);
  // A session key whose root is the call's leaf: refused bare, then taken with an empty proof.
  tried.length = 0;
  accepted = sessionForm(STUB_SIGNATURE, []);
  run = await simulateOperation({ ...op, signer: key.address }, { rpc: node, simulator, writtenStandIns: true } as never);
  assert.equal(run?.account?.signatureFailed, false);
  assert.ok(!run?.lastForm);
  // One whose root has other leaves: refused both ways, then in the form of its own last signature, its proof kept.
  tried.length = 0;
  accepted = sessionForm(STUB_SIGNATURE, [leaf]);
  run = await simulateOperation({ ...op, signer: key.address }, { rpc: node, simulator, writtenStandIns: true } as never);
  assert.equal(run?.account?.signatureFailed, false);
  assert.equal(run?.lastForm, true);
  assert.equal(tried.at(-1), accepted);
  // A key with no earlier operation on the account: refused, and its run says so.
  tried.length = 0;
  run = await simulateOperation({ ...op, signer: '0x1111111111111111111111111111111111111111' }, { rpc: node, simulator, writtenStandIns: true } as never);
  assert.equal(run?.account?.signatureFailed, true);
  assert.ok(!tried.includes(accepted));
});

test('Kernel v3 on ZeroDev’s weighted ECDSA validator: other guardians’ approvals to the threshold, then the signer’s; read from the validator, or a deploying account’s install data', async () => {
  // Sepolia, 2026-11-18: three accounts whose operations carry two signatures were refused the plain stand-in (3.9% low).
  const OP = '(address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature)';
  const HANDLE = parseAbi([`function simulateHandleOp(${OP} op, address target, bytes targetCallData)`]);
  const ABI = parseAbi(['function createAccount(bytes data, bytes32 salt)', 'function initialize(bytes21 rootValidator, address hook, bytes validatorData, bytes hookData, bytes[] initConfig)',
    'function weightedStorage(address kernel)', 'function guardian(address guardian, address kernel)']);
  const WEIGHTED = '0xed89244160cfe273800b58b1b534031699dfeeee', FACTORY = '0xaac5d4240af87249b3f71bc8e4a2cae074a3e419';
  const SENDER = '0x0a8a9d981b3de935e86ed6de35cdeeaafaa93093', NEW = '0xe6fec47dadb9203a4c31549d8b514631310c0fb7', END = `0x${'ff'.repeat(20)}`;
  // Three guardians (by ascending address, the validator's list), weights 1, 1 and 2; threshold 2.
  const [g1, g2, g3] = ['0x1111111111111111111111111111111111111111', '0x2222222222222222222222222222222222222222', '0x3333333333333333333333333333333333333333'] as const;
  const weights: Record<string, [number, string]> = { [g1]: [1, g2], [g2]: [1, g3], [g3]: [2, END] };
  const word = (v: bigint | string) => BigInt(v).toString(16).padStart(64, '0');
  const tried: Hex[] = [];
  const node = { has: () => true, call: async (_c: number, method: string, params: unknown[]) => {
    if (method === 'eth_getBlockByNumber') return { number: '0x10', baseFeePerGas: '0x1' };
    if (method === 'eth_maxPriorityFeePerGas') return '0x0';
    if (method === 'eth_getLogs') return [];
    if (method === 'eth_getCode') return (params[0] as string).toLowerCase() === NEW ? '0x' : `0x363d3d373d3d363d7f360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc545af43d6000803e6038573d6000fd5b3d6000f3`;
    if (method === 'eth_getStorageAt') return `0x${'00'.repeat(12)}d6cedde84be40893d153be9d467cd6ad37875b28`; // Kernel v3.3
    if (method === 'eth_call') {
      const { to, data } = params[0] as { to: string; data: Hex };
      if (to === EP) return `0x${'4a'.repeat(32)}`; // getUserOpHash
      if (data === '0xf1f7f0f9') return `0x01${WEIGHTED.slice(2)}${'00'.repeat(11)}`; // rootValidator()
      if (to === WEIGHTED) {
        const d = decodeFunctionData({ abi: ABI, data });
        if (d.functionName === 'weightedStorage') return `0x${word(4n)}${word(2n)}${word(0n)}${word(g1)}`;
        if (d.functionName === 'guardian') { const [w, next] = weights[(d.args[0] as string).toLowerCase()]; return `0x${word(BigInt(w))}${word(next)}`; }
      }
    }
    throw new Error(`unexpected ${method}`);
  } };
  const failed = concatHex(['0x220266b6', encodeAbiParameters([{ type: 'uint256' }, { type: 'string' }], [0n, 'AA23 reverted'])]);
  const simulator = { simulate: async (q: SimulationRequest) => { tried.push((decodeFunctionData({ abi: HANDLE, data: q.data as Hex }).args[0] as { signature: Hex }).signature); return { status: 'reverted' as const, returnData: failed, transfers: [] }; } };
  const op = { chainId: 11155111, entryPoint: EP, nonce: 0n, callData: '0xe9ae5c53' as Hex, callGasLimit: 100_000n, verificationGasLimit: 500_000n, preVerificationGas: 50_000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 0n, paymasterAndData: '0x' as Hex };
  // g1 signs (weight 1): g2's approval (weight 1) reaches the threshold, then g1's own.
  const short = await simulateOperation({ ...op, sender: SENDER, initCode: '0x', signer: g1 }, { rpc: node, simulator, writtenStandIns: true } as never);
  assert.equal(tried[0], concatHex([stubSignature(1), STUB_SIGNATURE]));
  // (And the preview is told so: the signer's signature alone doesn't validate the operation.)
  assert.match(short?.note ?? '', /through ZeroDev's weighted ECDSA validator \(0xed89…eeee\), which takes guardians' signatures until their weights reach 2\. The signer's is 1, so another guardian \(0x2222222222222222222222222222222222222222\), or others of as much weight, must approve the operation too before any bundler can include it: its approval was stood in for here/);
  // g3 (weight 2) reaches it alone: its own signature only.
  tried.length = 0;
  const alone = await simulateOperation({ ...op, sender: SENDER, initCode: '0x', signer: g3 }, { rpc: node, simulator, writtenStandIns: true } as never);
  assert.equal(tried[0], STUB_SIGNATURE);
  assert.equal(alone?.note, undefined);
  // Someone who isn't a guardian: guardians to the threshold (g1 and g2), then the signer's, which the validator refuses.
  tried.length = 0;
  const run = await simulateOperation({ ...op, sender: SENDER, initCode: '0x', signer: '0x4444444444444444444444444444444444444444' }, { rpc: node, simulator, writtenStandIns: true } as never);
  assert.equal(tried[0], concatHex([stubSignature(1), stubSignature(2), STUB_SIGNATURE]));
  assert.match(run?.why ?? '', /weighted ECDSA validator .* the signer asked isn't one of them/);
  // A deploying account: its guardians from the install data (by descending address), threshold 3: g1 signs, g2 and g3 approve.
  tried.length = 0;
  const validatorData = encodeAbiParameters([{ type: 'address[]' }, { type: 'uint24[]' }, { type: 'uint24' }, { type: 'uint48' }], [[g3, g2, g1], [2, 1, 1], 3, 0]);
  const data = encodeFunctionData({ abi: ABI, functionName: 'initialize', args: [`0x01${WEIGHTED.slice(2)}`, `0x${'00'.repeat(20)}`, validatorData, '0x', []] });
  await simulateOperation({ ...op, sender: NEW, initCode: concatHex([FACTORY, encodeFunctionData({ abi: ABI, functionName: 'createAccount', args: [data, `0x${'00'.repeat(32)}`] })]), signer: g1 }, { rpc: node, simulator, writtenStandIns: true } as never);
  assert.equal(tried[0], concatHex([stubSignature(1), stubSignature(2), STUB_SIGNATURE]));
});

test('Kernel v3 on ZeroDev’s weighted validator with typed guardians: an array of indexed signatures, other guardians’ approvals first, then the signer’s', async () => {
  // Sepolia, 2026-11-23: an account its factory deployed with this validator (0.0.2) as its root reverted on the plain
  // stand-in, Panic(0x11): the validator reads the signature as abi.encode(bytes[]) and takes the last of none.
  const OP = '(address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature)';
  const HANDLE = parseAbi([`function simulateHandleOp(${OP} op, address target, bytes targetCallData)`]);
  const ABI = parseAbi(['function createAccount(bytes data, bytes32 salt)', 'function initialize(bytes21 rootValidator, address hook, bytes validatorData, bytes hookData, bytes[] initConfig)',
    'function weightedStorage(address kernel)', 'function guardian(uint256 index, address kernel) view returns (bytes1 guardianType, uint24 weight, bytes encodedPublicKey)']);
  const V2 = '0x144f02c15a8cb2e01d35bf2af8e9efd96401e44b', V1 = '0x2e29537bbaf8ab5dc8037fa4bc3deb2c289498a3', FACTORY = '0x2577507b78c2008ff367261cb6285d44ba5ef2e9';
  const SENDER = '0x0a8a9d981b3de935e86ed6de35cdeeaafaa93094', NEW = '0xdd6d92da9b78372e6ff9a4ba0ff811368a3b4650';
  // Guardians by index: two keys of weight 1, a passkey of weight 2.
  const [g1, g2, outsider] = ['0x1111111111111111111111111111111111111111', '0x2222222222222222222222222222222222222222', '0x4444444444444444444444444444444444444444'] as const;
  const passkey = `0x${'c1'.repeat(32)}${'82'.repeat(32)}${'ab'.repeat(32)}` as Hex;
  const guardians: [Hex, number, Hex][] = [['0x01', 1, g1], ['0x01', 1, g2], ['0x02', 2, passkey]];
  const word = (v: bigint | number) => BigInt(v).toString(16).padStart(64, '0');
  let validator = V2, threshold = 2;
  const tried: Hex[] = [];
  const node = { has: () => true, call: async (_c: number, method: string, params: unknown[]) => {
    if (method === 'eth_getBlockByNumber') return { number: '0x10', baseFeePerGas: '0x1' };
    if (method === 'eth_maxPriorityFeePerGas') return '0x0';
    if (method === 'eth_getLogs') return [];
    if (method === 'eth_getCode') return (params[0] as string).toLowerCase() === NEW ? '0x' : `0x363d3d373d3d363d7f360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc545af43d6000803e6038573d6000fd5b3d6000f3`;
    if (method === 'eth_getStorageAt') return `0x${'00'.repeat(12)}d6cedde84be40893d153be9d467cd6ad37875b28`; // Kernel v3.3
    if (method === 'eth_call') {
      const { to, data } = params[0] as { to: string; data: Hex };
      if (to === EP) return `0x${'4a'.repeat(32)}`; // getUserOpHash
      if (data === '0xf1f7f0f9') return `0x01${validator.slice(2)}${'00'.repeat(11)}`; // rootValidator()
      if (to === validator) {
        const d = decodeFunctionData({ abi: ABI, data });
        // (totalWeight, threshold, guardianLength); 0.0.1 keeps a delay before the last.
        if (d.functionName === 'weightedStorage') return `0x${word(4)}${word(threshold)}${validator === V1 ? word(0) : ''}${word(guardians.length)}`;
        if (d.functionName === 'guardian') { const [type, weight, key] = guardians[Number(d.args[0])]; return encodeAbiParameters([{ type: 'bytes1' }, { type: 'uint24' }, { type: 'bytes' }], [type, weight, key]); }
      }
    }
    throw new Error(`unexpected ${method}`);
  } };
  const failed = concatHex(['0x220266b6', encodeAbiParameters([{ type: 'uint256' }, { type: 'string' }], [0n, 'AA23 reverted'])]);
  const recovers: string[] = [];
  const simulator = { simulate: async (q: SimulationRequest) => { tried.push((decodeFunctionData({ abi: HANDLE, data: q.data as Hex }).args[0] as { signature: Hex }).signature); recovers.push(q.stateOverrides?.['0x0000000000000000000000000000000000000001']?.code ?? ''); return { status: 'reverted' as const, returnData: failed, transfers: [] }; } };
  const op = { chainId: 11155111, entryPoint: EP, nonce: 0n, callData: '0xe9ae5c53' as Hex, callGasLimit: 100_000n, verificationGasLimit: 500_000n, preVerificationGas: 50_000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 0n, paymasterAndData: '0x' as Hex };
  const array = (...entries: [number, Hex][]) => encodeAbiParameters([{ type: 'bytes[]' }], [entries.map(([i, signature]) => concatHex([`0x0${i}`, signature]))]);
  const first = async (signer: string, sender = SENDER, initCode: Hex = '0x') => { tried.length = 0; const run = await simulateOperation({ ...op, sender, initCode, signer }, { rpc: node, simulator, writtenStandIns: true } as never); return { signature: tried[0], why: run?.why, note: run?.note }; };
  // g2 signs (index 1, weight 1): g1's approval (index 0) reaches the threshold, then g2's own.
  recovers.length = 0;
  assert.equal((await first(g2)).signature, array([0, stubSignature(1)], [1, STUB_SIGNATURE]));
  // The approval is recovered as g1's over the validator's own Approve digest and no other: EIP-712, domain
  // WeightedValidator 0.0.1 (the 0.0.2 contract's too), the chain and the validator; Approve(bytes32
  // callDataAndNonceHash), the hash of abi.encode(account, callData, nonce).
  const approve = hashTypedData({ domain: { name: 'WeightedValidator', version: '0.0.1', chainId: 11155111, verifyingContract: getAddress(V2) }, types: { Approve: [{ name: 'callDataAndNonceHash', type: 'bytes32' }] }, primaryType: 'Approve',
    message: { callDataAndNonceHash: keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'bytes' }, { type: 'uint256' }], [SENDER, op.callData, op.nonce])) } });
  assert.ok(recovers[0].includes(approve.slice(2)) && recovers[0].includes(g1.slice(2)), 'the stand-in recovers the approval over the Approve digest');
  assert.equal((await first(g1)).signature, array([1, stubSignature(1)], [0, STUB_SIGNATURE]));
  // (Said in the preview: the operation needs the other guardian's approval too.)
  assert.match((await first(g2)).note ?? '', /through ZeroDev's weighted validator \(0x144f…e44b\), which takes guardians' signatures until their weights reach 2\. The signer's is 1, so another guardian \(0x1111111111111111111111111111111111111111\), or others of as much weight, must approve the operation too/);
  // Threshold 1: the signer's alone, and nothing to say.
  threshold = 1;
  assert.deepEqual(await first(g2), { signature: array([1, STUB_SIGNATURE]), why: undefined, note: undefined });
  // Someone who is no guardian's key: the keys' approvals to the threshold, then theirs as a key's, which the validator refuses.
  threshold = 2;
  const refused = await first(outsider);
  assert.equal(refused.signature, array([0, stubSignature(1)], [1, stubSignature(2)], [0, STUB_SIGNATURE]));
  assert.match(refused.why ?? '', /weighted validator \(0x144f…e44b\) takes the signatures of the account's guardians \(0x1111…1111, 0x2222…2222, a passkey\), and the signer asked isn't one of their keys/);
  // A threshold only the passkey's weight reaches: no stand-in in this form (the plain ones, as before).
  threshold = 3;
  assert.equal((await first(g1)).signature, STUB_SIGNATURE);
  // 0.0.1, whose storage keeps a delay before the count.
  validator = V1; threshold = 2;
  assert.equal((await first(g2)).signature, array([0, stubSignature(1)], [1, STUB_SIGNATURE]));
  // A deploying account: its guardians from the install data (the Sepolia account's form: two keys of weight 100, threshold 100).
  validator = V2;
  const validatorData = concatHex(['0x000064', `0x${'00'.repeat(6)}`, encodeAbiParameters([{ type: 'bytes[]' }], [[`0x01000064${g1.slice(2)}`, `0x01000064${g2.slice(2)}`]])]);
  const data = encodeFunctionData({ abi: ABI, functionName: 'initialize', args: [`0x01${V2.slice(2)}`, `0x${'00'.repeat(20)}`, validatorData, '0x', []] });
  const initCode = concatHex([FACTORY, encodeFunctionData({ abi: ABI, functionName: 'createAccount', args: [data, `0x${'00'.repeat(32)}`] })]);
  assert.equal((await first(g2, NEW, initCode)).signature, array([1, STUB_SIGNATURE]));
});

test('Kresus’s KresusVault: the 0x00 type byte before the owner’s signature, for an existing account and one its factory deploys', async () => {
  // Base, 2026-11-18: an account the factory deployed in the operation reverted on the plain stand-in (InvalidSignatureType).
  const OP = '(address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature)';
  const HANDLE = parseAbi([`function simulateHandleOp(${OP} op, address target, bytes targetCallData)`]);
  const FACTORY = '0x594304fa9eb2b90f866fc212dbede58fba887017', EXISTING = '0x6dbedfcfdb6979e6bca6fd5bf1eb4144833d52bb', NEW = '0xe6fec47dadb9203a4c31549d8b514631310c0fb7';
  const tried: Hex[] = [];
  const node = { has: () => true, call: async (_c: number, method: string, params: unknown[]) => {
    if (method === 'eth_getBlockByNumber') return { number: '0x10', baseFeePerGas: '0x1' };
    if (method === 'eth_maxPriorityFeePerGas') return '0x0';
    if (method === 'eth_getLogs') return [];
    if (method === 'eth_getCode') return (params[0] as string).toLowerCase() === NEW ? '0x' : `0x363d3d373d3d363d7f360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc545af43d6000803e6038573d6000fd5b3d6000f3`;
    if (method === 'eth_getStorageAt') return `0x${'00'.repeat(12)}f9c0176ebc83816187729d0b160a700ba4bfc4d0`;
    if (method === 'eth_call') return `0x${'4a'.repeat(32)}`; // getUserOpHash
    throw new Error(`unexpected ${method}`);
  } };
  const failed = concatHex(['0x220266b6', encodeAbiParameters([{ type: 'uint256' }, { type: 'string' }], [0n, 'AA23 reverted'])]);
  const simulator = { simulate: async (q: SimulationRequest) => { tried.push((decodeFunctionData({ abi: HANDLE, data: q.data as Hex }).args[0] as { signature: Hex }).signature); return { status: 'reverted' as const, returnData: failed, transfers: [] }; } };
  const op = { chainId: 8453, entryPoint: EP, nonce: 0n, callData: '0x' as Hex, callGasLimit: 100_000n, verificationGasLimit: 500_000n, preVerificationGas: 50_000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 0n, paymasterAndData: '0x' as Hex };
  const owner = '0x9d289fdc5c274d74727f320c39c8d76c838ab197';
  await simulateOperation({ ...op, sender: EXISTING, initCode: '0x', signer: owner }, { rpc: node, simulator, writtenStandIns: true } as never);
  assert.equal(tried[0], concatHex(['0x00', STUB_SIGNATURE]));
  tried.length = 0;
  await simulateOperation({ ...op, sender: NEW, initCode: concatHex([FACTORY, '0x5fbfb9cf', `0x${owner.slice(2).padStart(64, '0')}${'00'.repeat(32)}`]), signer: owner }, { rpc: node, simulator, writtenStandIns: true } as never);
  assert.equal(tried[0], concatHex(['0x00', STUB_SIGNATURE]));
});

test('Frak’s passkey wallets (Kernel v2.4, MultiWebAuthNValidatorV2 as default validator): its WebAuthn form with the main passkey, deployed or deploying', async () => {
  // Arbitrum One, 2026-11-18: a deploying Frak wallet got the plain stand-in, which its validator refused (4.4% low).
  const OP = '(address sender, uint256 nonce, bytes initCode, bytes callData, uint256 callGasLimit, uint256 verificationGasLimit, uint256 preVerificationGas, uint256 maxFeePerGas, uint256 maxPriorityFeePerGas, bytes paymasterAndData, bytes signature)';
  const EP6 = '0x5ff137d4b0fdcd49dca30c7cf57e578a026d2789';
  const HANDLE = parseAbi([`function simulateHandleOp(${OP} op, address target, bytes targetCallData)`]);
  const ABI = parseAbi(['function createAccount(address _implementation, bytes _data, uint256 _index)', 'function initialize(address _defaultValidator, bytes _data)']);
  const FRAK = '0x0000000000fb9604350a25e826b050d859fe7b77', FACTORY = '0x5de4839a76cf55d0c90e2061ef4386d962e15ae3', KERNEL_V24 = '0xd3082872f8b06073a021b4602e022d5a070d7cfc';
  const EXISTING = '0xc1a80f97637164e16ae4fc67f2972ffd17a65b33', NEW = '0xe6fec47dadb9203a4c31549d8b514631310c0fb7';
  const id = `0x${'cc'.repeat(32)}` as Hex, hash = `0x${'4a'.repeat(32)}` as Hex;
  const tried: { signature: Hex; overrides: string[] }[] = [];
  const node = { has: () => true, call: async (_c: number, method: string, params: unknown[]) => {
    if (method === 'eth_getBlockByNumber') return { number: '0x10', baseFeePerGas: '0x1' };
    if (method === 'eth_maxPriorityFeePerGas') return '0x0';
    if (method === 'eth_getLogs') return [];
    if (method === 'eth_getCode') return (params[0] as string).toLowerCase() === NEW ? '0x' : `0x363d3d373d3d363d7f360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc545af43d6000803e6038573d6000fd5b3d6000f3`;
    if (method === 'eth_getStorageAt') return `0x${'00'.repeat(12)}${KERNEL_V24.slice(2)}`;
    if (method === 'eth_call') {
      const { to, data } = params[0] as { to: string; data: Hex };
      if (to === EP6) return hash; // getUserOpHash
      if (to === EXISTING && data.startsWith('0x0b3dc354')) return `0x${'00'.repeat(12)}${FRAK.slice(2)}`; // getDefaultValidator()
      if (to === FRAK) return `${id}${'11'.repeat(32)}${'22'.repeat(32)}`; // getPasskey(account)
    }
    throw new Error(`unexpected ${method} ${JSON.stringify(params)}`);
  } };
  const failed = concatHex(['0x220266b6', encodeAbiParameters([{ type: 'uint256' }, { type: 'string' }], [0n, 'AA23 reverted'])]);
  const simulator = { simulate: async (q: SimulationRequest) => {
    tried.push({ signature: (decodeFunctionData({ abi: HANDLE, data: q.data as Hex }).args[0] as { signature: Hex }).signature, overrides: Object.keys(q.stateOverrides ?? {}) });
    return { status: 'reverted' as const, returnData: failed, transfers: [] };
  } };
  const op = { chainId: 42161, entryPoint: EP6, nonce: 0n, callData: '0x' as Hex, callGasLimit: 100_000n, verificationGasLimit: 500_000n, preVerificationGas: 50_000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 0n, paymasterAndData: '0x' as Hex };
  const frakForm = (sig: Hex) => {
    const s = sig.slice(2);
    const offset = Number(BigInt(`0x${s.slice(74, 138)}`)), adl = parseInt(s.slice(266, 272), 16), cdl = parseInt(s.slice(272, 278), 16);
    const clientDataJSON = Buffer.from(s.slice(278 + adl * 2, 278 + adl * 2 + cdl * 2), 'hex').toString();
    return { mode: s.slice(0, 8), precompile: s.slice(8, 10), id: `0x${s.slice(10, 74)}`, challenge: clientDataJSON.slice(offset, offset + 43), clientDataJSON, adl };
  };
  await simulateOperation({ ...op, sender: EXISTING, initCode: '0x', signer: EXISTING }, { rpc: node, simulator } as never);
  const deployed = frakForm(tried[0].signature);
  assert.deepEqual({ mode: deployed.mode, precompile: deployed.precompile, id: deployed.id, adl: deployed.adl }, { mode: '00000000', precompile: '01', id, adl: 37 });
  assert.equal(deployed.challenge, Buffer.from(hash.slice(2), 'hex').toString('base64url'));
  assert.match(deployed.clientDataJSON, /"origin":"https:\/\/frak\.id"/);
  assert.ok(tried[0].overrides.includes('0x0000000000000000000000000000000000000100'), 'the P256 precompile stood in for');
  // Deploying: the passkey's id from the validator's enable data (id ‖ x ‖ y).
  tried.length = 0;
  const other = `0x${'dd'.repeat(32)}` as Hex;
  const data = encodeFunctionData({ abi: ABI, functionName: 'initialize', args: [FRAK, concatHex([other, `0x${'11'.repeat(32)}`, `0x${'22'.repeat(32)}`])] });
  await simulateOperation({ ...op, sender: NEW, initCode: concatHex([FACTORY, encodeFunctionData({ abi: ABI, functionName: 'createAccount', args: [KERNEL_V24, data, 0n] })]), signer: NEW }, { rpc: node, simulator } as never);
  assert.equal(frakForm(tried[0].signature).id, other);
});

test('Splits’ Smart Vault with two passkey signers: the first asserts over the light hash, the last over the operation’s', async () => {
  // Base, 2026-11-18: both assertions over the operation's hash, and the vault refused the first.
  const OP = '(address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature)';
  const HANDLE = parseAbi([`function simulateHandleOp(${OP} op, address target, bytes targetCallData)`]);
  const VAULT = '0x9e5666ff764a12619d270976da617354488860a2', HASH = `0x${'4a'.repeat(32)}` as Hex, PM = '0x2cc0c7981d846b9f2a16276556f6e8cb52bfb633';
  const passkeySigner = (k: number) => `0x${k.toString(16).padStart(64, '0')}${'77'.repeat(32)}`; // (slot1, slot2): a passkey's x, y
  const tried: Hex[] = [];
  const node = { has: () => true, call: async (_c: number, method: string, params: unknown[]) => {
    if (method === 'eth_getBlockByNumber') return { number: '0x10', baseFeePerGas: '0x1' };
    if (method === 'eth_maxPriorityFeePerGas') return '0x0';
    if (method === 'eth_getLogs') return [];
    if (method === 'eth_getCode') return `0x363d3d373d3d363d7f360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc545af43d6000803e6038573d6000fd5b3d6000f3`;
    if (method === 'eth_getStorageAt') return `0x${'00'.repeat(12)}15ec0fa66a0d96a64d67c58368641fbe9325f3fa`;
    if (method === 'eth_call') {
      const { to, data } = params[0] as { to: string; data: Hex };
      if (to === EP) return HASH; // getUserOpHash
      if (data.startsWith('0xb715be81') || data.startsWith('0xe75235b8')) return `0x${2n.toString(16).padStart(64, '0')}`; // getSignerCount, getThreshold
      return passkeySigner(Number(BigInt(`0x${data.slice(10)}`)) + 1); // getSigner(index)
    }
    throw new Error(`unexpected ${method}`);
  } };
  const failed = concatHex(['0x220266b6', encodeAbiParameters([{ type: 'uint256' }, { type: 'string' }], [0n, 'AA23 reverted'])]);
  const simulator = { simulate: async (q: SimulationRequest) => { tried.push((decodeFunctionData({ abi: HANDLE, data: q.data as Hex }).args[0] as { signature: Hex }).signature); return { status: 'reverted' as const, returnData: failed, transfers: [] }; } };
  const callData = '0x12345678' as Hex, nonce = 7n;
  await simulateOperation({ chainId: 8453, entryPoint: EP, sender: VAULT, nonce, initCode: '0x', callData, callGasLimit: 100_000n, verificationGasLimit: 500_000n, preVerificationGas: 50_000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 0n,
    paymasterAndData: concatHex([PM, `0x${'00'.repeat(32)}`]), signer: VAULT }, { rpc: node, simulator } as never);
  const GAS = { name: 'gasLimits', type: 'tuple', components: ['maxPriorityFeePerGas', 'preVerificationGas', 'callGasLimit', 'verificationGasLimit'].map(name => ({ name, type: 'uint256' }))
    .concat([{ name: 'paymaster', type: 'address' }, { name: 'paymasterVerificationGasLimit', type: 'uint256' }, { name: 'paymasterPostOpGasLimit', type: 'uint256' }]) };
  const [sig] = decodeAbiParameters([{ type: 'tuple', components: [GAS, { name: 'signatures', type: 'tuple[]', components: [{ name: 'signerIndex', type: 'uint8' }, { name: 'signatureData', type: 'bytes' }] }] }] as const, `0x${tried[0].slice(4)}`) as unknown as [{ gasLimits: Record<string, unknown>; signatures: { signerIndex: number; signatureData: Hex }[] }];
  const challenge = (data: Hex) => JSON.parse((decodeAbiParameters([{ type: 'tuple', components: [{ name: 'a', type: 'bytes' }, { name: 'c', type: 'string' }, { name: 'i', type: 'uint256' }, { name: 't', type: 'uint256' }, { name: 'r', type: 'uint256' }, { name: 's', type: 'uint256' }] }], data)[0] as { c: string }).c).challenge;
  const max = (1n << 256n) - 1n;
  const light = keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'tuple', components: [{ type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'address' }, { type: 'uint256' }, { type: 'uint256' }] }, { type: 'address' }, { type: 'uint256' }],
    [keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }, { type: 'bytes32' }], [VAULT, nonce, keccak256(callData)])), [max, max, max, max, PM, max, max], EP, 8453n]));
  assert.equal(sig.signatures.length, 2);
  assert.equal(challenge(sig.signatures[0].signatureData), Buffer.from(light.slice(2), 'hex').toString('base64url'));
  assert.equal(challenge(sig.signatures[1].signatureData), Buffer.from(HASH.slice(2), 'hex').toString('base64url'));
});

test('Gemini’s wallet (HorizonNexus, through ZeroDev’s WebAuthn validator): a passkey’s assertion in ZeroDev’s form, verified in Solidity unless something says otherwise', async () => {
  const { DAIMO_P256_VERIFIER } = await import('../src/erc4337-sim.ts');
  // HorizonNexus's address runs what its validation comes to (ZeroDev's validator's checks on the signature as it
  // is: KernelPasskey's), behind an ERC-1967 proxy as its accounts are.
  const HORIZON_NEXUS = '0x00000000029d9c8b864dd51d6bb0d99fb72d650b', WEBAUTHN = '7ab16ff354acb328452f1d445b3ddee9a91e9e69';
  await chain.putCode(HORIZON_NEXUS, `0x${compiled('KernelPasskey').evm.deployedBytecode.object}`);
  const wallet = await chain.deploy('Proxy1967', 'address', [HORIZON_NEXUS]);
  await chain.exec(wallet, encodeFunctionData({ abi: parseAbi(['function init(address,uint256,uint256)']), functionName: 'init', args: [EP, 0x65a2fa44daad46eab0278703edb6c4dcf5e30b8a9aec09fdc71a56f52aa392e4n, 0x4a7a9e4604aa36898209997288e902ac544a555e4b5e0a9efef2b59233f3f437n] }));
  await funded(wallet);
  // (Daimo's verifier here accepts nothing: the stand-in runs it, then answers the stub.)
  await chain.putCode(DAIMO_P256_VERIFIER, '0x600060005260206000f3' as Hex);
  // Its nonce as its wallet builds it (Nexus's layout): three bytes of its own, the mode, the validator, the sequence.
  const named = `0xd26b6300${WEBAUTHN}${'0'.repeat(16)}`;
  for (const nonce of [named, '0x0']) {
    const p = await preview(operation({ sender: wallet, nonce }), wallet);
    assert.match(wholeNote(p), /a passkey's assertion over the operation's hash/, nonce);
    assert.doesNotMatch(wholeNote(p), /doesn't accept/, nonce);
    assert.deepEqual(usdcChange(p), ['out 50'], nonce);
    // No earlier operation of the account's and no stub to say how its wallet verifies: Gemini's way, said as taken.
    assert.match(p.decoding.notes.join(' | '), /It is taken to use a verifier contract \(P-256 in Solidity\), as Gemini's wallet did in all 17 of its operations on Arbitrum One over 28 hours \(2026-11-30\)\. If it uses the chain's P-256 precompile instead, the operation takes about 335,000 gas less than shown\./, nonce);
  }
  // Another validator named in its nonce isn't stood in for: the plain stand-in, which this account's validation reverts on.
  const other = await preview(operation({ sender: wallet, nonce: `0xd26b6300${'ab'.repeat(20)}${'0'.repeat(16)}` }), wallet);
  assert.match(other.decoding.notes.join(' | '), /validation reverts on a stand-in for the signature/);
});

test('Definitive’s account (a Solady beacon proxy): the signer’s address before its signature, and anyone it doesn’t list refused', async () => {
  const { createAddressFromString: at, hexToBytes: toBytes } = await import('@ethereumjs/util');
  const IMPLEMENTATION = '0x000000003e6b7c98504bea19cd1a5a064522499b', BEACON = '0x000000005ae5f42270cdf0e41960840e7fb1b2dc', ACCOUNT = '0x00000000000000000000000000000000def1acc0';
  const signer = privateKeyToAccount(`0x${'d7'.repeat(32)}`);
  await chain.putCode(IMPLEMENTATION, `0x${compiled('NamedSignerAccount').evm.deployedBytecode.object}`);
  // The beacon answers implementation() (any call) with that address; the account is Solady's beacon proxy, its beacon in the ERC-1967 beacon slot.
  await chain.putCode(BEACON, `0x73${IMPLEMENTATION.slice(2)}60005260206000f3`);
  await chain.putCode(ACCOUNT, '0x363d3d373d3d363d602036600436635c60da1b60e01b36527fa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50545afa5036515af43d6000803e604d573d6000fd5b3d6000f3');
  await chain.evm.stateManager.putStorage(at(ACCOUNT), toBytes('0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50'), toBytes(BEACON as Hex));
  await chain.exec(ACCOUNT, encodeFunctionData({ abi: parseAbi(['function init(address,address)']), functionName: 'init', args: [EP, signer.address] }));
  await funded(ACCOUNT);
  // It pays no prefund from its balance: its operations run on its deposit at the EntryPoint.
  await chain.setBalance('0xde9100000000000000000000000000000000d001', 10n * E);
  await chain.exec(EP, encodeFunctionData({ abi: parseAbi(['function depositTo(address)']), functionName: 'depositTo', args: [ACCOUNT] }), '0xde9100000000000000000000000000000000d001', E);
  const op = operation({ sender: ACCOUNT });
  // Asked of a key it lists: the stand-in names it, the account takes it, and the calls run.
  const p = await preview(op, signer.address.toLowerCase());
  assert.match(wholeNote(p), /whole operation was simulated as EntryPoint v0\.7 runs it/);
  assert.doesNotMatch(wholeNote(p), /doesn't accept/);
  assert.deepEqual(usdcChange(p), ['out 50']);
  // The form itself: abi.encode(the signer, the stand-in).
  const run = await simulateOperation({ chainId: 999, entryPoint: EP, sender: ACCOUNT, nonce: 0n, initCode: '0x', callData: sendUsdc, callGasLimit: 200_000n, verificationGasLimit: 200_000n, preVerificationGas: 50_000n, maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n, paymasterAndData: '0x', signer: signer.address.toLowerCase() }, { ...deps, writtenStandIns: true });
  const [{ signature }] = (decodeFunctionData({ abi: parseAbi(['struct PackedUserOperation { address sender; uint256 nonce; bytes initCode; bytes callData; bytes32 accountGasLimits; uint256 preVerificationGas; bytes32 gasFees; bytes paymasterAndData; bytes signature; }', 'function simulateHandleOp(PackedUserOperation op, address target, bytes targetCallData)', 'function handleOps(PackedUserOperation[] ops, address beneficiary)']), data: run!.requests![0].data as Hex }).args as unknown as [{ signature: Hex }[] | { signature: Hex }]).flat() as { signature: Hex }[];
  assert.equal(signature, encodeAbiParameters([{ type: 'address' }, { type: 'bytes' }], [signer.address, STUB_SIGNATURE]));
  // Asked of a key it doesn't list: its validation reverts (as the account's does on-chain), and only the calls are simulated.
  const stranger = await preview(op, KEY);
  assert.match(stranger.decoding.notes.join(' | '), /validation reverts on a stand-in for the signature \(AA23 reverted[^)]*\), so only its calls were simulated/);
});

test('Circle’s account for EIP-7702: a time the signature is good until, then the account’s own signature', async () => {
  // OP Mainnet, 2026-12-02: 14 of 80 EntryPoint v0.7 operations in a scheduled replay were this account's, and the
  // account turned the plain stand-in away each time. Its code as it behaves on-chain, at its address, and an
  // account delegating to it (EIP-7702): the account is its own one owner.
  const CIRCLE_7702 = '0x4caeaa1509795fe3fad3300bf2ac791e7985bc85', ACCOUNT = '0x18a017da03e9ef7b1830233ea57d580029cb7afc', WEEK = '0x00006b18a714';
  await chain.putCode(CIRCLE_7702, `0x${compiled('ExpiringSelfOwnedAccount').evm.deployedBytecode.object}`);
  await chain.putCode(ACCOUNT, `0xef0100${CIRCLE_7702.slice(2)}` as Hex);
  await funded(ACCOUNT);
  const run = (m: Record<string, unknown> = {}) => simulateOperation({ chainId: 999, entryPoint: EP, sender: ACCOUNT, nonce: 0n, initCode: '0x', callData: sendUsdc, callGasLimit: 200_000n, verificationGasLimit: 200_000n, preVerificationGas: 50_000n, maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n, paymasterAndData: '0x', ...m } as never, { ...deps, writtenStandIns: true });
  const OPS = parseAbi(['struct PackedUserOperation { address sender; uint256 nonce; bytes initCode; bytes callData; bytes32 accountGasLimits; uint256 preVerificationGas; bytes32 gasFees; bytes paymasterAndData; bytes signature; }', 'function simulateHandleOp(PackedUserOperation op, address target, bytes targetCallData)', 'function handleOps(PackedUserOperation[] ops, address beneficiary)']);
  const signed = (r: NonNullable<Awaited<ReturnType<typeof run>>>) => { const d = decodeFunctionData({ abi: OPS, data: r.requests!.at(-1)!.data as Hex }); return (d.functionName === 'handleOps' ? d.args[0][0] : d.args[0]).signature; };
  // Asked to sign with nothing supplied: the whole operation runs, the account taking the stand-in as its own.
  const p = await preview(operation({ sender: ACCOUNT }), ACCOUNT);
  assert.match(wholeNote(p), /whole operation was simulated as EntryPoint v0\.7 runs it/);
  assert.doesNotMatch(wholeNote(p), /doesn't accept/);
  assert.deepEqual(usdcChange(p), ['out 50']);
  // The form: six bytes of a time (the last second four bytes hold), then the stand-in.
  const plain = (await run())!;
  assert.deepEqual([plain.executed, plain.account?.signatureFailed, signed(plain)], [true, false, concatHex(['0x0000ffffffff', STUB_SIGNATURE])]);
  // A signature supplied in that form says the time its wallet names: kept, whichever way the stand-in is made.
  const supplied = (await run({ signature: concatHex([WEEK, `0x${'11'.repeat(32)}`, `0x${'22'.repeat(32)}`, '0x1b']) }))!;
  assert.deepEqual([supplied.executed, supplied.account?.signatureFailed, signed(supplied).slice(0, 14)], [true, false, WEEK]);
  // One naming no time is not this account's form (it refuses 0): the stand-in's own time, not the supplied 0.
  const zero = (await run({ signature: concatHex(['0x000000000000', `0x${'11'.repeat(32)}`, `0x${'22'.repeat(32)}`, '0x1b']) }))!;
  assert.deepEqual([zero.executed, zero.account?.signatureFailed], [true, false]);
  // Asked of another key than the account's own: the account refuses it, and the preview says who signs.
  const stranger = await preview(operation({ sender: ACCOUNT }), KEY);
  assert.match(stranger.decoding.notes.join(' | '), /its one owner is the account itself \(an EIP-7702 account, signing with its own key\), which isn't the signer asked/);
});

test('Circle’s account for EIP-7702 is asked for typed data: the operation by its hash, the code it runs and a time, previewed as the operation where the wallet supplies it', async () => {
  const CIRCLE_7702 = '0x4caeaa1509795fe3fad3300bf2ac791e7985bc85';
  const types = { CircleSingleOwner7702AccountUserOp: [{ name: 'userOpHash', type: 'bytes32' }, { name: 'delegate', type: 'address' }, { name: 'validUntil', type: 'uint48' }] } as const;
  const typed = (account: string, chainId: number, hash: Hex, validUntil: number, more: Record<string, unknown> = {}) => ({ domain: { name: 'Circle_SingleOwner7702Account', version: '1.0.0', chainId, verifyingContract: account as Hex }, types, primaryType: 'CircleSingleOwner7702AccountUserOp' as const,
    message: { userOpHash: hash, delegate: CIRCLE_7702 as Hex, validUntil, ...more } });
  // The digest of this typed data is what the account's code recovers its own address from: for an operation mined
  // on OP Mainnet (block 160,287,087), the digest the delegate's code handed ecrecover, run on that operation.
  assert.equal(hashTypedData(typed('0x18a017DA03e9eF7b1830233eA57D580029CB7AFC', 10, '0x28bf0a6db5adc9786625df4a93db5408cdfa73b3a174cc881dfaf5d14401f116', 0x6b18a714)), '0xf48aa253a1e8404d2eb8180910d5807efe7713795cefea6e37f038758943c20c');

  // An account of a key's own, delegated to the code (as it behaves on-chain) on the test chain.
  const key = privateKeyToAccount(`0x${'c1'.repeat(32)}`), ACCOUNT = key.address.toLowerCase(), week = Math.floor(NOW / 1000) + 7 * 86_400;
  await chain.putCode(CIRCLE_7702, `0x${compiled('ExpiringSelfOwnedAccount').evm.deployedBytecode.object}`);
  await chain.putCode(ACCOUNT, `0xef0100${CIRCLE_7702.slice(2)}` as Hex);
  await funded(ACCOUNT);
  const op = operation({ sender: ACCOUNT }), hash = userOpHash(readOperation(op, '0.7')!, EP, 999, '0.7');
  const ask = (data: unknown, context: Record<string, unknown> = { userOperation: { entryPoint: EP, operation: op } }, signer = ACCOUNT) => previewRequest({ method: 'eth_signTypedData_v4', params: [signer, JSON.stringify(data)] }, { now: NOW, chainId: 999, ...context }, deps);
  const codes = (p: Preview) => p.warnings.map(w => w.code);

  // With the operation supplied, and hashing to what the message names: the operation itself, run whole.
  const p = await ask(typed(ACCOUNT, 999, hash, week));
  assert.deepEqual([p.decoding.decoder, p.kind], ['circle_7702_user_operation', 'typed_data']);
  assert.match(wholeNote(p), /whole operation was simulated as EntryPoint v0\.7 runs it/);
  assert.doesNotMatch(wholeNote(p), /doesn't accept/);
  assert.deepEqual(usdcChange(p), ['out 50']);
  assert.ok(p.details.some(d => d.label === 'Signature good until' && d.raw === String(week)), 'the time it is good until');
  assert.deepEqual(p.details.find(d => d.label === 'UserOperation hash')?.value, hash);
  assert.deepEqual(codes(p).filter(c => /circle7702|userop_hash/.test(c)), []);
  // The key's signature over it, behind the six bytes of that time, is one the account's code takes: it hands the time back.
  const signature = concatHex([numberToHex(week, { size: 6 }), await key.signTypedData(typed(ACCOUNT, 999, hash, week))]);
  const OP = '(address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature)';
  const packed = { sender: ACCOUNT as Hex, nonce: 0n, initCode: '0x' as Hex, callData: sendUsdc, accountGasLimits: `0x${(0x30d40).toString(16).padStart(32, '0')}${(0x30d40).toString(16).padStart(32, '0')}` as Hex, preVerificationGas: 0xc350n, gasFees: `0x${(0x3b9aca00).toString(16).padStart(32, '0')}${(0x77359400).toString(16).padStart(32, '0')}` as Hex, paymasterAndData: '0x' as Hex, signature };
  const validate = (sig: Hex) => deps.rpc!.call(999, 'eth_call', [{ from: EP, to: ACCOUNT, data: encodeFunctionData({ abi: parseAbi([`function validateUserOp(${OP} op, bytes32 hash, uint256 missing) returns (uint256)`]), functionName: 'validateUserOp', args: [{ ...packed, signature: sig }, hash, 0n] }) }, 'latest']);
  assert.equal(BigInt(String(await validate(signature))), BigInt(week) << 160n);
  // (Another time than the one signed, and the same signature fails.)
  assert.equal(BigInt(String(await validate(concatHex([numberToHex(week + 1, { size: 6 }), `0x${signature.slice(14)}`])))), 1n);

  // The message alone says nothing of what the operation does.
  const blind = await ask(typed(ACCOUNT, 999, hash, week), {});
  assert.deepEqual([blind.decoding.decoder, blind.decoding.status, blind.title, codes(blind).includes('userop_hash_only'), blind.assetChanges.length], ['circle_7702_user_operation', 'opaque', 'Sign a UserOperation by its hash', true, 0]);
  // Another operation supplied than the one hashed: not what the app shows.
  const other = await ask(typed(ACCOUNT, 999, `0x${'ab'.repeat(32)}`, week));
  assert.deepEqual([other.warnings.find(w => w.code === 'userop_hash_mismatch')?.severity, other.assetChanges.length], ['danger', 0]);
  // No time, a time past, and one years off.
  assert.ok(codes(await ask(typed(ACCOUNT, 999, hash, 0))).includes('circle7702_no_expiry'));
  // (A time past is said once: by the operation's own run where there is one, by the message where there isn't.)
  const late = await ask(typed(ACCOUNT, 999, hash, Math.floor(NOW / 1000) - 60)), lateBlind = await ask(typed(ACCOUNT, 999, hash, Math.floor(NOW / 1000) - 60), {});
  assert.deepEqual([codes(late).filter(c => /expired/.test(c)).length, codes(lateBlind).filter(c => /expired/.test(c))], [1, ['circle7702_expired']]);
  assert.ok(codes(await ask(typed(ACCOUNT, 999, hash, Math.floor(NOW / 1000) + 3 * 366 * 86_400))).includes('circle7702_long_lived'));
  // Asked of another key than the account's own, another code than the account runs, another domain than the code hashes.
  assert.ok(codes(await ask(typed(ACCOUNT, 999, hash, week), undefined, KEY)).includes('circle7702_other_account'));
  assert.ok(codes(await ask(typed(ACCOUNT, 999, hash, week, { delegate: `0x${'d0'.repeat(20)}` }))).includes('circle7702_other_delegate'));
  assert.ok(codes(await ask({ ...typed(ACCOUNT, 999, hash, week), domain: { name: 'Circle_SingleOwner7702Account', version: '2.0.0', chainId: 999, verifyingContract: ACCOUNT } })).includes('circle7702_other_domain'));
  // Another shape under the same name isn't what the code hashes: shown as any typed data is.
  const reshaped = await ask({ ...typed(ACCOUNT, 999, hash, week), types: { CircleSingleOwner7702AccountUserOp: [{ name: 'userOpHash', type: 'bytes32' }, { name: 'validUntil', type: 'uint48' }] }, message: { userOpHash: hash, validUntil: week } });
  assert.notEqual(reshaped.decoding.decoder, 'circle_7702_user_operation');
});
