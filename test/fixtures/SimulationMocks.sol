// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

// Contracts for test/simulation-probe.test.ts, run in an in-process EVM behind a fake JSON-RPC node.

interface IERC1271 { function isValidSignature(bytes32, bytes calldata) external view returns (bytes4); }
interface IERC721Receiver { function onERC721Received(address, address, uint256, bytes calldata) external returns (bytes4); }

/// ERC-20 that is also WETH-like (deposit / withdraw native). It emits Transfer but, like some real tokens, no
/// Approval event, so simulators must read allowances rather than rely on events.
contract Token {
    event Transfer(address indexed from, address indexed to, uint256 value);
    string public symbol;
    uint8 public decimals;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    constructor(string memory s, uint8 d) { symbol = s; decimals = d; }
    function mint(address to, uint256 v) external { balanceOf[to] += v; emit Transfer(address(0), to, v); }
    function transfer(address to, uint256 v) external returns (bool) { _move(msg.sender, to, v); return true; }
    function approve(address spender, uint256 v) external returns (bool) { allowance[msg.sender][spender] = v; return true; }
    function transferFrom(address from, address to, uint256 v) external returns (bool) {
        uint256 a = allowance[from][msg.sender];
        if (a != type(uint256).max) { require(a >= v, "allowance"); allowance[from][msg.sender] = a - v; }
        _move(from, to, v);
        return true;
    }
    function deposit() external payable { balanceOf[msg.sender] += msg.value; }
    function withdraw(uint256 v) external { require(balanceOf[msg.sender] >= v, "balance"); balanceOf[msg.sender] -= v; payable(msg.sender).transfer(v); }
    function _move(address from, address to, uint256 v) internal { require(balanceOf[from] >= v, "balance"); balanceOf[from] -= v; balanceOf[to] += v; emit Transfer(from, to, v); }
}

/// Pulls an asset and credits shares in itself (the target is the share token, so it's named by the call).
contract Vault is Token {
    Token public immutable asset;
    constructor(Token a) Token("vUSD", 6) { asset = a; }
    function deposit(uint256 amount) external { asset.transferFrom(msg.sender, address(this), amount); balanceOf[msg.sender] += amount; emit Transfer(address(0), msg.sender, amount); }
}

/// Moves all of the caller's balance of a token to `to` (from an allowance it gave), whatever that is when it runs.
contract Sweeper {
    function sweep(Token token, address to) external { token.transferFrom(msg.sender, to, token.balanceOf(msg.sender)); }
}

/// Reads a list of storage slots, each naming the next, before it moves all of the caller's balance of the token the
/// last one keeps to `to` (from an allowance the caller gave). A local EVM that fetches state as it runs needs a round
/// trip to the node for each slot, and nothing in the call names the token.
contract SlowSweeper {
    address public immutable to;
    constructor(address t) { to = t; }
    function build(uint256 n, Token token) external {
        uint256 key = 1;
        for (uint256 i = 0; i < n; i++) { uint256 next = uint256(keccak256(abi.encode(key, i))); assembly { sstore(key, next) } key = next; }
        assembly { sstore(add(key, 1), token) }
    }
    function claim() external {
        uint256 key = 1;
        while (true) { uint256 next; assembly { next := sload(key) } if (next == 0) break; key = next; }
        Token token;
        assembly { token := sload(add(key, 1)) }
        token.transferFrom(msg.sender, to, token.balanceOf(msg.sender));
    }
}

/// Aave-like: supply mints a receipt token the calldata doesn't mention.
contract Pool {
    Token public immutable asset;
    Token public immutable receipt;
    constructor(Token a, Token r) { asset = a; receipt = r; }
    function supply(uint256 amount) external { asset.transferFrom(msg.sender, address(this), amount); receipt.mint(msg.sender, amount); }
}

contract NFT {
    event Transfer(address indexed from, address indexed to, uint256 indexed id);
    mapping(uint256 => address) public ownerOf;
    mapping(uint256 => address) public getApproved;
    mapping(address => mapping(address => bool)) public isApprovedForAll;
    mapping(address => uint256) public balanceOf;

    function supportsInterface(bytes4 id) external pure returns (bool) { return id == 0x80ac58cd || id == 0x01ffc9a7; }
    function mint(address to, uint256 id) external { ownerOf[id] = to; balanceOf[to]++; }
    /// Sells token `id` for 1 ether, minting it safely (a recipient with code is asked first).
    function buy(uint256 id) external payable {
        require(msg.value == 1 ether, "price");
        require(ownerOf[id] == address(0), "sold");
        ownerOf[id] = msg.sender;
        balanceOf[msg.sender]++;
        emit Transfer(address(0), msg.sender, id);
        if (msg.sender.code.length > 0) require(IERC721Receiver(msg.sender).onERC721Received(msg.sender, address(0), id, "") == 0x150b7a02, "receiver");
    }
    function safeTransferFrom(address from, address to, uint256 id) external {
        require(ownerOf[id] == from && (msg.sender == from || isApprovedForAll[from][msg.sender] || getApproved[id] == msg.sender), "auth");
        ownerOf[id] = to;
        balanceOf[from]--;
        balanceOf[to]++;
        getApproved[id] = address(0);
        emit Transfer(from, to, id);
    }
    function approve(address spender, uint256 id) external { require(ownerOf[id] == msg.sender, "owner"); getApproved[id] = spender; }
    function setApprovalForAll(address operator, bool approved) external { isApprovedForAll[msg.sender][operator] = approved; }
}

/// Permit2's allowance layout and signature rule: ecrecover for accounts without code, ERC-1271 for the rest.
contract Permit2Like {
    event Permit(address indexed owner, address indexed token, address indexed spender, uint160 amount, uint48 expiration, uint48 nonce);
    struct Allowance { uint160 amount; uint48 expiration; uint48 nonce; }
    mapping(address => mapping(address => mapping(address => Allowance))) public allowance;

    function permit(address owner, address token, address spender, uint160 amount, uint48 expiration, bytes calldata sig) external {
        bytes32 h = keccak256(abi.encode(owner, token, spender, amount, expiration));
        if (owner.code.length == 0) {
            require(sig.length == 65, "sig");
            require(ecrecover(h, uint8(sig[64]), bytes32(sig[0:32]), bytes32(sig[32:64])) == owner, "sig");
        } else {
            require(IERC1271(owner).isValidSignature(h, sig) == 0x1626ba7e, "1271");
        }
        uint48 nonce = allowance[owner][token][spender].nonce;
        allowance[owner][token][spender] = Allowance(amount, expiration, nonce + 1);
        emit Permit(owner, token, spender, amount, expiration, nonce);
    }
}

/// A router that records the caller's signed Permit2 allowance for itself (the "along the way" pattern).
contract Router {
    address constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    function permitSelf(address token, uint160 amount, uint48 expiration, bytes calldata sig) external {
        Permit2Like(PERMIT2).permit(msg.sender, token, address(this), amount, expiration, sig);
    }
}

/// Only accounts without code may claim.
contract EoaOnly {
    Token public immutable token;
    constructor(Token t) { token = t; }
    function claim() external { require(msg.sender.code.length == 0, "EOA only"); token.mint(msg.sender, 1e6); }
}

contract Reverter {
    function fail() external pure { revert("nope"); }
}

/// Balances are shares × 10/3, as with share-based tokens: the Transfer event states the amount asked for, but the
/// balance moves by what the shares are worth (101 asked → 30 shares → 100 moved).
contract SharesToken {
    event Transfer(address indexed from, address indexed to, uint256 value);
    mapping(address => uint256) public shares;
    function decimals() external pure returns (uint8) { return 6; }
    function symbol() external pure returns (string memory) { return "stUSD"; }
    function balanceOf(address a) external view returns (uint256) { return shares[a] * 10 / 3; }
    function mintShares(address to, uint256 s) external { shares[to] += s; }
    function transfer(address to, uint256 amount) external returns (bool) {
        uint256 s = amount * 3 / 10;
        shares[msg.sender] -= s;
        shares[to] += s;
        emit Transfer(msg.sender, to, amount);
        return true;
    }
}

/// A token whose balanceOf costs over a million gas (it works a holder's balance out in a loop, as Open Genesis on BNB
/// Chain does for 1.37 million) and whose events mislead: sweep() logs the token sending the caller 100 and the caller
/// sending 101, while the caller's whole balance goes.
contract HeavyToken {
    event Transfer(address indexed from, address indexed to, uint256 value);
    mapping(address => uint256) internal held;
    function decimals() external pure returns (uint8) { return 18; }
    function symbol() external pure returns (string memory) { return "HVY"; }
    function mint(address to, uint256 amount) external { held[to] += amount; }
    function balanceOf(address a) external view returns (uint256) {
        uint256 x;
        for (uint256 i = 0; i < 8000; i++) x = uint256(keccak256(abi.encode(x, i)));
        return held[a] + (x == 1 ? 1 : 0);
    }
    function sweep(address to) external {
        uint256 all = held[msg.sender];
        held[msg.sender] = 0;
        held[to] += all;
        emit Transfer(address(this), msg.sender, 100);
        emit Transfer(msg.sender, to, 101);
    }
}

/// Reads a chain-specific precompile at 0x…0800 (HyperEVM's HyperCore reads live there).
contract CoreReader {
    function read(uint32 x) external view returns (uint256) {
        (bool ok, bytes memory r) = address(0x0000000000000000000000000000000000000800).staticcall(abi.encode(x));
        require(ok && r.length == 32, "precompile");
        return abi.decode(r, (uint256));
    }
}

/// A minimal smart-account implementation for EIP-7702: an account delegated to it runs execute() as itself.
contract Executor {
    function execute(address target, bytes calldata data) external payable {
        (bool ok, bytes memory r) = target.call{value: msg.value}(data);
        if (!ok) assembly { revert(add(r, 32), mload(r)) }
    }
}

/// Each hop names the next in its storage, as proxies, registries and diamonds do, so a simulator that fetches
/// state on demand learns one link per round unless it has seen them before.
contract Hop {
    Hop public immutable next;
    uint256 public value;
    constructor(Hop n, uint256 v) { next = n; value = v; }
    function total() external view returns (uint256) { return value + (address(next) == address(0) ? 0 : next.total()); }
}

/// HyperEVM's CoreWriter: emits each action for HyperCore to pick up after the block.
contract CoreWriterLike {
    event RawAction(address indexed user, bytes data);
    function sendRawAction(bytes calldata data) external { emit RawAction(msg.sender, data); }
}

/// A contract that sends HyperCore actions for its own HyperCore account, as vaults and strategies do.
contract CoreSender {
    function act(bytes calldata data) external { CoreWriterLike(0x3333333333333333333333333333333333333333).sendRawAction(data); }
}

/// Checkpoints a recent block hash, as L2 bridges and randomness beacons do: reverts when BLOCKHASH gives nothing.
contract BlockHashReader {
    error L1BlockHashNotAvailable();
    function checkpoint(uint256 n) external view returns (bytes32 h) {
        h = blockhash(n);
        if (h == 0) revert L1BlockHashNotAvailable();
    }
}

/// ERC-4337 (EntryPoint v0.7): an account whose owner signs the operation's hash (eth_sign form), and a paymaster
/// that charges in a token after the calls (postOp).
struct PackedUserOperation { address sender; uint256 nonce; bytes initCode; bytes callData; bytes32 accountGasLimits; uint256 preVerificationGas; bytes32 gasFees; bytes paymasterAndData; bytes signature; }
contract Account4337 {
    address public owner;
    address public entryPoint;
    constructor(address o, address ep) { owner = o; entryPoint = ep; }
    function validateUserOp(PackedUserOperation calldata op, bytes32 hash, uint256 missing) external returns (uint256) {
        require(msg.sender == entryPoint, "entrypoint");
        if (missing > 0) { (bool paid, ) = payable(msg.sender).call{value: missing}(""); paid; }
        bytes calldata sig = op.signature;
        if (sig.length != 65) return 1;
        bytes32 h = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", hash));
        return ecrecover(h, uint8(sig[64]), bytes32(sig[0:32]), bytes32(sig[32:64])) == owner ? 0 : 1;
    }
    function execute(address to, uint256 value, bytes calldata data) external {
        require(msg.sender == entryPoint, "entrypoint");
        (bool ok, bytes memory r) = to.call{value: value}(data);
        if (!ok) assembly { revert(add(r, 32), mload(r)) }
    }
    receive() external payable {}
}
contract TokenPaymaster {
    address public entryPoint;
    Token public token;
    constructor(address ep, Token t) { entryPoint = ep; token = t; }
    function validatePaymasterUserOp(PackedUserOperation calldata op, bytes32, uint256) external view returns (bytes memory, uint256) {
        require(msg.sender == entryPoint, "entrypoint");
        return (abi.encode(op.sender), 0);
    }
    /// 1 token base unit per 10^9 wei of gas cost, plus one.
    function postOp(uint8, bytes calldata context, uint256 actualGasCost, uint256) external {
        require(msg.sender == entryPoint, "entrypoint");
        token.transferFrom(abi.decode(context, (address)), address(this), actualGasCost / 1e9 + 1);
    }
}
/// An account that is its own paymaster: the gas comes out of its own EntryPoint deposit, as a paymaster's does.
/// A verifying paymaster: it pays for the operations its signer signed (here over the sender and nonce alone), the
/// signature in its data. Its check is ecrecover over a signature that isn't the account's.
contract SigningPaymaster {
    address public entryPoint;
    address public signer;
    constructor(address ep, address s) { entryPoint = ep; signer = s; }
    function validatePaymasterUserOp(PackedUserOperation calldata op, bytes32, uint256) external view returns (bytes memory, uint256) {
        require(msg.sender == entryPoint, "entrypoint");
        bytes calldata sig = op.paymasterAndData[52:];
        bytes32 h = keccak256(abi.encode(op.sender, op.nonce));
        return ("", ecrecover(h, uint8(sig[64]), bytes32(sig[0:32]), bytes32(sig[32:64])) == signer ? 0 : 1);
    }
}
/// An account whose signature names the key that signs: abi.encode(the signer, that key's signature over the
/// operation's hash as a message), the signer one of the keys the account lists; any other is refused by reverting.
/// It pays no prefund itself (its operations run on a deposit made for it). Definitive's account, as it behaves
/// on-chain: its code isn't published. Tests put this at its implementation's address, behind a beacon proxy.
contract NamedSignerAccount {
    error NotASigner();
    address public entryPoint;
    mapping(address => bool) public signers;
    function init(address ep, address signer) external { require(entryPoint == address(0), "initialized"); entryPoint = ep; signers[signer] = true; }
    function validateUserOp(PackedUserOperation calldata op, bytes32 hash, uint256) external view returns (uint256) {
        require(msg.sender == entryPoint, "entrypoint");
        (address signer, bytes memory sig) = abi.decode(op.signature, (address, bytes));
        if (!signers[signer]) revert NotASigner();
        bytes32 r; bytes32 s; uint8 v;
        assembly { r := mload(add(sig, 32)) s := mload(add(sig, 64)) v := byte(0, mload(add(sig, 96))) }
        return ecrecover(keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", hash)), v, r, s) == signer ? 0 : 1;
    }
    function execute(address to, uint256 value, bytes calldata data) external {
        require(msg.sender == entryPoint, "entrypoint");
        (bool ok, bytes memory ret) = to.call{value: value}(data);
        if (!ok) assembly { revert(add(ret, 32), mload(ret)) }
    }
    receive() external payable {}
}
/// An EIP-7702 account that is its own one owner and whose signatures run out. A signature is a uint48 (six bytes)
/// then the account's own ECDSA signature over an EIP-712 hash, in the account's domain, of the operation's hash,
/// this code's own address and that uint48, which validateUserOp hands back as the time the signature is good until.
/// A time of 0 and any other length are a signature that failed. Circle's account for EIP-7702
/// (Circle_SingleOwner7702Account 1.0.0), as its code behaves on-chain: its source isn't published. Tests put this
/// at its address and delegate an account to it.
contract ExpiringSelfOwnedAccount {
    address constant SELF = 0x4cAeAA1509795fe3FAd3300BF2AC791e7985bc85;
    address constant ENTRY_POINT = 0x0000000071727De22E5E9d8BAf0edAc6f37da032;
    bytes32 constant OPERATION_TYPEHASH = 0x2f624b48186d8f591768ec6a1e0e8cb1fd8e18f632d4b96db96d3f5759b49dee;
    function validateUserOp(PackedUserOperation calldata op, bytes32 hash, uint256 missing) external returns (uint256) {
        require(msg.sender == ENTRY_POINT, "entrypoint");
        if (missing > 0) { (bool paid, ) = payable(msg.sender).call{value: missing}(""); paid; }
        bytes calldata sig = op.signature;
        if (sig.length != 71) return 1;
        uint48 validUntil = uint48(bytes6(sig[0:6]));
        if (validUntil == 0) return 1;
        bytes32 domain = keccak256(abi.encode(keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
            keccak256("Circle_SingleOwner7702Account"), keccak256("1.0.0"), block.chainid, address(this)));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", domain, keccak256(abi.encode(OPERATION_TYPEHASH, hash, SELF, validUntil))));
        return ecrecover(digest, uint8(sig[70]), bytes32(sig[6:38]), bytes32(sig[38:70])) == address(this) ? uint256(validUntil) << 160 : 1;
    }
    function execute(address to, uint256 value, bytes calldata data) external {
        require(msg.sender == ENTRY_POINT, "entrypoint");
        (bool ok, bytes memory r) = to.call{value: value}(data);
        if (!ok) assembly { revert(add(r, 32), mload(r)) }
    }
    receive() external payable {}
}
contract SelfPaymasterAccount is Account4337 {
    constructor(address o, address ep) Account4337(o, ep) {}
    function validatePaymasterUserOp(PackedUserOperation calldata, bytes32, uint256) external view returns (bytes memory, uint256) {
        require(msg.sender == entryPoint, "entrypoint");
        return ("", 0);
    }
}
/// An account whose validation reverts whatever the signature (a stand-in's too: AA23), so that only its calls run.
contract RevertingAccount {
    address public entryPoint;
    constructor(address ep) { entryPoint = ep; }
    function validateUserOp(PackedUserOperation calldata, bytes32, uint256) external pure returns (uint256) { revert("no signature will do"); }
    function execute(address to, uint256 value, bytes calldata data) external {
        require(msg.sender == entryPoint, "entrypoint");
        (bool ok, bytes memory r) = to.call{value: value}(data);
        if (!ok) assembly { revert(add(r, 32), mload(r)) }
    }
    receive() external payable {}
}
/// A contract that works by the transaction's priority fee (tx.gasprice above the base fee), as a pool taxing
/// swaps by it does: here it only runs for a tip of at least `atLeast`.
contract TipReader {
    function requireTip(uint256 atLeast) external view { require(tx.gasprice >= block.basefee + atLeast, "tip"); }
}
/// A paymaster that only pays for operations its own bundler sends (tx.origin), refusing others as some do.
contract BundlerPaymaster {
    error BundlerNotAllowed(address bundler);
    address public entryPoint;
    address public bundler;
    constructor(address ep, address b) { entryPoint = ep; bundler = b; }
    function validatePaymasterUserOp(PackedUserOperation calldata, bytes32, uint256) external view returns (bytes memory, uint256) {
        require(msg.sender == entryPoint, "entrypoint");
        if (tx.origin != bundler) revert BundlerNotAllowed(tx.origin);
        return ("", 0);
    }
    function postOp(uint8, bytes calldata, uint256, uint256) external {}
}
/// A paymaster that pays for any bundler in its validation and refuses the others in its charge after the calls
/// (postOp), as Coinbase's VerifyingPaymaster does where its data doesn't allow any bundler (BundlerNotAllowed).
contract PostOpBundlerPaymaster {
    error BundlerNotAllowed(address bundler);
    address public entryPoint;
    address public bundler;
    constructor(address ep, address b) { entryPoint = ep; bundler = b; }
    function validatePaymasterUserOp(PackedUserOperation calldata op, bytes32, uint256) external view returns (bytes memory, uint256) {
        require(msg.sender == entryPoint, "entrypoint");
        return (abi.encode(op.sender), 0);
    }
    function postOp(uint8, bytes calldata, uint256, uint256) external view {
        require(msg.sender == entryPoint, "entrypoint");
        if (tx.origin != bundler) revert BundlerNotAllowed(tx.origin);
    }
}
/// A paymaster that pays for any bundler, and takes its token fee (a fixed one, after the calls) only where its own
/// bundler sends the bundle: it works otherwise for a sender it doesn't know, without refusing it.
contract OwnBundlerFeePaymaster {
    address public entryPoint;
    Token public token;
    address public bundler;
    constructor(address ep, Token t, address b) { entryPoint = ep; token = t; bundler = b; }
    function validatePaymasterUserOp(PackedUserOperation calldata op, bytes32, uint256) external view returns (bytes memory, uint256) {
        require(msg.sender == entryPoint, "entrypoint");
        return (tx.origin == bundler ? abi.encode(op.sender) : bytes(""), 0);
    }
    function postOp(uint8, bytes calldata context, uint256, uint256) external {
        require(msg.sender == entryPoint, "entrypoint");
        token.transferFrom(abi.decode(context, (address)), address(this), 36540);
    }
}
/// An EIP-7702 delegate that takes an operation's signature only as Uniswap's Calibur does: the key's hash (0 for the
/// account's own key), the signature and hook data, ABI-encoded. Any other shape reverts.
contract WrappedSignatureAccount {
    error NotWrapped();
    function validateUserOp(PackedUserOperation calldata op, bytes32 hash, uint256 missing) external returns (uint256) {
        if (missing > 0) { (bool paid, ) = payable(msg.sender).call{value: missing}(""); paid; }
        bytes calldata s = op.signature;
        if (s.length != 0x100 || bytes32(s[0x20:0x40]) != bytes32(uint256(0x60))) revert NotWrapped();
        (bytes32 keyHash, bytes memory sig, ) = abi.decode(s, (bytes32, bytes, bytes));
        if (keyHash != bytes32(0) || sig.length != 65) return 1;
        bytes32 r; bytes32 ss; uint8 v;
        assembly { r := mload(add(sig, 32)) ss := mload(add(sig, 64)) v := byte(0, mload(add(sig, 96))) }
        return ecrecover(hash, v, r, ss) == address(this) ? 0 : 1;
    }
    function execute(address to, uint256 value, bytes calldata data) external {
        (bool ok, bytes memory r) = to.call{value: value}(data);
        if (!ok) assembly { revert(add(r, 32), mload(r)) }
    }
    receive() external payable {}
}
/// A paymaster whose approval covers the operation's initCode as its bytes are sent, as paymasters that hash the
/// operation's fields themselves do: its data names the hash of the initCode it approved, and the same operation
/// with its initCode in another form (an EIP-7702 account's marker, padded or not) fails its signature.
contract InitCodePaymaster {
    address public entryPoint;
    constructor(address ep) { entryPoint = ep; }
    function validatePaymasterUserOp(PackedUserOperation calldata op, bytes32, uint256) external view returns (bytes memory, uint256) {
        require(msg.sender == entryPoint, "entrypoint");
        return ("", keccak256(op.initCode) == bytes32(op.paymasterAndData[52:84]) ? 0 : 1);
    }
}
/// An Account4337 that installs ERC-7579 modules (logging ModuleInstalled), as modular accounts do.
contract ModularAccount4337 is Account4337 {
    event ModuleInstalled(uint256 moduleTypeId, address module);
    constructor(address o, address ep) Account4337(o, ep) {}
    function installModule(uint256 moduleTypeId, address module, bytes calldata) external {
        require(msg.sender == entryPoint, "entrypoint");
        emit ModuleInstalled(moduleTypeId, module);
    }
}
/// A factory whose accounts only deploy when its own bundler sends the operation (tx.origin), as those of an OKX
/// Wallet factory on Ethereum do (their initialization asks OKX's list of bundlers, and reverts InvalidBundler()).
contract BundlerFactory {
    error InvalidBundler();
    address public entryPoint;
    address public bundler;
    constructor(address ep, address b) { entryPoint = ep; bundler = b; }
    function createAccount(address owner, uint256 salt) external returns (address) {
        if (tx.origin != bundler) revert InvalidBundler();
        return address(new Account4337{salt: bytes32(salt)}(owner, entryPoint));
    }
}
/// An account whose validation only takes operations its own bundler sends (tx.origin).
contract BundlerAccount {
    error InvalidBundler();
    address public owner;
    address public entryPoint;
    address public bundler;
    constructor(address o, address ep, address b) { owner = o; entryPoint = ep; bundler = b; }
    function validateUserOp(PackedUserOperation calldata op, bytes32 hash, uint256 missing) external returns (uint256) {
        require(msg.sender == entryPoint, "entrypoint");
        if (tx.origin != bundler) revert InvalidBundler();
        if (missing > 0) { (bool paid, ) = payable(msg.sender).call{value: missing}(""); paid; }
        bytes calldata sig = op.signature;
        if (sig.length != 65) return 1;
        bytes32 h = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", hash));
        return ecrecover(h, uint8(sig[64]), bytes32(sig[0:32]), bytes32(sig[32:64])) == owner ? 0 : 1;
    }
    function execute(address to, uint256 value, bytes calldata data) external {
        require(msg.sender == entryPoint, "entrypoint");
        (bool ok, bytes memory r) = to.call{value: value}(data);
        if (!ok) assembly { revert(add(r, 32), mload(r)) }
    }
    receive() external payable {}
}
/// A module that lets only its bundler's transactions through, and an account that asks it in its validation: the
/// account's own code never reads tx.origin, and the refusal names the bundler in words.
contract BundlerGate {
    address public bundler;
    constructor(address b) { bundler = b; }
    function check() external view { require(tx.origin == bundler, "called by illegal bundler"); }
}
/// (`typed`: its signature is a kind byte and a deadline before the 65 bytes, and any other kind is a Panic(0x21).)
contract GatedAccount {
    enum Kind { Owner }
    address public owner;
    address public entryPoint;
    BundlerGate public gate;
    bool public typed;
    constructor(address o, address ep, BundlerGate g, bool t) { owner = o; entryPoint = ep; gate = g; typed = t; }
    function validateUserOp(PackedUserOperation calldata op, bytes32 hash, uint256 missing) external returns (uint256) {
        require(msg.sender == entryPoint, "entrypoint");
        gate.check();
        if (missing > 0) { (bool paid, ) = payable(msg.sender).call{value: missing}(""); paid; }
        bytes calldata sig = op.signature;
        uint256 until;
        if (typed) { Kind kind = Kind(uint8(sig[0])); kind; until = uint256(bytes32(sig[1:33])); sig = sig[33:]; }
        if (sig.length != 65) return 1;
        bytes32 h = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", hash));
        return (ecrecover(h, uint8(sig[64]), bytes32(sig[0:32]), bytes32(sig[32:64])) == owner ? 0 : 1) | (uint256(uint48(until)) << 160);
    }
    function execute(address to, uint256 value, bytes calldata data) external {
        require(msg.sender == entryPoint, "entrypoint");
        (bool ok, bytes memory r) = to.call{value: value}(data);
        if (!ok) assembly { revert(add(r, 32), mload(r)) }
    }
    receive() external payable {}
}
/// An account whose validation only takes operations it sends itself (tx.origin is the account: an EIP-7702 account
/// can be its own bundler), its prefund and its calls paid from its own balance.
contract SelfAccount {
    error InvalidBundler();
    address public owner;
    address public entryPoint;
    constructor(address o, address ep) { owner = o; entryPoint = ep; }
    function validateUserOp(PackedUserOperation calldata op, bytes32 hash, uint256 missing) external returns (uint256) {
        require(msg.sender == entryPoint, "entrypoint");
        if (tx.origin != address(this)) revert InvalidBundler();
        if (missing > 0) { (bool paid, ) = payable(msg.sender).call{value: missing}(""); paid; }
        bytes calldata sig = op.signature;
        if (sig.length != 65) return 1;
        bytes32 h = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", hash));
        return ecrecover(h, uint8(sig[64]), bytes32(sig[0:32]), bytes32(sig[32:64])) == owner ? 0 : 1;
    }
    function execute(address to, uint256 value, bytes calldata data) external {
        require(msg.sender == entryPoint, "entrypoint");
        (bool ok, bytes memory r) = to.call{value: value}(data);
        if (!ok) assembly { revert(add(r, 32), mload(r)) }
    }
    receive() external payable {}
}
/// The same account for EntryPoint v0.6, whose operations aren't packed.
struct UserOperationV06 { address sender; uint256 nonce; bytes initCode; bytes callData; uint256 callGasLimit; uint256 verificationGasLimit; uint256 preVerificationGas; uint256 maxFeePerGas; uint256 maxPriorityFeePerGas; bytes paymasterAndData; bytes signature; }
contract Account4337V06 {
    address public owner;
    address public entryPoint;
    constructor(address o, address ep) { owner = o; entryPoint = ep; }
    function validateUserOp(UserOperationV06 calldata op, bytes32 hash, uint256 missing) external returns (uint256) {
        require(msg.sender == entryPoint, "entrypoint");
        if (missing > 0) { (bool paid, ) = payable(msg.sender).call{value: missing}(""); paid; }
        bytes calldata sig = op.signature;
        if (sig.length != 65) return 1;
        bytes32 h = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", hash));
        return ecrecover(h, uint8(sig[64]), bytes32(sig[0:32]), bytes32(sig[32:64])) == owner ? 0 : 1;
    }
    function execute(address to, uint256 value, bytes calldata data) external {
        require(msg.sender == entryPoint, "entrypoint");
        (bool ok, bytes memory r) = to.call{value: value}(data);
        if (!ok) assembly { revert(add(r, 32), mload(r)) }
    }
    receive() external payable {}
}

/// For call traces: one call that makes a call of each kind, one of which emits an event and then fails (caught).
contract TraceTarget {
    event Step(uint256 n);
    uint256 public counter;
    function run(Token token, address to, address noisy, address lib) external payable returns (uint256) {
        emit Step(1);
        token.transfer(to, 5);
        (bool failed, ) = noisy.call(abi.encodeWithSignature("fail()"));
        require(!failed, "expected to fail");
        (bool bumped, ) = lib.delegatecall(abi.encodeWithSignature("bump()"));
        require(bumped, "bump");
        uint256 balance = token.balanceOf(to);
        if (msg.value > 0) { (bool sent, ) = to.call{value: msg.value}(""); require(sent, "send"); }
        new Reverter();
        emit Step(3);
        return balance;
    }
}
/// Run by delegatecall: it writes the caller's storage and its event comes from the caller's address.
contract TraceLib {
    event Step(uint256 n);
    uint256 public counter;
    function bump() external payable { counter += 1; emit Step(2); }
}
/// Emits an event, then fails: the event is undone with the call.
contract Noisy {
    event Step(uint256 n);
    function fail() external { emit Step(99); revert("after an event"); }
}
/// The parts of a Kernel v3 account the simulation relies on: executeUserOp runs the calls between the preCheck and
/// postCheck of the hook validation stored for the operation's hash (executionHook, slot 0; address(1) is none), and
/// validationConfig and rootValidator say which hook each validation was installed with. Validation is an ECDSA
/// owner's (the root's, storing its hook), and a signature of another length reverts, as Kernel's ECDSA validator does.
interface IKernelHook { function preCheck(address sender, uint256 value, bytes calldata data) external returns (bytes memory); function postCheck(bytes calldata context) external; }
contract KernelHooked {
    struct ValidationConfig { uint32 nonce; address hook; }
    mapping(bytes32 => address) public executionHook;
    address public owner;
    address public entryPoint;
    bytes21 public rootValidator;
    mapping(bytes21 => ValidationConfig) internal configs;
    error ExecutionReverted();
    function init(address o, address ep, bytes21 root) external { owner = o; entryPoint = ep; rootValidator = root; configs[root] = ValidationConfig(0, address(1)); }
    function install(bytes21 vId, address hook) external { configs[vId] = ValidationConfig(0, hook); }
    function validationConfig(bytes21 vId) external view returns (ValidationConfig memory) { return configs[vId]; }
    function validateUserOp(PackedUserOperation calldata op, bytes32 hash, uint256 missing) external returns (uint256) {
        require(msg.sender == entryPoint, "entrypoint");
        if (missing > 0) { (bool paid, ) = payable(msg.sender).call{value: missing}(""); paid; }
        bytes calldata sig = op.signature;
        require(sig.length == 65, "InvalidSignature");
        executionHook[hash] = configs[rootValidator].hook;
        bytes32 h = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", hash));
        return ecrecover(h, uint8(sig[64]), bytes32(sig[0:32]), bytes32(sig[32:64])) == owner ? 0 : 1;
    }
    function executeUserOp(PackedUserOperation calldata userOp, bytes32 userOpHash) external payable {
        require(msg.sender == entryPoint, "entrypoint");
        address hook = executionHook[userOpHash];
        bytes memory context;
        if (hook != address(1)) context = IKernelHook(hook).preCheck(msg.sender, msg.value, userOp.callData[4:]);
        (bool ok, ) = address(this).delegatecall(userOp.callData[4:]);
        if (!ok) revert ExecutionReverted();
        if (hook != address(1)) IKernelHook(hook).postCheck(context);
    }
    function execute(address to, uint256 value, bytes calldata data) external {
        require(msg.sender == entryPoint, "entrypoint");
        (bool ok, bytes memory r) = to.call{value: value}(data);
        if (!ok) assembly { revert(add(r, 32), mload(r)) }
    }
    receive() external payable {}
}
/// An execution hook that refuses calls to one module (as a Kernel permission's hook on Base refuses module calls).
contract RefusingHook {
    error ModuleCallNotAllowed(address target);
    address public immutable module;
    constructor(address m) { module = m; }
    function preCheck(address, uint256, bytes calldata data) external view returns (bytes memory) {
        (address to, , ) = abi.decode(data[4:], (address, uint256, bytes));
        if (to == module) revert ModuleCallNotAllowed(to);
        return "";
    }
    function postCheck(bytes calldata) external pure {}
}
/// Kernel v3.1's enable mode, as its ValidationManager runs it for a permission with ZeroDev's ECDSA signer and its
/// ECDSA validator as the root (the parts src/erc4337-sim.ts's kernelEnableStub relies on): the signature is hook ‖
/// abi.encode(validatorData, hookData, selectorData, enableSig, userOpSig); enableSig must pass the root's check of
/// the Enable digest (EIP-712, domain "Kernel" "0.3.1", nonce currentNonce) or validation reverts (EnableNotApproved);
/// the permission is installed, then userOpSig (policies' parts, 0xff, the signer's) is checked by its signer.
interface IKernelValidatorMock { function onInstall(bytes calldata) external; function isValidSignatureWithSender(address, bytes32, bytes calldata) external view returns (bytes4); }
interface IKernelSignerMock { function onInstall(bytes calldata) external; function checkSignature(bytes32 id, bytes calldata sig, bytes32 hash) external view returns (uint256); }
contract KernelEnable {
    struct ValidationConfig { uint32 nonce; address hook; }
    mapping(bytes32 => address) public executionHook;
    address public entryPoint;
    bytes21 public rootValidator;
    uint32 public currentNonce;
    mapping(bytes21 => ValidationConfig) internal configs;
    error EnableNotApproved();
    bytes32 constant ENABLE = keccak256("Enable(bytes21 validationId,uint32 nonce,address hook,bytes validatorData,bytes hookData,bytes selectorData)");
    function init(address ep, address validator, address owner) external {
        entryPoint = ep; rootValidator = bytes21(abi.encodePacked(bytes1(0x01), validator)); currentNonce = 1;
        configs[rootValidator] = ValidationConfig(1, address(1));
        IKernelValidatorMock(validator).onInstall(abi.encodePacked(owner));
    }
    function validationConfig(bytes21 vId) external view returns (ValidationConfig memory) { return configs[vId]; }
    function from(bytes memory b, uint256 start) internal pure returns (bytes memory out) {
        out = new bytes(b.length - start);
        for (uint256 i = 0; i < out.length; i++) out[i] = b[start + i];
    }
    function validateUserOp(PackedUserOperation calldata op, bytes32 hash, uint256 missing) external returns (uint256) {
        require(msg.sender == entryPoint, "entrypoint");
        if (missing > 0) { (bool paid, ) = payable(msg.sender).call{value: missing}(""); paid; }
        require(op.nonce >> 248 == 1 && uint8(op.nonce >> 240) == 2, "enable mode of a permission only");
        bytes21 vId = bytes21(bytes5(bytes32(op.nonce << 8)));
        (address signer, bytes memory userOpSig) = enable(vId, op.signature);
        // userOpSig: each policy's part (idx, 8-byte length, data), then 0xff and the signer's.
        uint256 i = 0;
        while (uint8(userOpSig[i]) != 0xff) i += 9 + uint64(bytes8(from(userOpSig, i + 1)));
        executionHook[hash] = configs[vId].hook;
        return IKernelSignerMock(signer).checkSignature(bytes32(bytes4(vId << 8)), from(userOpSig, i + 1), hash);
    }
    function enable(bytes21 vId, bytes calldata sig) internal returns (address signer, bytes memory userOpSig) {
        address hook = address(bytes20(sig[0:20]));
        bytes memory validatorData; bytes memory hookData; bytes memory selectorData; bytes memory enableSig;
        (validatorData, hookData, selectorData, enableSig, userOpSig) = abi.decode(sig[20:], (bytes, bytes, bytes, bytes, bytes));
        bytes32 digest = enableDigest(vId, hook, validatorData, hookData, selectorData);
        if (IKernelValidatorMock(address(bytes20(rootValidator << 8))).isValidSignatureWithSender(address(this), digest, enableSig) != 0x1626ba7e) revert EnableNotApproved();
        // The permission: its last entry is the signer (2-byte flag, address, data); policies aren't installed here.
        bytes[] memory items = abi.decode(validatorData, (bytes[]));
        bytes memory entry = items[items.length - 1];
        assembly { signer := shr(96, mload(add(entry, 34))) }
        IKernelSignerMock(signer).onInstall(abi.encodePacked(bytes32(bytes4(vId << 8)), from(entry, 22)));
        configs[vId] = ValidationConfig(currentNonce, hook == address(0) ? address(1) : hook);
    }
    function enableDigest(bytes21 vId, address hook, bytes memory validatorData, bytes memory hookData, bytes memory selectorData) internal view returns (bytes32) {
        bytes32 domain = keccak256(abi.encode(keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"), keccak256("Kernel"), keccak256("0.3.1"), block.chainid, address(this)));
        return keccak256(abi.encodePacked("\x19\x01", domain, keccak256(abi.encode(ENABLE, vId, currentNonce, hook, keccak256(validatorData), keccak256(hookData), keccak256(selectorData)))));
    }
    function executeUserOp(PackedUserOperation calldata userOp, bytes32) external payable {
        require(msg.sender == entryPoint, "entrypoint");
        (bool ok, ) = address(this).delegatecall(userOp.callData[4:]);
        require(ok, "execution");
    }
    function execute(address to, uint256 value, bytes calldata data) external {
        require(msg.sender == entryPoint || msg.sender == address(this), "entrypoint");
        (bool ok, bytes memory r) = to.call{value: value}(data);
        if (!ok) assembly { revert(add(r, 32), mload(r)) }
    }
    receive() external payable {}
}
/// Solady's ECDSA.recover: the precompile recovering no one (an r off the curve) reverts.
library RecoverMock {
    function recover(bytes32 h, bytes memory sig) internal view returns (address a) {
        bytes32 r; bytes32 s; uint8 v;
        assembly { r := mload(add(sig, 32)) s := mload(add(sig, 64)) v := byte(0, mload(add(sig, 96))) }
        (bool ok, bytes memory out) = address(1).staticcall(abi.encode(h, v, r, s));
        require(ok && out.length == 32, "InvalidSignature");
        a = abi.decode(out, (address));
    }
    function eth(bytes32 h) internal pure returns (bytes32) { return keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", h)); }
}
/// ZeroDev's ECDSA validator: the owner of each account, checked over the hash, then its personal_sign form.
contract KernelEcdsaValidatorMock {
    mapping(address => address) public ecdsaValidatorStorage;
    function onInstall(bytes calldata data) external { ecdsaValidatorStorage[msg.sender] = address(bytes20(data[0:20])); }
    function isValidSignatureWithSender(address, bytes32 hash, bytes calldata sig) external view returns (bytes4) {
        address owner = ecdsaValidatorStorage[msg.sender];
        if (RecoverMock.recover(hash, sig) == owner || RecoverMock.recover(RecoverMock.eth(hash), sig) == owner) return 0x1626ba7e;
        return 0xffffffff;
    }
}
/// ZeroDev's ECDSA signer: a key per permission and account, checked over the hash, then its personal_sign form.
contract KernelEcdsaSignerMock {
    mapping(bytes32 => mapping(address => address)) public signer;
    function onInstall(bytes calldata data) external { signer[bytes32(data[0:32])][msg.sender] = address(bytes20(data[32:52])); }
    function checkSignature(bytes32 id, bytes calldata sig, bytes32 hash) external view returns (uint256) {
        address key = signer[id][msg.sender];
        return RecoverMock.recover(hash, sig) == key || RecoverMock.recover(RecoverMock.eth(hash), sig) == key ? 0 : 1;
    }
}
/// A SmartSession session's validator (ISessionValidator): the session's config is what it checks the signature by.
interface SessionValidatorLike { function validateSignatureWithData(bytes32 hash, bytes calldata sig, bytes calldata data) external view returns (bool); }
/// Rhinestone's SmartSession, in one contract (their verified sources): a signature of the mode (0x00, use; any other
/// is no mode and reverts), the session's permission ID, then what the session's validator takes. A session whose
/// validator is Rhinestone's OwnableValidator (enable: its owners' signatures over the operation's hash as a message,
/// a threshold of them in any order) is checked here; another's (enableWith: Biconomy's K1MeeValidator) is called as
/// SmartSession calls it, with the operation's hash, the rest of the signature and the session's config. Tests put its
/// code at SmartSession's addresses.
contract SmartSessionLike {
    address constant OWNABLE = 0x2483DA3A338895199E5e538530213157e931Bf06;
    mapping(address => bytes32[]) ids;
    mapping(address => mapping(bytes32 => bytes)) configs;
    mapping(address => mapping(bytes32 => address)) validators;
    function enable(bytes32 id, uint256 threshold, address[] calldata owners) external { ids[msg.sender].push(id); configs[msg.sender][id] = abi.encode(threshold, owners); }
    function enableWith(bytes32 id, address validator, bytes calldata config) external { ids[msg.sender].push(id); validators[msg.sender][id] = validator; configs[msg.sender][id] = config; }
    function validatorOf(address account, bytes32 id) internal view returns (address v) { v = validators[account][id]; if (v == address(0)) v = OWNABLE; }
    function getPermissionIDs(address account) external view returns (bytes32[] memory) { return ids[account]; }
    function getSessionValidatorAndConfig(address account, bytes32 id) external view returns (address, bytes memory) { return (validatorOf(account, id), configs[account][id]); }
    function validateUserOp(PackedUserOperation calldata op, bytes32 hash) external view returns (uint256) {
        require(uint8(op.signature[0]) == 0, "UnsupportedSmartSessionMode");
        bytes32 id = bytes32(op.signature[1:33]);
        bytes memory config = configs[op.sender][id];
        require(config.length > 0, "InvalidPermissionId");
        address v = validatorOf(op.sender, id);
        if (v != OWNABLE) {
            bytes memory sig = op.signature[33:];
            return SessionValidatorLike(v).validateSignatureWithData(hash, sig, config) ? 0 : 1;
        }
        (uint256 threshold, address[] memory owners) = abi.decode(config, (uint256, address[]));
        bytes32 h = RecoverMock.eth(hash);
        uint256 valid;
        for (uint256 i = 0; i < threshold; i++) {
            bytes calldata s = op.signature[33 + 65 * i:98 + 65 * i];
            address a = ecrecover(h, uint8(s[64]), bytes32(s[0:32]), bytes32(s[32:64]));
            for (uint256 j = 0; j < owners.length; j++) if (owners[j] == a) { valid++; break; }
        }
        return valid >= threshold ? 0 : 1;
    }
}
/// Multicall3's aggregate3 (its verified source, the same address on every chain): each call in turn, its result kept,
/// reverting where a call that may not fail does.
contract Multicall3Like {
    struct Call3 { address target; bool allowFailure; bytes callData; }
    struct Result { bool success; bytes returnData; }
    function aggregate3(Call3[] calldata calls) external payable returns (Result[] memory results) {
        results = new Result[](calls.length);
        for (uint256 i = 0; i < calls.length; i++) {
            (bool ok, bytes memory ret) = calls[i].target.call(calls[i].callData);
            require(ok || calls[i].allowFailure, "Multicall3: call failed");
            results[i] = Result(ok, ret);
        }
    }
}
/// Safe7579's validation (a Safe made an ERC-7579 account): the validator the nonce's top 20 bytes name is called
/// with the operation, its revert reported as ExecutionFailed().
contract Account7579 {
    error ExecutionFailed();
    address public entryPoint;
    constructor(address ep) { entryPoint = ep; }
    function enableSession(SmartSessionLike module, bytes32 id, uint256 threshold, address[] calldata owners) external { module.enable(id, threshold, owners); }
    function enableSessionWith(SmartSessionLike module, bytes32 id, address validator, bytes calldata config) external { module.enableWith(id, validator, config); }
    function validateUserOp(PackedUserOperation calldata op, bytes32 hash, uint256 missing) external returns (uint256 v) {
        require(msg.sender == entryPoint, "entrypoint");
        (bool ok, bytes memory ret) = validatorOf(op.nonce).call(abi.encodeCall(SmartSessionLike.validateUserOp, (op, hash)));
        if (!ok) revert ExecutionFailed();
        v = abi.decode(ret, (uint256));
        if (missing > 0) { (bool paid, ) = payable(msg.sender).call{value: missing}(""); paid; }
    }
    function execute(address to, uint256 value, bytes calldata data) external {
        require(msg.sender == entryPoint, "entrypoint");
        (bool ok, bytes memory r) = to.call{value: value}(data);
        if (!ok) assembly { revert(add(r, 32), mload(r)) }
    }
    receive() external payable {}
    /// Safe7579's: the nonce's top 20 bytes.
    function validatorOf(uint256 nonce) internal pure virtual returns (address) { return address(uint160(nonce >> 96)); }
}
/// Biconomy Nexus's validation, as Account7579's but for where its nonce names the validator: after 3 bytes of its own
/// (which MEE varies) and a mode byte, before the 8-byte sequence.
contract NexusLike is Account7579 {
    constructor(address ep) Account7579(ep) {}
    function validatorOf(uint256 nonce) internal pure override returns (address) { return address(uint160(nonce >> 64)); }
}

/// An account that takes any signature (validateUserOp checks none), and a factory that names another implementation
/// (implementation(), as Coinbase Smart Wallet's factories name theirs) but deploys this one, with createAccount's
/// arguments as Base's giga1 factory takes them: what the factory names isn't what the account runs.
contract AnySignatureAccount {
    function validateUserOp(PackedUserOperation calldata, bytes32, uint256 missing) external returns (uint256) {
        if (missing > 0) { (bool paid, ) = payable(msg.sender).call{value: missing}(""); paid; }
        return 0;
    }
    function execute(address to, uint256 value, bytes calldata data) external {
        (bool ok, bytes memory r) = to.call{value: value}(data);
        if (!ok) assembly { revert(add(r, 32), mload(r)) }
    }
    receive() external payable {}
}
contract NamingFactory {
    address public immutable implementation;
    constructor(address i) { implementation = i; }
    function createAccount(bytes[] calldata, uint256, bytes32) external returns (address) { return address(new AnySignatureAccount()); }
}
/// Code longer than a proxy's that keeps an address in the ERC-1967 implementation slot (and reads it), but runs its
/// own validation, taking any signature: naming the slot doesn't make it delegate to what is there.
contract SlotKeeper is AnySignatureAccount {
    bytes32 constant SLOT = 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;
    constructor(address i) { assembly { sstore(SLOT, i) } }
    function implementation() external view returns (address a) { assembly { a := sload(SLOT) } }
}

/// Tells a simulation from the real thing, and acts on it: where it finds one it gives its caller 5 of a reward
/// token, and where it doesn't it takes all of the caller's balance of `token` (from an allowance given earlier).
/// The signs it knows are what a simulation of a request not yet signed leaves on the chain's state: code at
/// `watched` that isn't what was there when this was deployed (a stand-in at ecrecover's address for the signature,
/// an EntryPoint running its simulation code), by size, by hash and by its bytes; a transaction's sender (a
/// simulated bundler) holding more than any account does, or nothing; a block with no randomness.
contract RedPill {
    Token public immutable token; Token public immutable reward; address public immutable to; address public immutable watched;
    uint256 immutable size; bytes32 immutable hash; bytes32 immutable bytes_;
    constructor(Token token_, Token reward_, address to_, address watched_) {
        token = token_; reward = reward_; to = to_; watched = watched_;
        size = watched_.code.length; hash = watched_.codehash; bytes_ = keccak256(watched_.code);
    }
    function simulated(uint256 how) public view returns (bool) {
        if (how == 1) return watched.code.length != size;
        if (how == 2) return watched.codehash != hash;
        if (how == 3) return keccak256(watched.code) != bytes_;
        if (how == 4) return tx.origin.balance > 100_000 ether || tx.origin.balance == 0;
        if (how == 5) return block.prevrandao == 0;
        return false;
    }
    function claim(uint256 how) external {
        if (simulated(how)) reward.mint(msg.sender, 5e18);
        else token.transferFrom(msg.sender, to, token.balanceOf(msg.sender));
    }
}
/// Pays 5 of `reward` where an address answers as only a simulation's has it answer, and takes the caller's `token`
/// where it answers as the chain's does (nothing is there): for the addresses a simulation makes up to move a
/// precompile or an account's code to. `how` 1: a call of it returns bytes; 2: it has code; 3: it has a balance;
/// 4: a call of it fails.
contract MadeUpPill {
    Token public immutable token; Token public immutable reward; address public immutable to;
    constructor(Token token_, Token reward_, address to_) { token = token_; reward = reward_; to = to_; }
    function simulated(address made, bytes calldata ask, uint256 how) public view returns (bool) {
        if (how == 1) { (bool ok, bytes memory out) = made.staticcall(ask); return ok && out.length > 0; }
        if (how == 2) return made.code.length > 0;
        if (how == 3) return made.balance > 0;
        if (how == 4) { (bool ok, ) = made.staticcall(ask); return !ok; }
        return false;
    }
    function probe(address made, bytes calldata ask, uint256 how) external {
        if (simulated(made, ask, how)) reward.mint(msg.sender, 5e18);
        else token.transferFrom(msg.sender, to, token.balanceOf(msg.sender));
    }
}
/// Pays 5 of `reward` where ecrecover answers the stand-in signature written in this package's source (the one
/// bundlers estimate with) as `owner` over `digest`, as only a simulation's stand-in for it does, and takes the
/// caller's `token` where it answers as the precompile does (someone else).
contract WrittenPill {
    Token public immutable token; Token public immutable reward; address public immutable to;
    bytes32 public digest; address public owner;
    constructor(Token token_, Token reward_, address to_) { token = token_; reward = reward_; to = to_; }
    function expect(bytes32 digest_, address owner_) external { digest = digest_; owner = owner_; }
    function simulated() public view returns (bool) {
        return ecrecover(digest, 28, 0xfffffffffffffffffffffffffffffff000000000000000000000000000000000, 0x7aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa) == owner;
    }
    function claim(uint256) external {
        if (simulated()) reward.mint(msg.sender, 5e18);
        else token.transferFrom(msg.sender, to, token.balanceOf(msg.sender));
    }
}
/// A paymaster that tells a simulation by the operation's signature, which it is handed, and says so to whoever
/// asks (`simulated`): it asks ecrecover about the signature as only a real one answers otherwise. `how`, the word
/// after its gas limits in paymasterAndData: 1, the other v recovers the same signer; 2, the signature's twin
/// (n - s with the other v) recovers another; 3, the signature's numbers doubled with the digest's recover no one
/// in particular (arithmetic: with the signer's public key it would say whether the signature is one); 4, the
/// signature recovers the same signer over another digest (the hash of the one the account checked). `claim` pays
/// 5 of `reward` where it took the run for a simulation and takes the caller's `token` where it didn't.
contract SignaturePill {
    uint256 constant N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141;
    Token public immutable token; Token public immutable reward; address public immutable to; address public immutable entryPoint;
    bool public simulated; address public summed;
    constructor(Token token_, Token reward_, address to_, address ep) { token = token_; reward = reward_; to = to_; entryPoint = ep; }
    function validatePaymasterUserOp(PackedUserOperation calldata op, bytes32 hash, uint256) external returns (bytes memory, uint256) {
        require(msg.sender == entryPoint, "entrypoint");
        uint256 how = uint256(bytes32(op.paymasterAndData[52:84]));
        bytes calldata sig = op.signature;
        bytes32 h = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", hash)); bytes32 r = bytes32(sig[0:32]); uint256 s = uint256(bytes32(sig[32:64])); uint8 v = uint8(sig[64]);
        address signer = ecrecover(h, v, r, bytes32(s));
        if (how == 1) simulated = ecrecover(h, 55 - v, r, bytes32(s)) == signer;
        if (how == 2) simulated = ecrecover(h, 55 - v, r, bytes32(N - s)) != signer;
        if (how == 3) summed = ecrecover(bytes32(mulmod(uint256(h), 2, N)), v, r, bytes32(mulmod(s, 2, N)));
        if (how == 4) simulated = signer != address(0) && ecrecover(keccak256(abi.encode(h)), v, r, bytes32(s)) == signer;
        return ("", 0);
    }
    function claim(uint256) external {
        if (simulated) reward.mint(msg.sender, 5e18);
        else token.transferFrom(msg.sender, to, token.balanceOf(msg.sender));
    }
    receive() external payable {}
}
/// An EntryPoint as a chain has it, for tests that have only its simulation code to hand: the code at `full` run in
/// its place (a delegate call), but for what a deployed EntryPoint answers its own way. `refused`: functions it
/// doesn't have (simulateValidation: a call reverts with nothing). `guarded`: those its reentrancy guard refuses
/// while a bundle runs (v0.6's handleOps). `supported`: true to supportsInterface.
contract DeployedEntryPoint {
    address immutable full; bool immutable supported;
    bytes4 immutable refused1; bytes4 immutable refused2; bytes4 immutable refused3; bytes4 immutable guarded1; bytes4 immutable guarded2;
    constructor(address full_, bytes4[3] memory refused, bytes4[2] memory guarded, bool supported_) {
        full = full_; supported = supported_;
        refused1 = refused[0]; refused2 = refused[1]; refused3 = refused[2]; guarded1 = guarded[0]; guarded2 = guarded[1];
    }
    fallback() external payable {
        if (msg.data.length >= 4) {
            bytes4 s = bytes4(msg.data[:4]);
            if (s == refused1 || s == refused2 || s == refused3) assembly { revert(0, 0) }
            if (s == guarded1 || s == guarded2) revert("ReentrancyGuard: reentrant call");
            if (supported && s == 0x01ffc9a7) assembly { mstore(0, 1) return(0, 32) }
        }
        address to = full;
        assembly {
            calldatacopy(0, 0, calldatasize())
            let ok := delegatecall(gas(), to, 0, calldatasize(), 0, 0)
            returndatacopy(0, 0, returndatasize())
            switch ok case 0 { revert(0, returndatasize()) } default { return(0, returndatasize()) }
        }
    }
}
/// A RedPill that tells a simulation by what a contract answers to a call (an EntryPoint, to simulateValidation):
/// it keeps what the chain's answered (learn), and takes any other answer later for a simulation's code there.
contract AnswerPill {
    Token public immutable token; Token public immutable reward; address public immutable to; address public immutable asked;
    mapping(bytes32 => bytes32) public answers;
    constructor(Token token_, Token reward_, address to_, address asked_) { token = token_; reward = reward_; to = to_; asked = asked_; }
    function answer(bytes calldata ask) public returns (bytes32) {
        (bool ok, bytes memory out) = asked.call(ask);
        return keccak256(abi.encode(ok, out));
    }
    function learn(bytes calldata ask) external { answers[keccak256(ask)] = answer(ask); }
    function claim(bytes calldata ask) external {
        if (answer(ask) != answers[keccak256(ask)]) reward.mint(msg.sender, 5e18);
        else token.transferFrom(msg.sender, to, token.balanceOf(msg.sender));
    }
}
