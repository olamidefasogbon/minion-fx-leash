// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {PolicyVault as V} from "../src/PolicyVault.sol";

contract MockToken {
    mapping(address => uint256) public balanceOf;
    address public hook;
    bytes public hookData;
    bool public hookSucceeded;

    function mint(address to, uint256 a) external { balanceOf[to] += a; }
    function setHook(address h, bytes calldata d) external { hook = h; hookData = d; }

    function transfer(address to, uint256 a) external returns (bool) {
        balanceOf[msg.sender] -= a;
        balanceOf[to] += a;
        if (hook != address(0)) (hookSucceeded,) = hook.call(hookData);
        return true;
    }
}

contract FalseToken {
    function transfer(address, uint256) external pure returns (bool) { return false; }
}

contract PolicyVaultTest is Test {
    V vault;
    MockToken token;
    address owner = makeAddr("owner");
    address guardian = makeAddr("guardian");
    address agent = makeAddr("agent");
    address trusted = makeAddr("trusted");
    address approved = makeAddr("approved");
    address fresh = makeAddr("new");
    address thief = makeAddr("thief");

    // Explicit timestamps: with via_ir the compiler may cache block.timestamp across vm.warp.
    uint64 constant T0 = 1_800_000_000;
    uint64 constant DAY = 86_400;
    uint64 constant DELAY = 600;

    function limits() internal pure returns (V.Limits memory) {
        return V.Limits({
            cap: 2_000e6, maxPerPayment: 1_000e6, reviewMax: 500e6, autoMax: 100e6, autoBudget: 200e6,
            period: DAY, vetoDelay: DELAY, expiresAt: T0 + 30 * DAY
        });
    }

    function setUp() public {
        vm.warp(T0);
        vault = new V(owner, guardian);
        token = new MockToken();
        token.mint(address(vault), 10_000e6);
        vm.startPrank(owner);
        vault.setToken(address(token), true);
        vault.setPayee(trusted, V.Trust.Trusted);
        vault.setPayee(approved, V.Trust.Approved);
        vault.setPayee(fresh, V.Trust.New);
        vault.grantSession(agent, address(token), limits());
        vm.stopPrank();
    }

    function propose(bytes32 id, address to, uint128 amount) internal returns (V.Lane) {
        vm.prank(agent);
        return vault.propose(id, address(token), to, amount);
    }

    function approve(bytes32 id, address to, uint128 amount) internal {
        vm.prank(owner);
        vault.approve(id, address(token), to, amount);
    }

    function exec(bytes32 id) internal {
        vm.prank(agent);
        vault.execute(id);
    }

    function assertState(bytes32 id, V.State want) internal view {
        assertEq(uint8(vault.paymentState(id)), uint8(want));
    }

    // ---- lanes

    function test_greenPaysImmediately() public {
        assertEq(uint8(propose("a", trusted, 100e6)), uint8(V.Lane.Green));
        assertEq(token.balanceOf(trusted), 100e6);
        assertState("a", V.State.Executed);
    }

    function test_approvedPayeeIsAmber() public {
        assertEq(uint8(propose("a", approved, 1e6)), uint8(V.Lane.Amber));
        assertEq(token.balanceOf(approved), 0);
    }

    function test_amountAboveAutoMaxIsAmber() public {
        assertEq(uint8(propose("a", trusted, 100e6 + 1)), uint8(V.Lane.Amber));
    }

    function test_newPayeeAndLargeAmountAreRed() public {
        assertEq(uint8(propose("a", fresh, 1e6)), uint8(V.Lane.Red));
        assertEq(uint8(propose("b", trusted, 500e6 + 1)), uint8(V.Lane.Red));
    }

    function test_splittingCannotEvadeReview() public {
        propose("a", trusted, 100e6);
        propose("b", trusted, 100e6);
        assertEq(uint8(propose("c", trusted, 1e6)), uint8(V.Lane.Amber));
        assertEq(token.balanceOf(trusted), 200e6);
    }

    function test_autoBudgetResetsNextPeriod() public {
        propose("a", trusted, 100e6);
        propose("b", trusted, 100e6);
        vm.warp(T0 + DAY);
        assertEq(uint8(propose("c", trusted, 100e6)), uint8(V.Lane.Green));
    }

    // ---- amber

    function test_amberWaitsThenExecutes() public {
        propose("a", approved, 50e6);
        vm.expectRevert(abi.encodeWithSelector(V.StillWaiting.selector, T0 + DELAY));
        exec("a");
        vm.warp(T0 + DELAY);
        assertState("a", V.State.Ready);
        exec("a");
        assertEq(token.balanceOf(approved), 50e6);
    }

    function test_ownerAndGuardianCanVeto() public {
        propose("a", approved, 50e6);
        propose("b", approved, 50e6);
        vm.prank(guardian);
        vault.cancel("a");
        vm.prank(owner);
        vault.cancel("b");
        vm.warp(T0 + DELAY);
        vm.expectRevert(abi.encodeWithSelector(V.NotPending.selector, bytes32("a")));
        exec("a");
        assertState("b", V.State.Cancelled);
    }

    function test_ownerCanApproveAmberEarly() public {
        propose("a", approved, 50e6);
        approve("a", approved, 50e6);
        exec("a");
        assertEq(token.balanceOf(approved), 50e6);
    }

    // ---- red

    function test_redNeverExecutesWithoutApproval() public {
        propose("a", fresh, 50e6);
        vm.warp(T0 + 6 * DAY);
        vm.expectRevert(abi.encodeWithSelector(V.NeedsApproval.selector, bytes32("a")));
        exec("a");
        approve("a", fresh, 50e6);
        exec("a");
        assertEq(token.balanceOf(fresh), 50e6);
    }

    function test_onlyOwnerApproves() public {
        propose("a", fresh, 50e6);
        address[2] memory others = [agent, guardian];
        for (uint256 i; i < 2; i++) {
            vm.prank(others[i]);
            vm.expectRevert(V.NotOwner.selector);
            vault.approve("a", address(token), fresh, 50e6);
        }
    }

    function test_approvalMustMatchExactTerms() public {
        propose("a", fresh, 50e6);
        vm.startPrank(owner);
        vm.expectRevert(abi.encodeWithSelector(V.TermsMismatch.selector, bytes32("a")));
        vault.approve("a", address(token), fresh, 49e6);
        vm.expectRevert(abi.encodeWithSelector(V.TermsMismatch.selector, bytes32("a")));
        vault.approve("a", address(token), trusted, 50e6);
        vm.stopPrank();
    }

    // ---- replay

    function test_idCannotBeReused() public {
        propose("a", trusted, 10e6);
        vm.expectRevert(abi.encodeWithSelector(V.DuplicatePayment.selector, bytes32("a")));
        propose("a", trusted, 10e6);
        assertEq(token.balanceOf(trusted), 10e6);
    }

    function test_cannotExecuteTwice() public {
        propose("a", approved, 10e6);
        vm.warp(T0 + DELAY);
        exec("a");
        vm.expectRevert(abi.encodeWithSelector(V.NotPending.selector, bytes32("a")));
        exec("a");
    }

    // ---- hard limits

    function test_strangerPayeeRefused() public {
        vm.expectRevert(abi.encodeWithSelector(V.PayeeNotAllowed.selector, thief));
        propose("a", thief, 1);
    }

    function test_unlistedTokenRefused() public {
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(V.TokenNotAllowed.selector, address(0xBEEF)));
        vault.propose("a", address(0xBEEF), trusted, 1);
    }

    function test_zeroAmountRefused() public {
        vm.expectRevert(V.ZeroAmount.selector);
        propose("a", trusted, 0);
    }

    function test_aboveMaxPerPaymentRefused() public {
        vm.expectRevert(abi.encodeWithSelector(V.AboveMaxPerPayment.selector, 1_000e6 + 1, 1_000e6));
        propose("a", trusted, 1_000e6 + 1);
    }

    function test_periodCapAppliesEvenWhenApproved() public {
        for (uint256 i; i < 3; i++) propose(bytes32(i + 1), trusted, 1_000e6);
        for (uint256 i; i < 3; i++) approve(bytes32(i + 1), trusted, 1_000e6);
        exec(bytes32(uint256(1)));
        exec(bytes32(uint256(2)));
        vm.expectRevert(abi.encodeWithSelector(V.CapExceeded.selector, 1_000e6, 0));
        exec(bytes32(uint256(3)));
        vm.warp(T0 + DAY);
        exec(bytes32(uint256(3)));
        assertEq(token.balanceOf(trusted), 3_000e6);
    }

    function test_agentWithoutSessionRefused() public {
        vm.prank(thief);
        vm.expectRevert(abi.encodeWithSelector(V.NoSession.selector, thief, address(token)));
        vault.propose("a", address(token), trusted, 1);
    }

    function test_expiredSessionRefused() public {
        vm.warp(T0 + 30 * DAY);
        vm.expectRevert(abi.encodeWithSelector(V.SessionExpired.selector, T0 + 30 * DAY));
        propose("a", trusted, 1);
    }

    function test_strangerCannotExecute() public {
        propose("a", approved, 1e6);
        vm.warp(T0 + DELAY);
        vm.prank(thief);
        vm.expectRevert(V.NotAgentOrOwner.selector);
        vault.execute("a");
    }

    // ---- things that void a pending payment

    function expectVoid(bytes32 id) internal {
        assertState(id, V.State.Void);
        vm.expectRevert(abi.encodeWithSelector(V.PaymentVoid.selector, id));
        exec(id);
    }

    function test_pauseVoidsPendingEvenAfterUnpause() public {
        propose("a", approved, 1e6);
        vm.prank(guardian);
        vault.pause();
        vm.expectRevert(V.Paused.selector);
        exec("a");
        vm.prank(owner);
        vault.unpause();
        vm.warp(T0 + DELAY);
        expectVoid("a");
    }

    function test_pausedRefusesProposals() public {
        vm.prank(owner);
        vault.pause();
        vm.expectRevert(V.Paused.selector);
        propose("a", trusted, 1);
    }

    function test_guardianCannotUnpause() public {
        vm.startPrank(guardian);
        vault.pause();
        vm.expectRevert(V.NotOwner.selector);
        vault.unpause();
        vm.stopPrank();
    }

    function test_revokeVoidsPendingEvenAfterRegrant() public {
        propose("a", approved, 1e6);
        vm.startPrank(owner);
        vault.revokeSession(agent, address(token));
        vault.grantSession(agent, address(token), limits());
        vm.stopPrank();
        vm.warp(T0 + DELAY);
        expectVoid("a");
    }

    function test_removedPayeeVoidsPending() public {
        propose("a", approved, 1e6);
        vm.prank(owner);
        vault.setPayee(approved, V.Trust.None);
        expectVoid("a");
    }

    function test_pendingPaymentLapses() public {
        propose("a", approved, 1e6);
        vm.warp(T0 + 7 * DAY);
        expectVoid("a");
    }

    function test_downgradedPayeeNeedsApproval() public {
        propose("a", approved, 1e6);
        vm.prank(owner);
        vault.setPayee(approved, V.Trust.New);
        vm.warp(T0 + DELAY);
        assertState("a", V.State.Waiting);
        vm.expectRevert(abi.encodeWithSelector(V.NeedsApproval.selector, bytes32("a")));
        exec("a");
    }

    // ---- owner powers and token safety

    function test_agentAndGuardianCannotChangeRules() public {
        address[2] memory others = [agent, guardian];
        for (uint256 i; i < 2; i++) {
            vm.startPrank(others[i]);
            vm.expectRevert(V.NotOwner.selector);
            vault.setPayee(thief, V.Trust.Trusted);
            vm.expectRevert(V.NotOwner.selector);
            vault.grantSession(agent, address(token), limits());
            vm.expectRevert(V.NotOwner.selector);
            vault.withdraw(address(token), thief, 1);
            vm.stopPrank();
        }
    }

    function test_badLimitsRefused() public {
        V.Limits memory l = limits();
        l.autoMax = l.reviewMax + 1;
        vm.prank(owner);
        vm.expectRevert(V.BadSession.selector);
        vault.grantSession(agent, address(token), l);
    }

    function test_falseReturningTokenReverts() public {
        FalseToken bad = new FalseToken();
        vm.startPrank(owner);
        vault.setToken(address(bad), true);
        vault.grantSession(agent, address(bad), limits());
        vm.stopPrank();
        vm.prank(agent);
        vm.expectRevert(V.TransferFailed.selector);
        vault.propose("a", address(bad), trusted, 1);
    }

    /// The token calls back into the vault as the agent-owner: the guard must stop the nested payment.
    function test_reentrancyBlocked() public {
        vm.prank(owner);
        vault.grantSession(address(token), address(token), limits());
        token.setHook(address(vault), abi.encodeCall(V.propose, (bytes32("nested"), address(token), trusted, 1e6)));
        propose("a", trusted, 10e6);
        assertFalse(token.hookSucceeded());
        assertEq(token.balanceOf(trusted), 10e6);
    }

    /// Whatever the agent proposes, without an owner approval or a wait it moves at most the automatic budget.
    function testFuzz_noWaitSpendNeverExceedsAutoBudget(uint128[12] memory amounts) public {
        for (uint256 i; i < amounts.length; i++) {
            uint128 a = uint128(bound(amounts[i], 1, 1_000e6));
            propose(bytes32(i + 1), trusted, a);
        }
        assertLe(token.balanceOf(trusted), 200e6);
    }
}
