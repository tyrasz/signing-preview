// Circle's account for EIP-7702 (Circle_SingleOwner7702Account 1.0.0): what its owner signs for a user operation.
// The account is an EOA delegated to Circle's code (EIP-7702) and is its own one owner, so its wallet is asked for
// typed data, not for the operation's hash as a message:
//   CircleSingleOwner7702AccountUserOp(bytes32 userOpHash,address delegate,uint48 validUntil)
//   domain EIP712Domain(string name,string version,uint256 chainId,address verifyingContract): the name
//   Circle_SingleOwner7702Account, version 1.0.0, the chain and the account itself.
// The delegate's source isn't published. This is read from its code (see CIRCLE_7702 in src/erc4337-sim.ts): run on
// operations mined on OP Mainnet (2026-12-02), it hashes those fields under a type hash, 0x2f62…9dee, which is this
// type's, and recovers the account's own address from the digest. (Its ERC-1271 messages are wrapped the same way,
// as CircleSingleOwner7702AccountMessage(bytes32 hash), 0x70ee…d48f.)
// - userOpHash: the operation's hash as EntryPoint v0.7 computes it. Nothing else of the operation is in the
//   message: it is shown only where the wallet supplies it (context.userOperation) and it hashes to this.
// - delegate: the code's own address, which the account's signature is bound to.
// - validUntil: seconds. The account hands it to the EntryPoint as the last time the operation may run. It refuses
//   0; the operations mined named a week from their signing.
import { concatHex, type Hex } from 'viem';
import { formatTimestamp, PreviewBuilder, sameAddress, shortAddress } from '../format.ts';
import { chainName } from '../chains.ts';
import { STUB_SIGNATURE } from '../erc4337-sim.ts';
import { HASH_ENTRY_POINTS, readOperation, userOpHash } from '../userop-hash.ts';
import { describeOperation, paymasterOf } from './user-operation.ts';
import { big, domainChainId, str, typedDataDigest, type TypedAdapter, domainName, domainVersion } from './common.ts';

const TYPE = 'CircleSingleOwner7702AccountUserOp', SHAPE = 'bytes32 userOpHash,address delegate,uint48 validUntil';
const NAME = 'Circle_SingleOwner7702Account', VERSION = '1.0.0';
/** Where Circle's code is: one address on OP Mainnet, Ethereum, Base, Arbitrum One and Polygon, another on Sepolia. */
const DELEGATES: Record<number, string> = { 1: '0x4caeaa1509795fe3fad3300bf2ac791e7985bc85', 10: '0x4caeaa1509795fe3fad3300bf2ac791e7985bc85', 137: '0x4caeaa1509795fe3fad3300bf2ac791e7985bc85',
  8453: '0x4caeaa1509795fe3fad3300bf2ac791e7985bc85', 42161: '0x4caeaa1509795fe3fad3300bf2ac791e7985bc85', 11155111: '0x539848ab8aebb2b4a58214ba9fd4d2cb65fa7437' };
const ADDRESS = /^0x[0-9a-fA-F]{40}$/, HASH = /^0x[0-9a-fA-F]{64}$/;
const word = (v: bigint) => v.toString(16).padStart(32, '0');

export const circle7702OperationAdapter: TypedAdapter = async (data, env) => {
  const shape = data.types[TYPE]?.map(f => `${f.type} ${f.name}`).join(',');
  if (data.primaryType !== TYPE || shape !== SHAPE) return null;
  const m = data.message as Record<string, unknown>;
  const account = str(data.domain.verifyingContract).toLowerCase(), hash = str(m.userOpHash).toLowerCase(), delegate = str(m.delegate).toLowerCase(), validUntil = big(m.validUntil);
  // (Anything that doesn't read is shown field by field, as any typed data is.)
  if (!ADDRESS.test(account) || !HASH.test(hash) || !ADDRESS.test(delegate) || validUntil === null || validUntil >= 1n << 48n) return null;
  const chainId = domainChainId(data) ?? env.context.chainId ?? null, now = BigInt(Math.floor(env.now / 1000));
  const network = chainId !== null ? { kind: 'evm' as const, chainId, name: chainName(chainId) } : null;

  // What the message itself says, whether or not the operation is known: checked after the operation is described
  // (`described`: its account is shown already, and a time past is said by the operation's own run).
  const checks = async (b: PreviewBuilder, described: boolean) => {
    if (described) b.detail('Account kind', "Circle's account for EIP-7702: the account signs for itself");
    else b.detail('Account', `${account} (Circle's account for EIP-7702: the account signs for itself)`, account);
    b.detail('Signature good until', validUntil === 0n ? 'no time named (0)' : validUntil > 253_402_300_799n ? 'a time that will not come' : formatTimestamp(Number(validUntil) * 1000), validUntil.toString());
    b.detail("Account's code, as signed", delegate, delegate);
    if (validUntil === 0n) b.warn('caution', 'circle7702_no_expiry', "The message names no time the signature is good until (0). Circle's account refuses such a signature, so the operation can't run on it.");
    else if (validUntil < now && !b.warnings.some(w => w.code === 'userop_expired')) b.warn('caution', 'circle7702_expired', `The signature is good until ${formatTimestamp(Number(validUntil) * 1000)}, which has passed: the EntryPoint refuses an operation after the time its account names.`);
    // More than a year off: the operation can be sent at any time until then.
    else if (validUntil > now + 366n * 86_400n) b.warn('info', 'circle7702_long_lived', `The signature stays good until ${validUntil > 253_402_300_799n ? 'a time that will not come' : formatTimestamp(Number(validUntil) * 1000)}: whoever holds it can send the operation at any time before then (Circle's own name a week).`);
    if (str(data.domain.name) !== NAME || str(data.domain.version) !== VERSION) b.warn('caution', 'circle7702_other_domain', `The message's domain is "${domainName(data)}" ${domainVersion(data)}, where Circle's account hashes "${NAME}" ${VERSION}: its code doesn't take this signature.`);
    if (env.signer && !sameAddress(env.signer, account)) b.warn('caution', 'circle7702_other_account', `The message is for the account ${account}, and ${env.signer} is asked to sign it. Circle's account for EIP-7702 takes only its own key's signature, so this one authorizes nothing there.`);
    // The code the account runs now: the signature is bound to the address it names.
    let runs: string | null | undefined;
    if (chainId !== null && env.deps.rpc?.has(chainId)) {
      try { const code = String(await env.deps.rpc.call(chainId, 'eth_getCode', [account, 'latest'])).toLowerCase(); runs = /^0xef0100[0-9a-f]{40}$/.test(code) ? `0x${code.slice(8)}` : null; } catch { /* not read */ }
    }
    const known = chainId !== null ? DELEGATES[chainId] : undefined;
    if (runs && runs !== delegate) b.warn('caution', 'circle7702_other_delegate', `The message names ${delegate} as the account's code, and the account runs ${runs}: the signature is good only where the account runs the code it names.`);
    else if (runs === null) b.note(`The account has no delegated code now: the signature is for it once it is delegated (EIP-7702) to ${delegate}.`);
    if (known && delegate !== known && !(runs && runs === delegate)) b.warn('info', 'circle7702_unknown_delegate', `${shortAddress(delegate)} isn't where Circle's account code is on ${chainName(chainId!)} (${shortAddress(known)}).`);
  };

  // The operation, where the wallet supplies it and it is the one hashed: EntryPoint v0.7's, which the account names.
  const supplied = env.context.userOperation, entryPoint = supplied?.entryPoint.toLowerCase(), ep = entryPoint ? HASH_ENTRY_POINTS[entryPoint] : undefined;
  const op = supplied && ep?.version === '0.7' ? readOperation(supplied.operation, '0.7') : null;
  let expected: Hex | null = null;
  try { expected = op && chainId !== null ? userOpHash(op, entryPoint!, chainId, '0.7') : null; } catch { expected = null; }
  if (op && expected === hash && sameAddress(op.sender, account)) {
    const b = new PreviewBuilder(), pm = paymasterOf(op.paymasterAndData, true);
    // The stand-in's time is the message's (a signature supplied with the operation, in the account's form, says its own).
    const given = typeof supplied!.operation.signature === 'string' && /^0x([0-9a-fA-F]{2})+$/.test(supplied!.operation.signature) ? supplied!.operation.signature.toLowerCase() as Hex : undefined;
    const signature = given ?? (validUntil > 0n ? concatHex([`0x${validUntil.toString(16).padStart(12, '0')}`, STUB_SIGNATURE]) : undefined);
    const d = await describeOperation({
      chainId, entryPoint: entryPoint!, entryPointName: ep!.name, sender: op.sender, nonce: op.nonce, initCode: op.initCode, callData: op.callData, paymaster: pm.paymaster,
      gas: { verification: op.verificationGasLimit, call: op.callGasLimit, preVerification: op.preVerificationGas, maxFee: op.maxFeePerGas, maxPriority: op.maxPriorityFeePerGas, ...pm },
      userOpHash: expected, paymasterAndData: op.paymasterAndData, ...(signature && { signature }),
      // What the wallet's signature will be over: this typed data's digest.
      ...(typedDataDigest(data) && { digest: typedDataDigest(data)! }),
      packed: { nonce: op.nonce, initCode: op.initCode, accountGasLimits: `0x${word(op.verificationGasLimit)}${word(op.callGasLimit)}` as Hex, preVerificationGas: op.preVerificationGas, gasFees: `0x${word(op.maxPriorityFeePerGas)}${word(op.maxFeePerGas)}` as Hex, paymasterAndData: op.paymasterAndData },
    }, env, b);
    b.detail('UserOperation hash', expected, expected);
    b.note(`The message names this operation by its hash, as ${ep!.name} computes it (getUserOpHash), so the signature authorizes exactly this operation, until the time it names.`);
    await checks(b, true);
    return { ...d, decoder: 'circle_7702_user_operation' };
  }

  // Only its hash: what the operation does isn't in the message.
  const b = new PreviewBuilder();
  b.detail('Kind', "a user operation of Circle's account for EIP-7702, named by its hash");
  b.detail('UserOperation hash', hash, hash);
  await checks(b, false);
  if (supplied) {
    const why = !ep ? `${shortAddress(entryPoint!)} is not an EntryPoint whose operations are signed by their hash` : ep.version !== '0.7' ? `Circle's account takes EntryPoint v0.7's operations, not ${ep.name}'s`
      : !op ? 'the operation supplied with it is malformed' : chainId === null ? 'no chain ID was given to hash the operation with'
      : expected !== hash ? `it is not the hash of the operation supplied with it (that is ${expected})` : `the operation supplied is ${op.sender}'s, not this account's`;
    b.warn(expected && expected !== hash ? 'danger' : 'caution', 'userop_hash_mismatch', `This message can't be checked as the UserOperation supplied with it: ${why}. What you would sign may not be what the app shows.`);
  } else {
    b.warn('caution', 'userop_hash_only', "Only the operation's hash is in this message: what the operation does (its calls, what it pays for gas) can't be shown from it. A wallet that holds the operation can supply it to be previewed.");
  }
  return {
    title: 'Sign a UserOperation by its hash', decoder: 'circle_7702_user_operation', status: 'opaque', network, b,
    summary: `Authorize a user operation of ${shortAddress(account)} (Circle's account for EIP-7702), named only by its hash${validUntil > 0n && validUntil <= 253_402_300_799n ? `, until ${formatTimestamp(Number(validUntil) * 1000)}` : ''}.`,
  };
};
