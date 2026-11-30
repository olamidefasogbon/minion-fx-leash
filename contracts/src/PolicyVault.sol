// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title PolicyVault
/// @notice A vault an AI agent can pay out of, but only inside limits the owner set and the chain enforces.
///
/// Powers, kept deliberately separate:
///  - owner:    configures everything, can withdraw, can revoke instantly, can unpause
///  - agent:    can only call `pay`, and only to allowlisted payees, in allowlisted tokens,
///              within a per-period spend cap, before its session expires
///  - guardian: can only `pause`. It can never pay, withdraw, or unpause. This is the on-chain
///              form of the off-chain "Sentinel": a watcher that can say no but never move money.
contract PolicyVault {
    error NotOwner();
    error NotOwnerOrGuardian();
    error Paused();
    error Reentrancy();
    error ZeroAddress();
    error TokenNotAllowed(address token);
    error PayeeNotAllowed(address payee);
    error NoSession(address agent, address token);
    error SessionExpired(uint64 expiredAt);
    error CapExceeded(uint256 requested, uint256 remaining);
    error BadSession();
    error TransferFailed();

    event TokenSet(address indexed token, bool allowed);
    event PayeeSet(address indexed payee, bool allowed);
    event SessionGranted(address indexed agent, address indexed token, uint256 cap, uint64 period, uint64 expiresAt);
    event SessionRevoked(address indexed agent, address indexed token);
    event Paid(address indexed agent, address indexed token, address indexed payee, uint256 amount, bytes32 jobId);
    event Withdrawn(address indexed token, address indexed to, uint256 amount);
    event GuardianSet(address indexed guardian);
    event PausedBy(address indexed by);
    event Unpaused(address indexed by);

    struct Session {
        uint128 cap; // max spend per period, in token base units
        uint128 spent; // spent in the current window
        uint64 windowStart;
        uint64 period; // seconds
        uint64 expiresAt; // unix seconds
        bool active;
    }

    address public immutable owner;
    address public guardian;
    bool public paused;
    uint256 private locked = 1;

    mapping(address => bool) public tokenAllowed;
    mapping(address => bool) public payeeAllowed;
    mapping(address => mapping(address => Session)) public sessions; // agent => token => session

    constructor(address owner_, address guardian_) {
        if (owner_ == address(0)) revert ZeroAddress();
        owner = owner_;
        guardian = guardian_;
        emit GuardianSet(guardian_);
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier nonReentrant() {
        if (locked != 1) revert Reentrancy();
        locked = 2;
        _;
        locked = 1;
    }

    function setToken(address token, bool allowed) external onlyOwner {
        if (token == address(0)) revert ZeroAddress();
        tokenAllowed[token] = allowed;
        emit TokenSet(token, allowed);
    }

    function setPayee(address payee, bool allowed) external onlyOwner {
        if (payee == address(0)) revert ZeroAddress();
        payeeAllowed[payee] = allowed;
        emit PayeeSet(payee, allowed);
    }

    function setGuardian(address guardian_) external onlyOwner {
        guardian = guardian_;
        emit GuardianSet(guardian_);
    }

    /// @notice Give `agent` a spending session for `token`. Replaces any earlier session for the pair.
    function grantSession(address agent, address token, uint128 cap, uint64 period, uint64 expiresAt) external onlyOwner {
        if (agent == address(0) || token == address(0)) revert ZeroAddress();
        if (cap == 0 || period == 0 || expiresAt <= block.timestamp) revert BadSession();
        sessions[agent][token] = Session({cap: cap, spent: 0, windowStart: uint64(block.timestamp), period: period, expiresAt: expiresAt, active: true});
        emit SessionGranted(agent, token, cap, period, expiresAt);
    }

    /// @notice Instantly kill an agent's session. One transaction, no waiting.
    function revokeSession(address agent, address token) external onlyOwner {
        delete sessions[agent][token];
        emit SessionRevoked(agent, token);
    }

    function withdraw(address token, address to, uint256 amount) external onlyOwner nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        _safeTransfer(token, to, amount);
        emit Withdrawn(token, to, amount);
    }

    /// @notice Owner or guardian can stop all agent payments immediately.
    function pause() external {
        if (msg.sender != owner && msg.sender != guardian) revert NotOwnerOrGuardian();
        paused = true;
        emit PausedBy(msg.sender);
    }

    /// @notice Only the owner can resume. A compromised guardian cannot undo a pause.
    function unpause() external onlyOwner {
        paused = false;
        emit Unpaused(msg.sender);
    }

    /// @param jobId off-chain job id (hash of the deposit id), recorded in the event for audit
    function pay(address token, address to, uint256 amount, bytes32 jobId) external nonReentrant {
        if (paused) revert Paused();
        if (!tokenAllowed[token]) revert TokenNotAllowed(token);
        if (!payeeAllowed[to]) revert PayeeNotAllowed(to);

        Session storage s = sessions[msg.sender][token];
        if (!s.active) revert NoSession(msg.sender, token);
        if (block.timestamp >= s.expiresAt) revert SessionExpired(s.expiresAt);

        // Roll the window forward if the period has elapsed.
        if (block.timestamp >= uint256(s.windowStart) + s.period) {
            s.windowStart = uint64(block.timestamp);
            s.spent = 0;
        }
        uint256 remaining_ = s.cap - s.spent;
        if (amount > remaining_) revert CapExceeded(amount, remaining_);

        // Effects before interaction.
        s.spent += uint128(amount);
        emit Paid(msg.sender, token, to, amount, jobId);
        _safeTransfer(token, to, amount);
    }

    /// @notice How much `agent` can still pay in `token` right now (0 if no live session or paused).
    function remaining(address agent, address token) external view returns (uint256) {
        Session memory s = sessions[agent][token];
        if (paused || !s.active || block.timestamp >= s.expiresAt) return 0;
        if (block.timestamp >= uint256(s.windowStart) + s.period) return s.cap;
        return s.cap - s.spent;
    }

    function _safeTransfer(address token, address to, uint256 amount) private {
        // Works with tokens that return nothing (USDT-style) as well as ERC-20 compliant ones.
        (bool ok, bytes memory data) = token.call(abi.encodeWithSignature("transfer(address,uint256)", to, amount));
        if (!ok || (data.length != 0 && !abi.decode(data, (bool)))) revert TransferFailed();
    }
}
