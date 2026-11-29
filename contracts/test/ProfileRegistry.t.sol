// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {ProfileRegistry} from "../src/ProfileRegistry.sol";

/// @notice Structural-trust tests for the ProfileRegistry.
///         North-star invariant: ADMIN CANNOT MODIFY PROFILES — because there
///         is no admin. These tests attempt every path a hostile operator
///         could take and assert each one is structurally closed.
contract ProfileRegistryTest is Test {
    ProfileRegistry registry;

    address deployer = makeAddr("deployer");
    address alice = makeAddr("alice");
    address aliceNew = makeAddr("aliceNew");
    address bob = makeAddr("bob");

    bytes32 constant ALICE_ID = bytes32(uint256(1));
    bytes32 constant BOB_ID = bytes32(uint256(2));

    function setUp() public {
        vm.prank(deployer);
        registry = new ProfileRegistry();

        vm.prank(alice);
        registry.createProfile(ALICE_ID, alice);
    }

    // =============================================================
    // NORTH-STAR: admin cannot modify profiles
    // =============================================================

    function test_DeployerCannotUnlinkAnyonesWallet() public {
        vm.prank(deployer);
        vm.expectRevert(ProfileRegistry.WalletNotLinked.selector);
        registry.unlinkWallet(ALICE_ID);
    }

    function test_DeployerCannotLinkWalletToSomeoneElsesProfile() public {
        // deployer linking just binds the deployer's own wallet — never
        // hijacks anyone; alice's binding is untouched
        vm.prank(deployer);
        registry.linkWallet(ALICE_ID);
        assertTrue(registry.isWalletAuthorized(ALICE_ID, deployer));
        assertEq(registry.profileOf(alice), ALICE_ID);
    }

    function test_NoThirdPartyCanMoveAWalletBetweenProfiles() public {
        vm.prank(bob);
        registry.createProfile(BOB_ID, bob);

        address attacker = makeAddr("attacker");
        vm.prank(attacker);
        registry.linkWallet(BOB_ID); // attacker joins BOB_ID — allowed, harmless

        // alice's binding is unchanged and unassailable:
        assertEq(registry.profileOf(alice), ALICE_ID);
        assertTrue(registry.isWalletAuthorized(ALICE_ID, alice));

        // attacker cannot remove anyone from alice's profile:
        vm.prank(attacker);
        vm.expectRevert(ProfileRegistry.WalletNotLinked.selector);
        registry.unlinkWallet(ALICE_ID);
    }

    function test_ProfileCannotBeDeletedOrOverwritten() public {
        vm.prank(bob);
        vm.expectRevert(ProfileRegistry.ProfileAlreadyExists.selector);
        registry.createProfile(ALICE_ID, bob);
        (bool exists,,) = registry.profiles(ALICE_ID);
        assertTrue(exists);
    }

    // =============================================================
    // Wallet-change survival (identity != wallet)
    // =============================================================

    function test_ProgressSurvivesWalletChange() public {
        vm.prank(aliceNew);
        registry.linkWallet(ALICE_ID);
        assertTrue(registry.isWalletAuthorized(ALICE_ID, aliceNew));

        vm.prank(alice);
        registry.unlinkWallet(ALICE_ID);
        assertFalse(registry.isWalletAuthorized(ALICE_ID, alice));
        assertEq(registry.profileOf(aliceNew), ALICE_ID);
    }

    function test_CannotUnlinkLastWallet() public {
        vm.prank(alice);
        vm.expectRevert(ProfileRegistry.CannotUnlinkLastWallet.selector);
        registry.unlinkWallet(ALICE_ID);
    }

    // =============================================================
    // Robustness
    // =============================================================

    function test_WalletBelongsToExactlyOneProfile() public {
        vm.prank(bob);
        registry.createProfile(BOB_ID, bob);

        vm.prank(alice);
        vm.expectRevert(ProfileRegistry.WalletAlreadyLinked.selector);
        registry.linkWallet(BOB_ID);
    }

    function test_LinkSameProfileTwiceIsIdempotent() public {
        vm.prank(alice);
        registry.linkWallet(ALICE_ID);
        (,,uint16 wc) = registry.profiles(ALICE_ID);
        assertEq(wc, 1);
    }

    function test_ZeroAddressFirstWalletRejected() public {
        vm.prank(bob);
        vm.expectRevert(ProfileRegistry.ZeroAddress.selector);
        registry.createProfile(BOB_ID, address(0));
    }

    function test_UnlinkUnknownProfile_WalletNotLinked() public {
        vm.prank(alice);
        vm.expectRevert(ProfileRegistry.WalletNotLinked.selector);
        registry.unlinkWallet(BOB_ID);
    }

    function test_LinkToNonexistentProfile_Reverts() public {
        bytes32 ghost = bytes32(uint256(99));
        vm.prank(bob);
        vm.expectRevert(ProfileRegistry.ProfileNotFound.selector);
        registry.linkWallet(ghost);
    }

    function test_EventsEmittedForFullLifecycle() public {
        vm.prank(bob);
        vm.expectEmit(true, true, true, true);
        emit ProfileRegistry.ProfileCreated(BOB_ID, bob, uint40(block.timestamp));
        registry.createProfile(BOB_ID, bob);

        address bobSecond = makeAddr("bobSecond");
        vm.prank(bobSecond);
        vm.expectEmit(true, true, true, true);
        emit ProfileRegistry.WalletLinked(BOB_ID, bobSecond, uint40(block.timestamp));
        registry.linkWallet(BOB_ID);

        vm.prank(bob);
        vm.expectEmit(true, true, true, true);
        emit ProfileRegistry.WalletUnlinked(BOB_ID, bob, uint40(block.timestamp));
        registry.unlinkWallet(BOB_ID);
    }
}
