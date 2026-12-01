// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title PolicyVault
/// @notice A vault an AI agent can request payments from. The chain, not the agent, decides how much
///         human attention each payment needs.
///
/// Lanes, chosen by this contract:
///  - Green: trusted payee, small amount, inside the automatic budget. Pays in the same transaction.
///  - Amber: waits `vetoDelay`. The owner or guardian can cancel; the owner can approve early.
///  - Red:   new payee or large amount. Moves only after the owner approves the exact terms.
///
/// Powers, kept separate:
///  - owner:    configures, approves, cancels, revokes, pauses, unpauses, withdraws
///  - agent:    proposes payments, and executes ones that are ready
///  - guardian: pauses or cancels. It can never pay, approve, withdraw or unpause
contract PolicyVault {
    enum Trust { None, New, Approved, Trusted }
    enum Lane { Green, Amber, Red }
    enum Status { None, Pending, Executed, Cancelled }
    /// @dev What `paymentState` reports. Void means a pending payment can no longer execute.
    enum State { None, Waiting, Ready, Executed, Cancelled, Void }

    /// @dev Amounts are token base units. autoMax <= reviewMax <= maxPerPayment <= cap.
    struct Limits {
        uint128 cap; // all agent payments per period
        uint128 maxPerPayment; // nothing above this, even with approval
        uint128 reviewMax; // above this: Red
        uint128 autoMax; // above this: Amber
        uint128 autoBudget; // Green payments per period, combined
        uint64 period; // seconds
        uint64 vetoDelay; // seconds an Amber payment waits
        uint64 expiresAt; // unix seconds
    }

    struct Session {
        Limits limits;
        uint128 spent;
        uint128 autoSpent;
        uint64 windowStart;
        bool active;
    }

    struct Payment {
        address agent;
        address token;
        address to;
        uint128 amount;
        uint64 readyAt;
        uint64 expiresAt;
        uint64 sessionEpoch;
        uint64 pauseEpoch;
        Lane lane;
        Status status;
        bool approved;
    }

    /// @notice A pending payment lapses after this long.
    uint64 public constant PAYMENT_TTL = 7 days;

    error NotOwner();
    error NotOwnerOrGuardian();
    error NotAgentOrOwner();
    error Paused();
    error Reentrancy();
    error ZeroAddress();
    error ZeroAmount();
    error TokenNotAllowed(address token);
    error PayeeNotAllowed(address payee);
    error NoSession(address agent, address token);
    error SessionExpired(uint64 expiredAt);
    error AboveMaxPerPayment(uint256 requested, uint256 max);
    error CapExceeded(uint256 requested, uint256 remaining);
    error BadSession();
    error DuplicatePayment(bytes32 id);
    error NotPending(bytes32 id);
    error PaymentVoid(bytes32 id);
    error TermsMismatch(bytes32 id);
    error NeedsApproval(bytes32 id);
    error StillWaiting(uint64 readyAt);
    error TransferFailed();

    event TokenSet(address indexed token, bool allowed);
    event PayeeSet(address indexed payee, Trust trust);
    event SessionGranted(address indexed agent, address indexed token, Limits limits);
    event SessionRevoked(address indexed agent, address indexed token);
    event Proposed(bytes32 indexed id, address indexed agent, address indexed to, address token, uint256 amount, Lane lane, uint64 readyAt);
    event Approved(bytes32 indexed id);
    event Cancelled(bytes32 indexed id, address indexed by);
    event Paid(address indexed agent, address indexed token, address indexed payee, uint256 amount, bytes32 id);
    event Withdrawn(address indexed token, address indexed to, uint256 amount);
    event GuardianSet(address indexed guardian);
    event PausedBy(address indexed by);
    event Unpaused(address indexed by);

    address public immutable owner;
    address public guardian;
    bool public paused;
    /// @notice Bumped by every pause, which voids everything that was pending.
    uint64 public pauseEpoch;
    uint256 private locked = 1;

    mapping(address => bool) public tokenAllowed;
    mapping(address => Trust) public payeeTrust;
    mapping(address => mapping(address => Session)) private _sessions; // agent => token
    /// @dev Bumped on every grant and revoke. Never deleted, so old payments stay void.
    mapping(address => mapping(address => uint64)) public sessionEpoch;
    mapping(bytes32 => Payment) private _payments;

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

    modifier onlyOwnerOrGuardian() {
        if (msg.sender != owner && msg.sender != guardian) revert NotOwnerOrGuardian();
        _;
    }

    modifier nonReentrant() {
        if (locked != 1) revert Reentrancy();
        locked = 2;
        _;
        locked = 1;
    }

    // ---------------------------------------------------------------- owner rules

    function setToken(address token, bool allowed) external onlyOwner {
        if (token == address(0)) revert ZeroAddress();
        tokenAllowed[token] = allowed;
        emit TokenSet(token, allowed);
    }

    /// @notice `Trust.None` removes the payee.
    function setPayee(address payee, Trust trust) external onlyOwner {
        if (payee == address(0)) revert ZeroAddress();
        payeeTrust[payee] = trust;
        emit PayeeSet(payee, trust);
    }

    function setGuardian(address guardian_) external onlyOwner {
        guardian = guardian_;
        emit GuardianSet(guardian_);
    }

    /// @notice Replaces any earlier session for the pair, resets its counters and voids its pending payments.
    function grantSession(address agent, address token, Limits calldata limits) external onlyOwner {
        if (agent == address(0) || token == address(0)) revert ZeroAddress();
        if (
            limits.cap == 0 || limits.period == 0 || limits.vetoDelay == 0 || limits.expiresAt <= block.timestamp
                || limits.autoMax > limits.reviewMax || limits.reviewMax > limits.maxPerPayment
                || limits.maxPerPayment > limits.cap || limits.autoBudget > limits.cap
        ) revert BadSession();
        sessionEpoch[agent][token] += 1;
        _sessions[agent][token] =
            Session({limits: limits, spent: 0, autoSpent: 0, windowStart: uint64(block.timestamp), active: true});
        emit SessionGranted(agent, token, limits);
    }

    function revokeSession(address agent, address token) external onlyOwner {
        sessionEpoch[agent][token] += 1;
        delete _sessions[agent][token];
        emit SessionRevoked(agent, token);
    }

    function withdraw(address token, address to, uint256 amount) external onlyOwner nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        _safeTransfer(token, to, amount);
        emit Withdrawn(token, to, amount);
    }

    /// @notice Stops proposals and executions, and voids every pending payment.
    function pause() external onlyOwnerOrGuardian {
        paused = true;
        pauseEpoch += 1;
        emit PausedBy(msg.sender);
    }

    /// @notice Only the owner can resume. Payments voided by the pause stay void.
    function unpause() external onlyOwner {
        paused = false;
        emit Unpaused(msg.sender);
    }

    // ---------------------------------------------------------------- payments

    /// @notice Ask for a payment. Green pays now; Amber and Red are stored as pending.
    /// @param id unique per payment. It can never be used twice.
    function propose(bytes32 id, address token, address to, uint128 amount) external nonReentrant returns (Lane lane) {
        if (paused) revert Paused();
        if (_payments[id].status != Status.None) revert DuplicatePayment(id);
        if (amount == 0) revert ZeroAmount();
        if (!tokenAllowed[token]) revert TokenNotAllowed(token);
        if (payeeTrust[to] == Trust.None) revert PayeeNotAllowed(to);

        Session storage s = _liveSession(msg.sender, token);
        if (amount > s.limits.maxPerPayment) revert AboveMaxPerPayment(amount, s.limits.maxPerPayment);
        _roll(s);
        lane = _laneFor(s, to, amount);

        uint64 readyAt = lane == Lane.Amber ? uint64(block.timestamp) + s.limits.vetoDelay : 0;
        Payment storage p = _payments[id];
        p.agent = msg.sender;
        p.token = token;
        p.to = to;
        p.amount = amount;
        p.readyAt = readyAt;
        p.expiresAt = uint64(block.timestamp) + PAYMENT_TTL;
        p.sessionEpoch = sessionEpoch[msg.sender][token];
        p.pauseEpoch = pauseEpoch;
        p.lane = lane;
        p.status = Status.Pending;
        emit Proposed(id, msg.sender, to, token, amount, lane, readyAt);

        if (lane == Lane.Green) {
            s.autoSpent += amount;
            _pay(id, p, s);
        }
    }

    /// @notice Approve one exact payment. The terms are repeated so the owner's wallet shows what is signed.
    function approve(bytes32 id, address token, address to, uint128 amount) external onlyOwner {
        Payment storage p = _payments[id];
        if (p.status != Status.Pending) revert NotPending(id);
        if (_isVoid(p)) revert PaymentVoid(id);
        if (p.token != token || p.to != to || p.amount != amount) revert TermsMismatch(id);
        p.approved = true;
        emit Approved(id);
    }

    function cancel(bytes32 id) external onlyOwnerOrGuardian {
        Payment storage p = _payments[id];
        if (p.status != Status.Pending) revert NotPending(id);
        p.status = Status.Cancelled;
        emit Cancelled(id, msg.sender);
    }

    /// @notice Pay a pending payment. Every rule is checked again at this moment.
    function execute(bytes32 id) external nonReentrant {
        if (paused) revert Paused();
        Payment storage p = _payments[id];
        if (p.status != Status.Pending) revert NotPending(id);
        if (msg.sender != p.agent && msg.sender != owner) revert NotAgentOrOwner();
        if (_isVoid(p)) revert PaymentVoid(id);

        Session storage s = _sessions[p.agent][p.token];
        _roll(s);
        if (!p.approved) {
            // The stricter of the original lane and today's payee trust and review limit.
            if (p.lane == Lane.Red || payeeTrust[p.to] == Trust.New || p.amount > s.limits.reviewMax) {
                revert NeedsApproval(id);
            }
            if (block.timestamp < p.readyAt) revert StillWaiting(p.readyAt);
        }
        _pay(id, p, s);
    }

    // ---------------------------------------------------------------- views

    function getSession(address agent, address token) external view returns (Session memory) {
        return _sessions[agent][token];
    }

    function getPayment(bytes32 id) external view returns (Payment memory) {
        return _payments[id];
    }

    /// @notice Ready means `execute` passes every check except, possibly, the period cap.
    function paymentState(bytes32 id) external view returns (State) {
        Payment storage p = _payments[id];
        if (p.status == Status.None) return State.None;
        if (p.status == Status.Executed) return State.Executed;
        if (p.status == Status.Cancelled) return State.Cancelled;
        if (_isVoid(p)) return State.Void;
        if (p.approved) return State.Ready;
        Session storage s = _sessions[p.agent][p.token];
        if (p.lane == Lane.Red || payeeTrust[p.to] == Trust.New || p.amount > s.limits.reviewMax) return State.Waiting;
        return block.timestamp >= p.readyAt ? State.Ready : State.Waiting;
    }

    /// @notice How much `agent` can still pay in `token` this period (0 if paused or no live session).
    function remaining(address agent, address token) external view returns (uint256) {
        Session storage s = _sessions[agent][token];
        if (paused || !s.active || block.timestamp >= s.limits.expiresAt) return 0;
        if (block.timestamp >= uint256(s.windowStart) + s.limits.period) return s.limits.cap;
        return s.limits.cap - s.spent;
    }

    // ---------------------------------------------------------------- internals

    function _liveSession(address agent, address token) private view returns (Session storage s) {
        s = _sessions[agent][token];
        if (!s.active) revert NoSession(agent, token);
        if (block.timestamp >= s.limits.expiresAt) revert SessionExpired(s.limits.expiresAt);
    }

    function _isVoid(Payment storage p) private view returns (bool) {
        Session storage s = _sessions[p.agent][p.token];
        return p.pauseEpoch != pauseEpoch || p.sessionEpoch != sessionEpoch[p.agent][p.token] || !s.active
            || block.timestamp >= s.limits.expiresAt || block.timestamp >= p.expiresAt || !tokenAllowed[p.token]
            || payeeTrust[p.to] == Trust.None;
    }

    /// @dev Periods are fixed windows that restart on the first activity after one ends. Not a sliding window.
    function _roll(Session storage s) private {
        if (block.timestamp >= uint256(s.windowStart) + s.limits.period) {
            s.windowStart = uint64(block.timestamp);
            s.spent = 0;
            s.autoSpent = 0;
        }
    }

    function _laneFor(Session storage s, address to, uint128 amount) private view returns (Lane) {
        Trust trust = payeeTrust[to];
        if (trust == Trust.New || amount > s.limits.reviewMax) return Lane.Red;
        if (
            trust == Trust.Approved || amount > s.limits.autoMax
                || uint256(s.autoSpent) + amount > s.limits.autoBudget
        ) return Lane.Amber;
        return Lane.Green;
    }

    function _pay(bytes32 id, Payment storage p, Session storage s) private {
        uint256 left = s.limits.cap - s.spent;
        if (p.amount > left) revert CapExceeded(p.amount, left);
        // Effects before interaction.
        s.spent += p.amount;
        p.status = Status.Executed;
        emit Paid(p.agent, p.token, p.to, p.amount, id);
        _safeTransfer(p.token, p.to, p.amount);
    }

    function _safeTransfer(address token, address to, uint256 amount) private {
        // Works with tokens that return nothing (USDT-style) as well as ERC-20 compliant ones.
        (bool ok, bytes memory data) = token.call(abi.encodeWithSignature("transfer(address,uint256)", to, amount));
        if (!ok || (data.length != 0 && !abi.decode(data, (bool)))) revert TransferFailed();
    }
}
