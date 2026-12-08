// Safe multisig owner signatures: EIP-712 SafeTx (domain: the chain and the Safe itself), SafeMessage, and SafeOp
// (ERC-4337 operations through Safe's 4337 module). See src/safe.ts.
import { concatHex, decodeAbiParameters, hexToBytes, keccak256, type Hex } from 'viem';
import { formatTimestamp, PreviewBuilder, sameAddress, shortAddress } from '../format.ts';
import { chainName } from '../chains.ts';
import { describeSafeTx, reportConfigChanges, safeOutcome, viaExecTransaction, type SafeExecution } from '../safe.ts';
import { mergeOverrides, NodeFailure, simulateExecution, simulateOperation, STUB_SIGNATURE, stubSignature } from '../erc4337-sim.ts';
import { approvalsFor, config as safeConfig, keyedOwners, keyListOwnerOf, readConfig, reads, safeSetupOf, safeSignatures, safeWebAuthnStub, passkeyOwnerVerifiers, thresholdSigners, ZEAL_CHROME_MEMBER, zealFormAssumed, zealStandIn } from '../safe-sim.ts';
import { callerOverrides, decodeTransaction, warnOverridden } from '../evm/transaction.ts';
import { unsimulated } from '../evm/effects.ts';
import { gasDetails, nodeFailed, nonceCheck, paymasterOf, reportRun } from './user-operation.ts';
import { big, domainChainId, str, typedDataDigest, type TypedAdapter, type TypedEnv } from './common.ts';
import { combineChanges, type OperationChanges } from '../operation-changes.ts';
import type { Dependencies } from '../types.ts';

const ZERO = '0x0000000000000000000000000000000000000000';

export const safeTxAdapter: TypedAdapter = async (data, env) => {
  if (data.primaryType === 'SafeMessage') return safeMessage(data, env);
  if (data.primaryType === 'SafeOp') return safeOp(data, env);
  if (data.primaryType === 'MerkleTreeRoot') return merkleTreeRoot(data, env);
  if (data.primaryType !== 'SafeTx') return null;
  const m = data.message;
  const safe = str(data.domain.verifyingContract).toLowerCase();
  const chainId = domainChainId(data) ?? env.context.chainId ?? null;
  const value = big(m.value), safeTxGas = big(m.safeTxGas) ?? 0n, baseGas = big(m.baseGas ?? m.dataGas) ?? 0n, gasPrice = big(m.gasPrice) ?? 0n, operation = Number(big(m.operation) ?? 0n), nonce = big(m.nonce) ?? undefined;
  if (!/^0x[0-9a-f]{40}$/.test(safe) || chainId === null || value === null) return null;
  // A number that is there and doesn't read (the operation above all: whether the call is a delegatecall) isn't
  // taken for zero: the request is shown field by field, as any typed data is.
  if (['operation', 'safeTxGas', 'baseGas', 'dataGas', 'gasPrice', 'nonce'].some(k => m[k] !== undefined && m[k] !== null && big(m[k]) === null)) return null;
  const b = new PreviewBuilder();
  const t = { safe, to: str(m.to), value, data: (str(m.data) || '0x') as `0x${string}`, operation, safeTxGas, baseGas, gasPrice, gasToken: str(m.gasToken) || '0x0000000000000000000000000000000000000000', refundReceiver: str(m.refundReceiver) || '0x0000000000000000000000000000000000000000', nonce };
  const r = await describeSafeTx(t, chainId, { deps: env.deps, context: env.context }, b, viaExecTransaction(t, chainId, { deps: env.deps, context: env.context }, b, { executor: env.signer }));
  // Not run, as the Safe runs it or as its calls in order, where there was a simulator to: shown from its decoded
  // calls, and said to be.
  if (env.deps.simulator && !r.simulated) unsimulated(b, env.deps, chainId, 'Safe transaction', r.failed);
  // Is the signer an owner, and is this the Safe's next transaction?
  const rpc = env.deps.rpc;
  if (rpc?.has(chainId)) {
    try {
      const current = BigInt(String(await rpc.call(chainId, 'eth_call', [{ to: safe, data: '0xaffed0e0' }, 'latest'])));
      if (nonce !== undefined && nonce < current) b.warn('info', 'safe_nonce_used', `The Safe's nonce is already ${current}: a transaction with nonce ${nonce} has been executed, so this one can't be.`);
      else if (nonce !== undefined && nonce > current) b.note(`${nonce - current} other Safe transaction${nonce - current === 1n ? '' : 's'} must run before this one (the Safe is at nonce ${current}).`);
      await ownerCheck(safe, chainId, env, b);
    } catch { /* not a readable Safe */ }
  }
  b.note('This is an off-chain owner signature; it costs no gas. Once enough owners have signed, anyone can execute the transaction.');
  return { title: `Safe transaction: ${r.title}`, summary: r.summary, decoder: 'safe_tx', status: r.status, b, network: { kind: 'evm', chainId, name: chainName(chainId) }, assetChanges: r.assetChanges };
};

/** Whether `address` has code of its own: not an EIP-7702 delegation, whose account still signs with its key. False where unreadable. */
async function hasOwnCode(deps: Dependencies, chainId: number, address: string): Promise<boolean> {
  if (!deps.rpc?.has(chainId)) return false;
  try {
    const code = String(await deps.rpc.call(chainId, 'eth_getCode', [address, 'latest']));
    return code.length > 2 && !/^0xef0100[0-9a-f]{40}$/i.test(code);
  } catch { return false; }
}

/**
 * A SafeMessage: an owner's approval of a message in the Safe's name (once enough owners sign, the Safe's ERC-1271
 * isValidSignature accepts it). The message is usually the hash of what the Safe is signing, which can't be read back.
 */
const safeMessage: TypedAdapter = async (data, env) => {
  const safe = str(data.domain.verifyingContract).toLowerCase();
  const chainId = domainChainId(data) ?? env.context.chainId ?? null;
  const raw = str((data.message as Record<string, unknown>).message);
  if (!/^0x[0-9a-f]{40}$/.test(safe)) return null;
  const b = new PreviewBuilder().detail('Safe', safe, safe);
  const hex = /^0x([0-9a-fA-F]{2})*$/.test(raw) ? raw : null;
  let text: string | null = null;
  // Text, when the bytes are UTF-8 with no control characters (as message.ts reads personal_sign messages).
  if (hex && hex.length !== 66 && hex.length > 2) { try { const t = new TextDecoder('utf-8', { fatal: true }).decode(hexToBytes(hex as `0x${string}`)); if (!/[\u0000-\u0008\u000e-\u001f\u007f]/.test(t)) text = t; } catch { /* not text */ } }
  b.detail(text ? 'Message' : hex?.length === 66 ? 'Message hash' : 'Message', text ?? raw);
  b.warn('info', 'safe_sign_message', `Once enough owners sign this, contracts that check the Safe's signature (ERC-1271) accept the message as signed by the Safe ${shortAddress(safe)}.`);
  if (hex?.length === 66) b.note("The message is a 32-byte hash, so what the Safe is signing can't be read from it: check it in the app that asked.");
  return { title: `Sign a message as the Safe ${shortAddress(safe)}`, summary: 'Approves a message in the Safe\'s name (ERC-1271), as one of its owners.', decoder: 'safe_message', status: text ? 'full' : 'partial', b, network: chainId !== null ? { kind: 'evm', chainId, name: chainName(chainId) } : null };
};

async function ownerCheck(safe: string, chainId: number, env: TypedEnv, b: PreviewBuilder): Promise<void> {
  if (!env.signer || !env.deps.rpc?.has(chainId)) return;
  const owner = BigInt(String(await env.deps.rpc.call(chainId, 'eth_call', [{ to: safe, data: `0x2f54bf6e${env.signer.slice(2).padStart(64, '0')}` }, 'latest'])));
  if (owner !== 0n) return;
  // Not an owner itself, but a key on the list of an owner that is a key list (KeyListSigner): the list signs for the
  // Safe with any of its keys' signatures, so this one counts as that owner's.
  let list: string | undefined;
  try {
    const [owners] = decodeAbiParameters([{ type: 'address[]' }], String(await env.deps.rpc.call(chainId, 'eth_call', [{ to: safe, data: '0xa0e67e2b' }, 'latest'])) as Hex);
    list = await keyListOwnerOf(env.deps, chainId, owners.map(o => o.toLowerCase()), env.signer);
  } catch { /* owners not read: taken as no list's key */ }
  if (list) b.note(`${shortAddress(env.signer)} isn't an owner of this Safe itself: it is a key on the list of the owner ${shortAddress(list)}, a key list (KeyListSigner) that signs for the Safe with any of its keys' signatures. Its signature counts as that owner's for as long as it is listed.`);
  else b.warn('caution', 'safe_not_owner', `${shortAddress(env.signer)} is not an owner of this Safe, so its signature doesn't count towards the threshold.`);
}

/**
 * ERC-4337 modules for Safe accounts. The domain is the module; the SafeOp's own fields name the Safe and the
 * EntryPoint. Safe's own (safe-global/safe-modules v0.3.0, and v0.2.0 verified on Sourcify) are at the same address
 * on Ethereum, Arbitrum One and HyperEVM (checked with SUPPORTED_ENTRYPOINT()). Safe4337MultiChainSignatureModule,
 * verified on Sourcify and used by Safes on EntryPoint v0.9, is at the same address on Ethereum and Arbitrum One; its
 * signatures start with the depth of a Merkle tree (0 for a single operation; see merkleTreeRoot).
 */
export const SAFE_4337_MODULES: Record<string, { version: string; entryPoint: string; entryPointName: string; /** Before the validity window in the operation's signature. */ signaturePrefix?: string; multiChain?: boolean }> = {
  '0x75cf11467937ce3f2f357ce24ffc3dbf8fd5c226': { version: 'Safe4337Module v0.3.0', entryPoint: '0x0000000071727de22e5e9d8baf0edac6f37da032', entryPointName: 'EntryPoint v0.7' },
  '0xa581c4a4db7175302464ff3c06380bc3270b4037': { version: 'Safe4337Module v0.2.0', entryPoint: '0x5ff137d4b0fdcd49dca30c7cf57e578a026d2789', entryPointName: 'EntryPoint v0.6' },
  '0x22939e839e3c0f479b713eaf95e0df128554aead': { version: 'Safe4337MultiChainSignatureModule', entryPoint: '0x433709009b8330fda32311df1c2afa402ed8d009', entryPointName: 'EntryPoint v0.9', signaturePrefix: '00', multiChain: true },
};
/** The only calls the module lets an operation make: executeUserOp and executeUserOpWithErrorString(to, value, data, operation). */
const EXECUTE = ['0x7bb37428', '0x541d63c8'];

/**
 * A SafeOp: an owner's signature for an ERC-4337 operation of the Safe (Safe4337Module). Once enough owners sign,
 * a bundler submits it and the module runs its call with execTransactionFromModule, as the Safe itself: so the
 * call is previewed exactly as a Safe transaction would be (batches, delegatecalls, simulation from the Safe).
 */
const safeOp: TypedAdapter = async (data, env) => {
  const m = data.message;
  const module = str(data.domain.verifyingContract).toLowerCase();
  const chainId = domainChainId(data) ?? env.context.chainId ?? null;
  const safe = str(m.safe).toLowerCase();
  const callData = (str(m.callData) || '0x').toLowerCase() as Hex;
  if (!/^0x[0-9a-f]{40}$/.test(safe) || chainId === null) return null;
  const known = SAFE_4337_MODULES[module];
  const entryPoint = str(m.entryPoint).toLowerCase();
  const b = new PreviewBuilder();
  b.detail('Module', known ? `${known.version} (${module})` : module, module);
  if (!known) b.warn('caution', 'unknown_safe_module', `${shortAddress(module)} is not a known ERC-4337 module for Safe accounts, though the request is shaped like one. Only sign operations for the module your Safe has enabled.`);
  b.detail('EntryPoint', known && sameAddress(entryPoint, known.entryPoint) ? `${known.entryPointName} (${entryPoint})` : entryPoint, entryPoint);
  if (known && !sameAddress(entryPoint, known.entryPoint)) b.warn('caution', 'safe_op_entrypoint_mismatch', `${known.version} only works with ${known.entryPointName} (${shortAddress(known.entryPoint)}), not ${shortAddress(entryPoint)}: the module won't accept this signature.`);

  const nonce = big(m.nonce);
  if (nonce !== null) b.detail('Operation nonce', `${nonce & ((1n << 64n) - 1n)} (key ${nonce >> 64n})`, nonce.toString());
  if (known && sameAddress(entryPoint, known.entryPoint)) await nonceCheck(b, env, chainId, entryPoint, safe, nonce);
  const initCode = (str(m.initCode) || '0x').toLowerCase();
  const deploys = initCode.length >= 42;
  if (deploys) b.detail('Account setup', `deploys the Safe first, with factory ${shortAddress(`0x${initCode.slice(2, 42)}`)}`, `0x${initCode.slice(2, 42)}`);
  const validAfter = big(m.validAfter) ?? 0n, validUntil = big(m.validUntil) ?? 0n;
  if (validAfter > 0n) b.detail('Valid from', formatTimestamp(Number(validAfter) * 1000));
  b.detail('Valid until', validUntil === 0n ? 'no expiry' : formatTimestamp(Number(validUntil) * 1000));
  if (validUntil > 0n && Number(validUntil) * 1000 < env.now) b.warn('info', 'safe_op_expired', 'This operation has expired, so it can no longer be submitted.');

  // Gas: v0.3.0 (EntryPoint v0.7) packs the paymaster's own gas limits after its address; v0.2.0 (v0.6) doesn't.
  const v06 = known?.entryPointName === 'EntryPoint v0.6';
  const pm = paymasterOf((str(m.paymasterAndData) || '0x').toLowerCase(), !v06);
  const verification = big(m.verificationGasLimit), call = big(m.callGasLimit), preVerification = big(m.preVerificationGas), maxFee = big(m.maxFeePerGas), maxPriority = big(m.maxPriorityFeePerGas);
  if (verification !== null && call !== null && preVerification !== null && maxFee !== null && maxPriority !== null) {
    gasDetails(b, { verification, call, preVerification, maxFee, maxPriority, ...pm, v06 }, chainId);
  }

  // The call: always executeUserOp(WithErrorString)(to, value, data, operation); the module rejects anything else.
  let r: Omit<Awaited<ReturnType<typeof describeSafeTx>>, 'simulated' | 'failed'>;
  let decoded: readonly unknown[] | null = null;
  if (EXECUTE.includes(callData.slice(0, 10))) { try { decoded = decodeAbiParameters([{ type: 'address' }, { type: 'uint256' }, { type: 'bytes' }, { type: 'uint8' }], `0x${callData.slice(10)}`); } catch { decoded = null; } }
  if (decoded) {
    const [to, value, inner, operation] = decoded as [string, bigint, Hex, number];
    // Run as the EntryPoint runs it: the EntryPoint calls the Safe, whose fallback handler (the module) has it
    // execute the call with execTransactionFromModule. Deploys the Safe first when the operation does.
    // With the state the caller set (context.stateOverrides), beneath the stand-ins the runs need; the Safe's
    // configuration before it is read in that state too, as the run's after it is.
    const overrides = callerOverrides(env.context);
    const execution: SafeExecution = async watch => {
      // The whole operation as the EntryPoint runs it: the module's validation (with the owners' signatures stood in
      // for), the call, gas and any paymaster, then the Safe's configuration read again.
      if (known && sameAddress(entryPoint, known.entryPoint) && nonce !== null && verification !== null && call !== null && preVerification !== null && maxFee !== null && maxPriority !== null) {
        const before = deploys ? undefined : await readConfig(env.deps, chainId, safe, overrides);
        const digest = typedDataDigest(data);
        // The signing owner (or, if the signer isn't one, the first) signs with the ECDSA stand-in, which the replaced
        // ecrecover attributes to them, so the Safe's check costs what it will; any others the threshold needs approve.
        // (A signer that isn't an owner but is on the key list of one signs as that owner: see `keyed`, below.)
        const asc = (a: string, z: string) => (BigInt(a) < BigInt(z) ? -1 : 1), me = env.signer?.toLowerCase();
        const mineOf = async (owners: readonly string[]) => (me && owners.includes(me) ? me : (me && await keyListOwnerOf(env.deps, chainId, owners, me)) || [...owners].sort(asc)[0]);
        const owner = before && await mineOf(before.owners);
        // A Safe the operation deploys has no approvals to set (no storage can be put where it will be created): its
        // owners and threshold come from its setup, and each owner the threshold needs signs with a stand-in of its
        // own (the signing owner's first), which the replaced ecrecover attributes to them.
        const setup = deploys ? safeSetupOf(initCode) : null;
        const primary = setup && await mineOf(setup.owners);
        // A passkey owner signs as a contract: a WebAuthn assertion, which the P-256 verifier its passkey names accepts
        // after running its real check (so the check costs what it will). Through Safe's WebAuthn shared signer (the
        // passkey in the Safe's storage), or through the passkey's own signer contract (SafeWebAuthnSignerProxy): an
        // ECDSA stand-in for that owner left out the check, a P-256 verification in Solidity, and SafeOps came out
        // 44-51% low (Ethereum, Base, Polygon; about 225,000 gas).
        const signingOwner = owner ?? primary;
        const verifiers = signingOwner ? await passkeyOwnerVerifiers(env.deps, chainId, signingOwner, safe, deploys ? initCode : undefined) : null;
        // A Zeal passkey owner checks the passkey's P-256 signature itself (FreshCryptoLib, in Solidity), with no
        // verifier to stand in at: it signs a real assertion, by a passkey made up for the run, in the form its wallet
        // signed the Safe's last operation in (see zealStandIn). With the ECDSA stand-in its check never ran, and a
        // SafeOp on Ethereum came out 72% low (205,000 gas of 734,000).
        const zeal = !verifiers && signingOwner && digest ? await zealStandIn(env.deps, chainId, signingOwner, { safe, hash: digest as Hex, singleton: before?.singleton, ...(deploys && { initCode }), entryPoints: [entryPoint], signaturesAt: (known.signaturePrefix?.length ?? 0) / 2 + 12 }) : null;
        const passkey = verifiers ? safeWebAuthnStub() : zeal?.contract;
        // An owner with code that is neither signs through its own check (isValidSignature), which nothing here
        // stands in for. The Safe takes the ECDSA stand-in for it all the same (it recovers an address, and doesn't
        // ask whether that address has code), so the run validates without that owner's check: said, below.
        const signing = setup && primary && setup.threshold <= 16n ? [primary, ...[...setup.owners].sort(asc).filter(o => o !== primary)].slice(0, Number(setup.threshold)).sort(asc) : null;
        // An owner that is a key list (KeyListSigner) signs as a contract too, with the ECDSA signature of any key on
        // its list: it is given a stand-in for one's (the wallet's own, where it is listed), which the replaced
        // ecrecover attributes to that key, so the list's own check runs. The signing owner, and the others the
        // threshold needs: approving on-chain in its place, one left its check out (5.0% of a SafeOp's gas on Base).
        const keyed = await keyedOwners(env.deps, chainId, before && owner ? thresholdSigners(before.owners, before.threshold, owner) : signing ?? [], env.signer);
        const ownKey = passkey || !signingOwner ? undefined : keyed.get(signingOwner);
        const mine = passkey ?? (ownKey && STUB_SIGNATURE);
        const ownerContract = !passkey && !ownKey && !!signingOwner && await hasOwnCode(env.deps, chainId, signingOwner);
        const approvals = before && digest ? approvalsFor(before, digest as Hex, owner ? { owner, signature: STUB_SIGNATURE, ...(mine && { contract: mine }) } : undefined, false, keyed) : null;
        const others = signing ? signing.filter(o => o !== primary) : [];
        const cosigners = signing ? others.map((o, i) => ({ signature: stubSignature(i + 1), signer: keyed.get(o) ?? o })) : approvals?.cosigners ?? [];
        const deploySignatures = signing ? safeSignatures(signing.map(o => o === primary ? { owner: o, signature: STUB_SIGNATURE, ...(mine && { contract: mine }) } : { owner: o, [keyed.has(o) ? 'contract' : 'signature']: cosigners[others.indexOf(o)].signature })) : null;
        // (How many of the other owners are key lists, and how many approve on-chain.)
        const lists = signing ? others.filter(o => keyed.has(o)).length : approvals?.cosigners?.length ?? 0, approved = approvals ? Object.keys(approvals.stateDiff).length : 0;
        const rest = `${approved ? `, and ${approved} other owner${approved === 1 ? '' : 's'} approving it on-chain in place of theirs` : ''}${lists ? `, and ${lists} other owner${lists === 1 ? " that is a key list (KeyListSigner), given a stand-in for one of its keys' signatures, which its own check takes" : "s that are key lists (KeyListSigner), each given a stand-in for one of its keys' signatures, which its own check takes"}` : ''}`;
        const created = `${cosigners.length ? ` and ${cosigners.length} other owner${cosigners.length === 1 ? '\'s' : 's\''}, as the threshold of the Safe being created needs` : ''}, which ecrecover attributes to each${lists ? ` (${lists === 1 ? "one of the others is a key list, KeyListSigner: to one of its keys, after its own check" : `${lists} of the others are key lists, KeyListSigner: to one of each's keys, after its own check`})` : ''}`;
        const yours = (who?: string | null) => !!who && who === env.signer?.toLowerCase();
        const zero = (a?: string) => !a || /^0x0{40}$/.test(a);
        // The module's signature: validAfter and validUntil (6 bytes each), then the owners' signatures.
        const window = `${validAfter.toString(16).padStart(12, '0')}${validUntil.toString(16).padStart(12, '0')}`;
        const signature = `0x${known.signaturePrefix ?? ''}${window}${(approvals?.signatures ?? deploySignatures ?? STUB_SIGNATURE).slice(2)}` as Hex;
        const signer = ownKey ?? owner ?? primary ?? env.signer;
        const run = await simulateOperation({ ...(env.context.bundleGas !== undefined && { bundleGas: env.context.bundleGas }), chainId, entryPoint, sender: safe, nonce, initCode: initCode as Hex, callData, callGasLimit: call, verificationGasLimit: verification, preVerificationGas: preVerification,
          maxFeePerGas: maxFee, maxPriorityFeePerGas: maxPriority, paymasterAndData: (str(m.paymasterAndData) || '0x').toLowerCase() as Hex, signature, ...(signer && { signer }), ...(cosigners.length && { cosigners }), watch,
          ...(verifiers && BigInt(verifiers.precompile) === 0x100n && { p256: true }), ...(verifiers && !zero(verifiers.fallback) && { verifier: verifiers.fallback }), ...(zeal && { warm: zeal.warm }),
          ...((zeal || (approvals && Object.keys(approvals.stateDiff).length) || overrides) && { stateOverrides: mergeOverrides(overrides, { ...zeal?.stateOverrides, ...(approvals && Object.keys(approvals.stateDiff).length && { [safe]: { stateDiff: approvals.stateDiff } }) }) }), ...(before && { after: reads(safe).map(r => ({ chainId, from: ZERO, to: r.to, data: r.data, value: 0n })) }) }, env.deps).catch((e: unknown) => { if (e instanceof NodeFailure) nodeFailed(b, e); return null; });
        if (run) warnOverridden(b, overrides);
        if (run && ownerContract) b.warn('info', 'safe_owner_contract', `The owner whose signature is stood in for, ${shortAddress(signingOwner!)}, is a contract: it signs through its own check (ERC-1271), of a kind not known here. The Safe takes the stand-in, an ECDSA signature, in its place, so that check isn't part of the simulation: the operation's validation will use more gas than shown, and can be refused where this isn't.`);
        // The form the owner's passkey signs in sets what its check costs, and none of its was found: said, with what the others cost.
        if (run && zeal?.assumed) b.note(zealFormAssumed(deploys));
        // Its last assertion a browser's: Chrome adds a member to some at random, which the check pays for by the byte.
        if (run && zeal?.browser) b.note(ZEAL_CHROME_MEMBER);
        const changes = await reportRun(run, { sender: safe, paymaster: pm.paymaster, entryPointName: known.entryPointName, signature }, chainId, env, b,
          { deploys, validation: passkey ? `with a stand-in for the owner's passkey signature (${zeal ? "a WebAuthn assertion by a passkey made up for the run, which the owner's own P-256 check is given in place of its key" : 'a WebAuthn assertion, which the P-256 verifier its passkey is checked with accepts, after running its real check'})${approvals ? rest : cosigners.length ? ` and ${cosigners.length} other owner${cosigners.length === 1 ? '\'s' : 's\''}, which ecrecover attributes to each` : ''}`
            : ownKey ? `with a stand-in for ${yours(ownKey) ? 'your' : "one of its keys'"} signature given as the owner ${shortAddress(signingOwner!)}'s, a key list (KeyListSigner) that signs for the Safe as a contract: its own check runs, and ecrecover attributes the stand-in to ${yours(ownKey) ? 'you' : 'that key'}${approvals ? rest : signing ? created : ''}`
            : approvals ? `with a stand-in for ${yours(owner) ? 'your' : 'an owner\'s'} signature, which ecrecover attributes to ${yours(owner) ? 'you' : 'that owner'}${rest}`
            : signing ? `with a stand-in for ${yours(primary) ? 'your' : 'an owner\'s'} signature${created}`
            : "with a stand-in for the owner's signature, which ecrecover attributes to the signer" });
        if (changes) {
          const after = run?.after?.every(r => r.status === 'success') ? run.after : undefined;
          const config = after && safeConfig(after.map(r => r.returnData as Hex));
          if (before && config) reportConfigChanges(before, config, b);
          // Its calls can have failed (reportRun warned so): only a run whose calls succeeded is the batch run in order.
          return { assetChanges: changes, note: '', succeeded: run!.executed, logs: run!.result.logs };
        }
      }
      const run = await simulateExecution({ chainId, entryPoint, sender: safe, callData, ...(deploys && { initCode: initCode as Hex }), watch, ...(overrides && { stateOverrides: overrides }) }, env.deps);
      if (run && !run.noCode) warnOverridden(b, overrides);
      return run ? safeOutcome(run.result, safe, chainId, env, b, `The operation was simulated as the EntryPoint runs it${run.deployed ? ', after deploying the Safe' : ''}: through the Safe's 4337 module, delegatecalls included. Its signature check and gas payment aren't part of the simulation.`) : null;
    };
    const described = await describeSafeTx({ safe, to, value, data: inner, operation: Number(operation), safeTxGas: 0n, baseGas: 0n, gasPrice: 0n, gasToken: ZERO, refundReceiver: ZERO }, chainId, { deps: env.deps, context: env.context }, b, execution);
    // (Not run, through the EntryPoint or as its calls in order, where there was a simulator to: said.)
    if (env.deps.simulator && !described.simulated) unsimulated(b, env.deps, chainId, 'operation', described.failed);
    r = described;
  } else {
    b.warn('caution', 'safe_op_unsupported_call', `The operation's callData (${callData.slice(0, 10)}) isn't executeUserOp or executeUserOpWithErrorString, the only calls Safe's 4337 module runs: it would be rejected.`);
    const inner = await decodeTransaction({ chainId, from: safe, to: safe, data: callData, value: 0n }, env.deps, env.context);
    for (const d of inner.b.details) if (!b.details.some(x => x.label === d.label)) b.details.push(d);
    r = { title: inner.title, summary: inner.summary, status: 'partial', assetChanges: [] };
  }
  if (!deploys) {
    try {
      await ownerCheck(safe, chainId, env, b);
      if (known && env.deps.rpc?.has(chainId)) {
        const enabled = BigInt(String(await env.deps.rpc.call(chainId, 'eth_call', [{ to: safe, data: `0x2d9ad53d${module.slice(2).padStart(64, '0')}` }, 'latest'])));
        if (enabled === 0n) b.warn('info', 'safe_module_not_enabled', `${known.version} isn't enabled on this Safe, so the operation can't run until it is.`);
      }
    } catch { /* not a readable Safe */ }
  }
  b.note(`This is an off-chain owner signature; it costs no gas now. Once enough owners have signed, any bundler can submit the operation, which runs as the Safe${known ? ' through its 4337 module' : ''}, with the gas paid ${pm.paymaster ? 'by the paymaster' : 'from the Safe'}.`);
  return { title: `Safe operation: ${r.title}`, summary: `Signs an ERC-4337 operation for the Safe ${shortAddress(safe)}. ${r.summary}`, decoder: 'safe_4337_op', status: r.status, b, network: { kind: 'evm', chainId, name: chainName(chainId) }, assetChanges: r.assetChanges };
};

/** The SafeOp type the multi-chain module signs (domain: chainId, verifyingContract), as its SAFE_OP_TYPEHASH states. */
const SAFE_OP_TYPES = {
  EIP712Domain: [{ name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }],
  SafeOp: [{ type: 'address', name: 'safe' }, { type: 'uint256', name: 'nonce' }, { type: 'bytes', name: 'initCode' }, { type: 'bytes', name: 'callData' }, { type: 'uint128', name: 'verificationGasLimit' }, { type: 'uint128', name: 'callGasLimit' }, { type: 'uint256', name: 'preVerificationGas' }, { type: 'uint128', name: 'maxPriorityFeePerGas' }, { type: 'uint128', name: 'maxFeePerGas' }, { type: 'bytes', name: 'paymasterAndData' }, { type: 'uint48', name: 'validAfter' }, { type: 'uint48', name: 'validUntil' }, { type: 'address', name: 'entryPoint' }],
};

/** The module's pair hash: keccak256 of the two nodes, the smaller first. */
const hashPair = (a: Hex, b: Hex) => keccak256(BigInt(a) < BigInt(b) ? concatHex([a, b]) : concatHex([b, a]));
/**
 * The roots a tree of these leaves can have, as tree builders lay them out: OpenZeppelin's merkle-tree (a complete
 * binary tree in an array, leaves at its end) and level by level (an odd node carried up, or paired with itself),
 * with the leaves in the order given or sorted. With the module's commutative pair hash, a root that matches commits
 * to exactly these leaves: no other operation has a proof to it.
 */
export function merkleRoots(leaves: Hex[]): Set<string> {
  return new Set(merkleTrees(leaves).map(t => t.root));
}

/**
 * The trees of merkleRoots, each with its root (lower case) and each leaf's proof, in the order the leaves were given:
 * the nodes OpenZeppelin's MerkleProof (or Solady's) hashes the leaf with, in turn, to reach the root.
 */
export function merkleTrees(leaves: Hex[]): { root: string; proofs: Hex[][] }[] {
  const trees: { root: string; proofs: Hex[][] }[] = [];
  if (!leaves.length) return trees;
  const given = leaves.map((_, i) => i);
  const sorted = [...given].sort((a, z) => (BigInt(leaves[a]) < BigInt(leaves[z]) ? -1 : BigInt(leaves[a]) > BigInt(leaves[z]) ? 1 : 0));
  for (const order of [given, sorted]) {
    // OpenZeppelin's: leaf k of the order at tree[length - 1 - k]; a node's sibling is the next one (odd) or the one
    // before (even), its parent at (i - 1) / 2.
    const tree: Hex[] = new Array(2 * order.length - 1);
    order.forEach((leaf, k) => { tree[tree.length - 1 - k] = leaves[leaf]; });
    for (let i = tree.length - 1 - order.length; i >= 0; i--) tree[i] = hashPair(tree[2 * i + 1], tree[2 * i + 2]);
    const proofs: Hex[][] = leaves.map(() => []);
    order.forEach((leaf, k) => {
      for (let i = tree.length - 1 - k; i > 0; i = (i - 1) >> 1) proofs[leaf].push(tree[i % 2 ? i + 1 : i - 1]);
    });
    trees.push({ root: tree[0].toLowerCase(), proofs });
    for (const odd of ['carry', 'self'] as const) {
      // Each node, with the leaves under it (whose proofs its sibling joins).
      let level = order.map(leaf => ({ hash: leaves[leaf], under: [leaf] }));
      const proofs: Hex[][] = leaves.map(() => []);
      while (level.length > 1) {
        const next: typeof level = [];
        for (let i = 0; i < level.length; i += 2) {
          const a = level[i], z = level[i + 1];
          if (z) {
            for (const leaf of a.under) proofs[leaf].push(z.hash);
            for (const leaf of z.under) proofs[leaf].push(a.hash);
            next.push({ hash: hashPair(a.hash, z.hash), under: [...a.under, ...z.under] });
          } else if (odd === 'self') {
            for (const leaf of a.under) proofs[leaf].push(a.hash);
            next.push({ hash: hashPair(a.hash, a.hash), under: a.under });
          } else next.push(a);
        }
        level = next;
      }
      trees.push({ root: level[0].hash.toLowerCase(), proofs });
    }
  }
  return trees;
}

/** OpenZeppelin's MerkleProof.processProof: the root `proof` reaches from `leaf`, each pair hashed in order (lower case). */
export const proofRoot = (proof: readonly Hex[], leaf: Hex): string => proof.reduce((node, sibling) => hashPair(node, sibling), leaf).toLowerCase();

/**
 * Safe4337MultiChainSignatureModule's multi-chain signature: one signature over the root of a Merkle tree whose
 * leaves are SafeOps, on any chains (the domain has no chain). Each operation is later submitted with a proof of its
 * leaf (its SafeOp digest on its chain). The message holds only the root, so the operations are shown only when the
 * wallet supplies them (context.safeOperations) and they make up the root exactly; each is then previewed as a
 * SafeOp on its own chain.
 */
const merkleTreeRoot: TypedAdapter = async (data, env) => {
  const module = str(data.domain.verifyingContract).toLowerCase();
  const known = SAFE_4337_MODULES[module];
  if (!known?.multiChain) return null;
  const root = str(data.message.merkleTreeRoot).toLowerCase();
  const b = new PreviewBuilder();
  b.detail('Module', `${known.version} (${module})`, module);
  b.detail('EntryPoint', `${known.entryPointName} (${known.entryPoint})`, known.entryPoint);
  b.detail('Merkle tree root', root, root);
  b.note('An off-chain signature; it costs no gas now. A bundler submits each operation in the tree with a proof that it is one of the leaves.');
  const network = env.context.chainId ? { kind: 'evm' as const, chainId: env.context.chainId, name: chainName(env.context.chainId) } : null;
  const supplied = env.context.safeOperations ?? [];
  const typedOf = (o: { chainId: number; operation: Record<string, unknown> }) => ({ domain: { chainId: o.chainId, verifyingContract: module }, types: SAFE_OP_TYPES, primaryType: 'SafeOp', message: o.operation });
  const leaves = supplied.map(o => typedDataDigest(typedOf(o)));
  const opaque = { title: 'Sign Safe operations on several chains (contents not shown)', summary: `Authorizes every Safe operation in a Merkle tree, on any chain where ${known.version} runs. The operations themselves aren't in the message.`, decoder: 'safe_multichain_root', status: 'opaque' as const, b, network };
  if (!supplied.length) {
    b.warn('danger', 'safe_multichain_root', `This signs the root of a Merkle tree of Safe operations, valid on every chain where the module runs (the signature names no chain). The message doesn't say which operations it covers, on which chains, or how many: any operation in the tree runs with this one signature. Only sign it if your wallet shows every operation in the tree and you have checked each.`);
    return opaque;
  }
  if (leaves.some(l => !l) || !merkleRoots(leaves as Hex[]).has(root)) {
    b.warn('danger', 'safe_multichain_root_mismatch', `The ${supplied.length} operation${supplied.length === 1 ? '' : 's'} supplied with this signature don't make up the root it signs: it covers other operations, which aren't shown. What you would sign may not be what the app shows.`);
    return opaque;
  }
  // The tree is exactly these operations: each previewed as the SafeOp it is, on its chain.
  const chains = [...new Set(supplied.map(o => o.chainId))];
  b.warn('info', 'safe_multichain_root_verified', `The wallet supplied the ${supplied.length} operation${supplied.length === 1 ? '' : 's'} this root covers, on ${chains.map(chainName).join(', ')}, and they make up the root exactly: the signature authorizes these and nothing else. Each runs once its bundler submits it with its proof.`);
  const titles: string[] = [];
  const changes: OperationChanges[] = [];
  for (const [i, o] of supplied.entries()) {
    const r = await safeOp(typedOf(o), { ...env, context: { ...env.context, chainId: o.chainId } });
    const label = `Operation ${i + 1} (${chainName(o.chainId)})`;
    if (!r) { b.detail(label, 'not a SafeOp the module would run'); continue; }
    titles.push(r.title.replace(/^Safe operation: /, ''));
    b.detail(label, `${r.title.replace(/^Safe operation: /, '')}, from the Safe ${shortAddress(str(o.operation.safe))}`);
    for (const d of r.b.details) b.detail(`${label}: ${d.label}`, d.value, d.raw);
    // The caution that the run used state set by the caller is the preview's, once and unprefixed (every operation's run used it).
    for (const w of r.b.warnings) b.warn(w.severity, w.code, w.code === 'state_overridden' ? w.message : `${label}: ${w.message}`);
    for (const n of r.b.notes) b.note(`${label}: ${n}`);
    changes.push({ label, chainId: o.chainId, sender: str(o.operation.safe), changes: r.assetChanges ?? [] });
  }
  // Every operation's balance changes, each on its chain (the signature names none: the request's is no guide to
  // where funds move); a Safe's incoming amounts only where it is the only one (or the connected one): an app can add
  // an operation of a Safe of its own that lists the signer as an owner. See combineChanges.
  const assetChanges = combineChanges(changes, b, env.context.account);
  const many = titles.length === 1 ? titles[0] : `${titles.length} operations on ${chains.length} chain${chains.length === 1 ? '' : 's'}`;
  return { title: `Sign Safe operations: ${many}`, summary: `Authorizes ${supplied.length} Safe operation${supplied.length === 1 ? '' : 's'} with one signature, on ${chains.map(chainName).join(', ')}: ${titles.join('; ')}.`, decoder: 'safe_multichain_root', status: 'partial', b, network, assetChanges };
};
