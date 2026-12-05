// Names their owners chose: a token's symbol, the name a contract's published source gives it, the name a request
// to sign gives its application. Each was shown as a fact about the thing named.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeFunctionData, parseAbi } from 'viem';
import { previewRequest } from '../src/preview.ts';
import { PERMIT2, StaticTokenRegistry } from '../src/chains.ts';
import { PreviewBuilder } from '../src/format.ts';
import { contractName, hasUnseen, presentable, shown } from '../src/names.ts';
import { ChainedTokenRegistry, impersonatedNative, impersonatedToken } from '../src/tokens.ts';
import { contractNameWarnings } from '../src/evm/contract-names.ts';
import type { ContractAbi, Dependencies, Preview, TokenInfo } from '../src/types.ts';
import { ALICE } from '../mocks/data.ts';
import { codes, detail, NOW } from './helpers.ts';

const EVIL = '0x00000000000000000000000000000000000e0001', FAKE = '0x00000000000000000000000000000000000f0002';
const USDC = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
const RLO = '\u202e', ZWSP = '\u200b';
const ERC20 = parseAbi(['function approve(address spender, uint256 amount)']);
const CLAIM = parseAbi(['function claim(address token, uint256 amount)']);

const depsWith = (tokens: Record<string, Partial<TokenInfo>> = {}, abis: Record<string, Omit<ContractAbi, 'abi' | 'verified'> & { abi?: readonly unknown[] }> = {}): Dependencies => ({
  tokens: new ChainedTokenRegistry([new StaticTokenRegistry(), { get: (_chain: number, a: string) => { const t = tokens[a.toLowerCase()]; return t && { address: a.toLowerCase(), decimals: 6, source: 'onchain' as const, symbol: '', ...t }; } }]),
  abis: { resolve: async (_chain: number, a: string) => { const c = abis[a.toLowerCase()]; return c ? { abi: CLAIM, verified: true, ...c } : null; } },
});
const send = (to: string, data: string, deps: Dependencies, chainId = 1): Promise<Preview> =>
  previewRequest({ method: 'eth_sendTransaction', params: [{ from: ALICE, to, data }] }, { chainId, account: ALICE, now: NOW }, deps);
const approve = (symbol: string, chainId = 1, token = FAKE) =>
  send(token, encodeFunctionData({ abi: ERC20, functionName: 'approve', args: [EVIL, 1_000_000n] }), depsWith({ [token]: { symbol } }), chainId);
const claim = (contract: Omit<ContractAbi, 'abi' | 'verified'>, to = EVIL, chainId = 1) =>
  send(to, encodeFunctionData({ abi: CLAIM, functionName: 'claim', args: [FAKE, 1n] }), depsWith({}, { [to]: contract }), chainId);
const warning = (p: Preview, code: string) => p.warnings.find(w => w.code === code);

test('A name is shown on one line, in the letters it has, and no longer than a name is', () => {
  // USDC written backwards behind a right-to-left override reads USDC on a screen: its letters are CDSU.
  assert.equal(shown(`${RLO}CDSU`), 'CDSU');
  assert.equal(shown(`US${ZWSP}DC\u2060\ufeff`), 'USDC');
  assert.equal(shown('Seaport\n\nVerified\tby\r\nOpenSea'), 'Seaport Verified by OpenSea');
  assert.equal(shown('  Permit2  '), 'Permit2');
  assert.equal(shown('a\u2028b\u2029c'), 'a b c');
  assert.equal(shown('x\ud800y'), 'xy', 'half a surrogate pair');
  assert.equal(shown('\u{e0041}\u{e0042}tag'), 'tag', 'tag characters');
  assert.equal(shown('x'.repeat(400)), `${'x'.repeat(64)}…`);
  assert.equal(shown('\u{1d414}\u{1d412}\u{1d403}\u{1d402}'.repeat(40), 8), `${'\u{1d414}\u{1d412}\u{1d403}\u{1d402}'.repeat(2)}…`, 'cut between characters, not inside one');
  assert.equal(shown(`${RLO}${ZWSP}`), '');
  for (const not of [undefined, null, 5, {}, ['a'], { toString: () => 'x' }]) assert.equal(shown(not), '');
  // What is kept: letters of any alphabet, signs, emoji.
  for (const kept of ['USD₮0', 'stETH', 'USDC.e', '\u0414\u0410\u041e', '日本円', '🐸 PEPE', "Uniswap V3: Router 2"]) assert.equal(shown(kept), kept);
  assert.ok(hasUnseen(`${RLO}CDSU`) && hasUnseen(`USDC${ZWSP}`) && hasUnseen('a\u2028b') && !hasUnseen('USD₮0') && !hasUnseen('a\nb') && !hasUnseen('🐸 PEPE'));
  // 300 kB of it is bounded before it is searched.
  const t = performance.now();
  assert.equal(shown(`${' \u202e'.repeat(150_000)}x`).length, 0);
  assert.ok(performance.now() - t < 50);
});

test("A contract's published source names it: the name is said to be its author's, and is not the known contract's", async () => {
  // A contract of anyone's, verified under the name Permit2. (It read "Call claim on Permit2", with nothing to see.)
  const p = await claim({ name: 'Permit2', source: 'sourcify (exact_match)' });
  assert.equal(p.title, 'Call claim on Permit2');
  assert.equal(p.attention, 'caution');
  assert.equal(warning(p, 'contract_name_shared')?.severity, 'caution');
  assert.match(warning(p, 'contract_name_shared')!.message, /^This contract's published source names it Permit2, but it is not Permit2 \(0x000000000022d473030f116ddee9f6b43ac78ba3\)\. A name is its author's choice/);
  // The names of other contracts this previewer knows by address, and of the chain's curated tokens.
  for (const [name, what] of [['EntryPoint', /is not ERC-4337's EntryPoint \(0x5ff137d4\w+, or another of the 4 addresses it is known at\)/], ['Multicall3', /is not Multicall3 \(0xca11bde0/], ['UniversalRouter', /is not Uniswap's UniversalRouter \(0x/],
    ['UniswapV2Router02', /is not Uniswap's UniswapV2Router02 \(0x7a250d56/], ['SwapRouter02', /is not Uniswap's SwapRouter02 \(0x68b34658/], ['WETH9', /is not the chain's wrapped native token \(0xc02aaa39/], ['USDC', /is not the token USDC \(0xa0b86991/], ['usdt', /is not the token USDT \(/]] as const) {
    const q = await claim({ name, source: 'etherscan' });
    assert.match(warning(q, 'contract_name_shared')?.message ?? '', what, name);
    assert.ok(!codes(q).includes('contract_name_unverified'));
  }
  // Any other name: information, that it is the contract's own word.
  const other = await claim({ name: 'RewardsDistributor', source: 'sourcify (match)' });
  assert.equal(other.title, 'Call claim on RewardsDistributor');
  assert.deepEqual([warning(other, 'contract_name_unverified')?.severity, other.attention], ['info', 'info']);
  assert.match(warning(other, 'contract_name_unverified')!.message, /^"RewardsDistributor" is the name this contract's published source gives it\. A name is its author's choice, and says nothing of whose contract it is/);
  // The known contract, at its address, under its name: nothing to say. (A chain it isn't known on has none to compare.)
  const b = new PreviewBuilder();
  contractNameWarnings(b, 1, PERMIT2, { abi: [], name: 'Permit2', source: 'sourcify (exact_match)', verified: true });
  contractNameWarnings(b, 1, '0x66a9893cc07d91d95644aedd05d03f95e1dba8af', { abi: [], name: 'UniversalRouter', source: 'etherscan', verified: true });
  contractNameWarnings(b, 1, USDC, { abi: [], name: 'USDC', source: 'etherscan', verified: true });
  contractNameWarnings(b, 1, EVIL, { abi: [], source: 'etherscan', verified: true });
  assert.equal(b.warnings.length, 0);
  contractNameWarnings(b, 999, EVIL, { abi: [], name: 'UniswapV2Router02', source: 'etherscan', verified: true });
  assert.deepEqual(b.warnings.map(w => w.code), ['contract_name_unverified']);
});

test('What a source calls its contract is an identifier, or no name; a name the operator gave is theirs', async () => {
  // Published sources name contracts as compilers take names. Anything else under `name` is not shown as one.
  for (const name of [`Uniswap${RLO}retuoR`, 'Safe: verified by Uniswap Labs', 'x'.repeat(300), 'A\nB', 'Permit2 ', '', ' ', '1st', 'a-b', 'contracts/Token.sol:Token']) {
    assert.equal(contractName({ name, source: 'sourcify (exact_match)' }), undefined, JSON.stringify(name));
    const p = await claim({ name, source: 'sourcify (exact_match)' });
    assert.equal(p.title, 'Call claim on 0x0000…0001', JSON.stringify(name));
    assert.equal(detail(p, 'Contract'), EVIL);
    assert.ok(!codes(p).some(c => c.startsWith('contract_name')));
  }
  for (const name of ['Permit2', '_Vault$2', 'UniswapV2Router02', 'a']) assert.equal(contractName({ name, source: 'etherscan via EIP-1967 proxy' }), name);
  // One the deployment's operator supplied (StaticAbiSource: source 'user') is their wording: made fit to show, and
  // not said to be the contract's own word.
  assert.equal(contractName({ name: `Uniswap V3:${ZWSP} Router 2\n`, source: 'user' }), 'Uniswap V3: Router 2');
  const mine = await claim({ name: 'Rewards (ours)', source: 'user' });
  assert.equal(mine.title, 'Call claim on Rewards (ours)');
  assert.ok(!codes(mine).some(c => c.startsWith('contract_name')));
  // A resolver of the caller's own is read the same way, whatever it hands back.
  const deps = presentable({ abis: { resolve: async () => ({ abi: [], name: `Good${RLO}`, source: 'mine', verified: true }), resolveCall: async () => ({ abi: [], name: 'Fine', source: 'mine', verified: true }) } });
  assert.equal((await deps.abis!.resolve(1, EVIL))!.name, undefined);
  assert.equal((await deps.abis!.resolveCall!(1, EVIL, '0x12345678'))!.name, 'Fine');
  assert.equal(presentable(deps).abis, deps.abis, 'wrapped once');
});

test('A Uniswap-style swap through a contract named for a router: its own name, said to be', async () => {
  const V2 = parseAbi(['function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline)']);
  const data = encodeFunctionData({ abi: V2, functionName: 'swapExactTokensForTokens', args: [1_000_000n, 1n, [USDC, '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2'], ALICE, BigInt(Math.floor(NOW / 1000) + 600)] });
  const named = (name: string) => send(EVIL, data, depsWith({}, { [EVIL]: { abi: V2, name, source: 'sourcify (exact_match)' } }));
  const fork = await named('UniswapV2Router02');
  assert.match(fork.title, /^Swap 1 USDC for at least .* on UniswapV2Router02$/);
  assert.match(warning(fork, 'contract_name_shared')?.message ?? '', /names it UniswapV2Router02, but it is not Uniswap's UniswapV2Router02 \(0x7a250d56/);
  const own = await named('CamelotRouter');
  assert.equal(warning(own, 'contract_name_unverified')?.severity, 'info');
});

test('A token that calls itself a known one in other letters, among other words, or the chain’s own coin: not it', async () => {
  const fake = (symbol: string, chainId = 1, address = FAKE) => impersonatedToken(chainId, { address, symbol, decimals: 6, source: 'onchain' })?.symbol;
  // Letters of other alphabets that are drawn as Latin ones, wide and mathematical letters, accents, case, signs.
  for (const symbol of ['USDC', 'usdc', '$USDC', 'USD\u0421', 'U\u0405D\u0421', '\uff35\uff33\uff24\uff23', '\u{1d414}\u{1d412}\u{1d403}\u{1d402}', '\u00daSDC', '\ua4f4\ua4e2\ua4d3\ua4da', 'us\u0501c', `USDC${ZWSP}`]) assert.equal(fake(symbol), 'USDC', JSON.stringify(symbol));
  assert.equal(fake('U\u0405D\u0422'), 'USDT');
  assert.equal(fake('W\u0395\u03a4\u0397'), 'WETH', 'Greek capitals');
  // A known symbol among other words is the token's own sentence about itself.
  for (const symbol of ['USDC (verified)', 'USDC. Safe to approve', 'Official USDC', 'usdc\tby Circle']) assert.equal(fake(symbol), 'USDC', symbol);
  // Not copies: other symbols that have a known one inside them, and the known token itself.
  for (const symbol of ['USDC.e', 'aEthUSDC', 'USDCx', 'sUSDe', 'PEPE', '日本円', 'USD', '']) assert.equal(fake(symbol), undefined, symbol);
  assert.equal(impersonatedToken(1, { address: USDC, symbol: 'USDC', decimals: 6, source: 'onchain' }), null);
  assert.equal(impersonatedToken(1, { address: FAKE, symbol: 'USDC', decimals: 6, source: 'tokenlist' }), null, 'a list the operator supplied is theirs to trust');

  // The chain's own coin is no token: nothing at an address is it.
  const coin = (symbol: string, chainId: number, address = FAKE) => impersonatedNative(chainId, { address, symbol, decimals: 18, source: 'onchain' });
  assert.deepEqual([coin('ETH', 1), coin('eth', 8453), coin('\u0395\u03a4\u0397', 42161), coin('BNB', 56), coin('HYPE', 999), coin('POL', 137)], ['ETH', 'ETH', 'ETH', 'BNB', 'HYPE', 'POL']);
  // (ETH on BNB Chain is a bridged token's symbol, and Polygon's coin is a token too, at the chain's own address.)
  assert.deepEqual([coin('ETH', 56), coin('WETH', 1), coin('stETH', 1), coin('ETH (official)', 1), coin('POL', 137, '0x0000000000000000000000000000000000001010')], [null, null, null, null, null]);

  const eth = await approve('ETH');
  assert.equal(eth.attention, 'danger');
  assert.match(warning(eth, 'token_impersonation')!.message, /^This token calls itself ETH, but ETH is Ethereum's own coin, which is no token: the contract at 0x0+f0002 is something else under its name\. It is very likely a fake\.$/);
  const cyrillic = await approve('USD\u0421');
  assert.deepEqual([warning(cyrillic, 'token_impersonation')?.severity, warning(cyrillic, 'token_symbol_lookalike')?.severity, cyrillic.attention], ['danger', 'caution', 'danger']);
  assert.match(warning(cyrillic, 'token_impersonation')!.message, /but it is not the real USDC on Ethereum \(0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48\)/);
  const pol = await approve('POL', 137, '0x0000000000000000000000000000000000001010');
  assert.ok(!codes(pol).includes('token_impersonation'));
  // One that copies nothing known is its own word, as before.
  const pepe = await approve('PEPE2');
  assert.deepEqual([codes(pepe).includes('token_metadata_unverified'), codes(pepe).includes('token_impersonation'), codes(pepe).includes('token_symbol_phrase')], [true, false, false]);
});

test('A symbol written with characters that don’t show is shown without them, and said to have been; a phrase is said to be one', async () => {
  // Read right to left behind an override, the letters CDSU are USDC on a screen. (They were the title, override and all.)
  const turned = await approve(`${RLO}CDSU`);
  assert.equal(turned.title, 'Allow 0x0000…0001 to spend 1 CDSU');
  assert.equal(warning(turned, 'token_symbol_hidden')?.severity, 'caution');
  assert.match(warning(turned, 'token_symbol_hidden')!.message, /its letters are "CDSU", whatever it looks like elsewhere\.$/);
  assert.ok(!JSON.stringify(turned).includes(RLO));
  const padded = await approve(`USDC${ZWSP}`);
  assert.equal(padded.title, 'Allow 0x0000…0001 to spend 1 USDC');
  assert.deepEqual([warning(padded, 'token_impersonation')?.severity, warning(padded, 'token_symbol_hidden')?.severity], ['danger', 'caution']);
  assert.ok(!JSON.stringify(padded).includes(ZWSP));
  // A symbol of nothing that shows is no symbol: the token is its address.
  const blank = await approve(`${RLO}${ZWSP}`);
  assert.doesNotMatch(blank.title, /\u202e|\u200b/);
  assert.match(JSON.stringify(blank), /base units of token 0x0+f0002|0x0000…0002/);
  // A phrase, where a symbol is a word.
  const phrase = await approve('Claim at rewards-eth.example');
  assert.equal(warning(phrase, 'token_symbol_phrase')?.severity, 'caution');
  assert.match(warning(phrase, 'token_symbol_phrase')!.message, /^This token's symbol is a phrase \("Claim at rewards-eth\.example"\)/);
  assert.ok(!codes(await approve('PEPE')).includes('token_symbol_phrase'));
  // A collection's name is read the same way.
  const deps = presentable({ tokens: { get: () => undefined, collection: async () => ({ name: `Bored${RLO} Apes\n`, symbol: ZWSP }) } });
  assert.deepEqual(await deps.tokens!.collection!(1, EVIL), { symbol: undefined, name: 'Bored Apes' });
});

test('The name a request to sign gives its application is the request’s own word, and is shown as that', async () => {
  const typed = (domain: Record<string, unknown>, primaryType = 'Login') => previewRequest({ method: 'eth_signTypedData_v4', params: [ALICE, JSON.stringify({
    types: { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }], [primaryType]: [{ name: 'wallet', type: 'address' }] },
    primaryType, domain: { chainId: 1, verifyingContract: EVIL, ...domain }, message: { wallet: ALICE } })] }, { chainId: 1, account: ALICE, now: NOW }, depsWith());
  // (It read "Sign Login for Uniswap", from Uniswap, application Uniswap.)
  const p = await typed({ name: 'Uniswap' });
  assert.equal(p.title, 'Sign Login for "Uniswap"');
  assert.equal(detail(p, 'Application (self-named)'), 'Uniswap');
  assert.equal(detail(p, 'Application'), undefined);
  assert.match(warning(p, 'unknown_typed_data')!.message, /^"Login" from an application the request names "Uniswap" is not a recognised format\. The name is the request's own word: any page can ask for a signature under any name\. All fields are shown as signed/);
  // What it is signed under is what was sent; what is shown is fit to show.
  const digest = detail(p, 'EIP-712 digest');
  for (const [name, as] of [[`OpenSea${RLO}`, 'OpenSea'], ['Seaport\n\nVerified', 'Seaport Verified'], [`  MetaMask:${ZWSP} this request is safe `, 'MetaMask: this request is safe'], ['x'.repeat(400), `${'x'.repeat(64)}…`]] as const) {
    const q = await typed({ name });
    assert.equal(q.title, `Sign Login for "${as}"`);
    assert.equal(detail(q, 'Application (self-named)'), as);
    assert.ok(!/[\u202e\u200b\n]/.test(q.title + q.warnings.map(w => w.message).join()));
    assert.notEqual(detail(q, 'EIP-712 digest'), digest, 'the digest is over the name as sent');
    assert.match(detail(q, 'EIP-712 digest') ?? '', /^0x[0-9a-f]{64}$/);
  }
  const none = await typed({});
  assert.equal(none.title, 'Sign Login');
  assert.match(warning(none, 'unknown_typed_data')!.message, /^"Login" from an unnamed application is not a recognised format\. All fields/);
});
