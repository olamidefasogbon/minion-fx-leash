// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {PolicyVault} from "../src/PolicyVault.sol";

contract MockToken {
    mapping(address => uint256) public balanceOf;
    bool public failTransfers;
    function mint(address to, uint256 amt) external { balanceOf[to] += amt; }
    function setFail(bool f) external { failTransfers = f; }
    function transfer(address to, uint256 amt) external returns (bool) {
        if (failTransfers) return false;
        require(balanceOf[msg.sender] >= amt, "balance");
        balanceOf[msg.sender] -= amt;
        balanceOf[to] += amt;
        return true;
    }
}

/// A USDT-style token: transfer returns nothing.
contract NoReturnToken {
    mapping(address => uint256) public balanceOf;
    function mint(address to, uint256 amt) external { balanceOf[to] += amt; }
    function transfer(address to, uint256 amt) external {
        balanceOf[msg.sender] -= amt;
        balanceOf[to] += amt;
    }
}

/// A malicious token that calls back into the vault while the vault is mid-transfer.
contract Reenter {
    PolicyVault public vault;
    address public payee;
    bool private entered;
    constructor(PolicyVault v, address p) { vault = v; payee = p; }
    function transfer(address, uint256) external returns (bool) {
        if (!entered) {
            entered = true; // re-enter exactly once, so without a guard the whole call would succeed
            vault.pay(address(this), payee, 1, bytes32(0));
        }
        return true;
    }
}

contract PolicyVaultTest is Test {
    PolicyVault vault;
    MockToken token;
    address owner = address(0xA11CE);
    address guardian = address(0x6A2D);
    address agent = address(0xA6E47);
    address payee = address(0xB0B);
    address stranger = address(0xBAD);
    bytes32 constant JOB = keccak256("job-1");

    function setUp() public {
        vault = new PolicyVault(owner, guardian);
        token = new MockToken();
        token.mint(address(vault), 1_000e6);
        vm.startPrank(owner);
        vault.setToken(address(token), true);
        vault.setPayee(payee, true);
        vault.grantSession(agent, address(token), 300e6, 1 days, uint64(block.timestamp + 7 days));
        vm.stopPrank();
    }

    // ---- happy path
    function test_agentPaysAllowlistedPayee() public {
        vm.expectEmit(true, true, true, true);
        emit PolicyVault.Paid(agent, address(token), payee, 100e6, JOB);
        vm.prank(agent);
        vault.pay(address(token), payee, 100e6, JOB);
        assertEq(token.balanceOf(payee), 100e6);
        assertEq(vault.remaining(agent, address(token)), 200e6);
    }

    function test_worksWithTokensThatReturnNothing() public {
        NoReturnToken t = new NoReturnToken();
        t.mint(address(vault), 50e6);
        vm.startPrank(owner);
        vault.setToken(address(t), true);
        vault.grantSession(agent, address(t), 50e6, 1 days, uint64(block.timestamp + 1 days));
        vm.stopPrank();
        vm.prank(agent);
        vault.pay(address(t), payee, 10e6, JOB);
        assertEq(t.balanceOf(payee), 10e6);
    }

    // ---- the leash: every way a payment can be refused
    function test_revertsForUnlistedPayee() public {
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(PolicyVault.PayeeNotAllowed.selector, stranger));
        vault.pay(address(token), stranger, 1, JOB);
    }

    function test_revertsForUnlistedToken() public {
        MockToken other = new MockToken();
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(PolicyVault.TokenNotAllowed.selector, address(other)));
        vault.pay(address(other), payee, 1, JOB);
    }

    function test_revertsWithoutSession() public {
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(PolicyVault.NoSession.selector, stranger, address(token)));
        vault.pay(address(token), payee, 1, JOB);
    }

    function test_revertsOverCap() public {
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(PolicyVault.CapExceeded.selector, 301e6, 300e6));
        vault.pay(address(token), payee, 301e6, JOB);
    }

    function test_capAccumulatesAcrossPayments() public {
        vm.startPrank(agent);
        vault.pay(address(token), payee, 200e6, JOB);
        vault.pay(address(token), payee, 100e6, JOB);
        vm.expectRevert(abi.encodeWithSelector(PolicyVault.CapExceeded.selector, 1, 0));
        vault.pay(address(token), payee, 1, JOB);
        vm.stopPrank();
    }

    function test_capResetsEachPeriod() public {
        vm.prank(agent);
        vault.pay(address(token), payee, 300e6, JOB);
        vm.warp(block.timestamp + 1 days);
        assertEq(vault.remaining(agent, address(token)), 300e6);
        vm.prank(agent);
        vault.pay(address(token), payee, 300e6, JOB);
        assertEq(token.balanceOf(payee), 600e6);
    }

    function test_revertsAfterExpiry() public {
        uint64 exp = uint64(block.timestamp + 7 days);
        vm.warp(exp);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(PolicyVault.SessionExpired.selector, exp));
        vault.pay(address(token), payee, 1, JOB);
        assertEq(vault.remaining(agent, address(token)), 0);
    }

    function test_revokeIsInstant() public {
        vm.prank(owner);
        vault.revokeSession(agent, address(token));
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(PolicyVault.NoSession.selector, agent, address(token)));
        vault.pay(address(token), payee, 1, JOB);
    }

    function test_removingAPayeeStopsPayments() public {
        vm.prank(owner);
        vault.setPayee(payee, false);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(PolicyVault.PayeeNotAllowed.selector, payee));
        vault.pay(address(token), payee, 1, JOB);
    }

    function test_failedTransferRevertsAndDoesNotSpendCap() public {
        token.setFail(true);
        vm.prank(agent);
        vm.expectRevert(PolicyVault.TransferFailed.selector);
        vault.pay(address(token), payee, 10e6, JOB);
        assertEq(vault.remaining(agent, address(token)), 300e6); // revert rolled the spend back
    }

    function test_reentrancyIsBlocked() public {
        Reenter bad = new Reenter(vault, payee);
        vm.startPrank(owner);
        vault.setToken(address(bad), true);
        // Give the malicious token a session too, so the re-entrant call would succeed if the guard were missing.
        vault.grantSession(agent, address(bad), 100, 1 days, uint64(block.timestamp + 1 days));
        vault.grantSession(address(bad), address(bad), 100, 1 days, uint64(block.timestamp + 1 days));
        vm.stopPrank();
        vm.prank(agent);
        vm.expectRevert(PolicyVault.TransferFailed.selector); // the inner Reentrancy revert makes the transfer fail
        vault.pay(address(bad), payee, 1, JOB);
    }

    // ---- guardian: pause only
    function test_guardianCanPauseButNotUnpause() public {
        vm.prank(guardian);
        vault.pause();
        assertTrue(vault.paused());
        vm.prank(agent);
        vm.expectRevert(PolicyVault.Paused.selector);
        vault.pay(address(token), payee, 1, JOB);
        assertEq(vault.remaining(agent, address(token)), 0);

        vm.prank(guardian);
        vm.expectRevert(PolicyVault.NotOwner.selector);
        vault.unpause();
    }

    function test_guardianCannotPayOrWithdraw() public {
        vm.startPrank(guardian);
        vm.expectRevert(abi.encodeWithSelector(PolicyVault.NoSession.selector, guardian, address(token)));
        vault.pay(address(token), payee, 1, JOB);
        vm.expectRevert(PolicyVault.NotOwner.selector);
        vault.withdraw(address(token), guardian, 1);
        vm.stopPrank();
    }

    function test_onlyOwnerCanUnpauseAndResume() public {
        vm.prank(guardian);
        vault.pause();
        vm.prank(owner);
        vault.unpause();
        vm.prank(agent);
        vault.pay(address(token), payee, 1, JOB);
    }

    function test_strangerCannotPause() public {
        vm.prank(stranger);
        vm.expectRevert(PolicyVault.NotOwnerOrGuardian.selector);
        vault.pause();
    }

    // ---- owner-only admin
    function test_adminFunctionsAreOwnerOnly() public {
        vm.startPrank(agent);
        vm.expectRevert(PolicyVault.NotOwner.selector);
        vault.setPayee(stranger, true);
        vm.expectRevert(PolicyVault.NotOwner.selector);
        vault.setToken(address(token), false);
        vm.expectRevert(PolicyVault.NotOwner.selector);
        vault.grantSession(agent, address(token), type(uint128).max, 1, uint64(block.timestamp + 1));
        vm.expectRevert(PolicyVault.NotOwner.selector);
        vault.revokeSession(agent, address(token));
        vm.expectRevert(PolicyVault.NotOwner.selector);
        vault.withdraw(address(token), agent, 1);
        vm.expectRevert(PolicyVault.NotOwner.selector);
        vault.setGuardian(agent);
        vm.stopPrank();
    }

    function test_ownerCanWithdraw() public {
        vm.prank(owner);
        vault.withdraw(address(token), owner, 400e6);
        assertEq(token.balanceOf(owner), 400e6);
    }

    function test_badSessionsAreRejected() public {
        vm.startPrank(owner);
        vm.expectRevert(PolicyVault.BadSession.selector);
        vault.grantSession(agent, address(token), 0, 1 days, uint64(block.timestamp + 1 days));
        vm.expectRevert(PolicyVault.BadSession.selector);
        vault.grantSession(agent, address(token), 1, 0, uint64(block.timestamp + 1 days));
        vm.expectRevert(PolicyVault.BadSession.selector);
        vault.grantSession(agent, address(token), 1, 1 days, uint64(block.timestamp));
        vm.stopPrank();
    }

    // ---- fuzz: within one window the agent can never move more than the cap
    function testFuzz_neverExceedsCapInAWindow(uint96[8] memory amounts) public {
        uint256 total;
        for (uint256 i = 0; i < amounts.length; i++) {
            uint256 amt = uint256(amounts[i]) % 200e6;
            vm.prank(agent);
            try vault.pay(address(token), payee, amt, JOB) { total += amt; } catch {}
        }
        assertLe(total, 300e6);
        assertEq(token.balanceOf(payee), total);
    }
}
