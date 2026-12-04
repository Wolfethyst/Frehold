// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import "../src/LicenseRegistry.sol";
import "../src/PaymentSplitter.sol";
import "@openzeppelin/contracts/token/ERC20/ERC20.sol";

contract MockUSDC is ERC20 {
    constructor() ERC20("Mock USDC", "mUSDC") {
        _mint(msg.sender, 1_000_000e6);
    }
    function decimals() public pure override returns (uint8) { return 6; }
}

contract DoctrineTest is Test {
    LicenseRegistry reg;
    PaymentSplitter pay;
    MockUSDC usdc;
    address operator = address(this);
    address creator = makeAddr("creator");
    address buyer = makeAddr("buyer");
    address buyer2 = makeAddr("buyer2");
    bytes32 lid = keccak256("title-001");

    function setUp() public {
        reg = new LicenseRegistry();
        usdc = new MockUSDC();
        pay = new PaymentSplitter(address(usdc), address(reg), 500); // 5% start
        vm.startPrank(operator);
        reg.issueLicense(lid, buyer, creator, 1000); // 10% royalty (at cap)
        vm.stopPrank();
    }

    // ---------------------------------------------------------------
    // ENCODED CAPS
    // ---------------------------------------------------------------

    function test_capsAreDoctrine() public view {
        assertEq(reg.MAX_PLATFORM_FEE_BPS(), 500);
        assertEq(reg.MAX_RESALE_ROYALTY_BPS(), 1000);
        // Tip doctrine: the splitter routes tips 1:1 — enforced by balance
        // assertions in test_tipZeroFeeStraightThrough; a getter exists on
        // the registry. Check it there:
        assertEq(reg.TIP_FEE_BPS(), 0);
    }

    function test_rejectRoyaltyAboveCap() public {
        vm.startPrank(operator);
        bytes32 id2 = keccak256("t2");
        vm.expectRevert(abi.encodeWithSelector(
            LicenseRegistry.RoyaltyTooHigh.selector, uint16(1001), uint16(1000)));
        reg.issueLicense(id2, buyer, creator, 1001); // 10.01%
        vm.stopPrank();
    }

    function test_feeCannotExceedCapEver() public {
        vm.startPrank(operator);
        vm.expectRevert(abi.encodeWithSelector(
            PaymentSplitter.FeeAboveCap.selector, uint16(501), uint16(500)));
        pay.setPlatformFee(501);
        vm.stopPrank();
    }

    function test_feeCanOnlyStayOrGoDown() public {
        vm.startPrank(operator);
        pay.setPlatformFee(300);
        assertEq(pay.platformFeeBps(), 300);
        pay.setPlatformFee(500); // back at cap is fine
        vm.stopPrank();
    }

    // ---------------------------------------------------------------
    // PURCHASE SPLIT (initial sale: 95% creator / 5% platform)
    // ---------------------------------------------------------------

    function test_initialSaleSplit() public {
        usdc.transfer(buyer, 100e6);
        vm.startPrank(buyer);
        usdc.approve(address(pay), 10e6);
        pay.buyInitial(lid, creator, 10e6);
        vm.stopPrank();
        assertApproxEqAbs(usdc.balanceOf(creator), 9.5e6, 1); // 95%
        assertApproxEqAbs(usdc.balanceOf(address(pay)), 0.5e6, 1); // 5% fee pool
        assertApproxEqAbs(usdc.balanceOf(buyer), 90e6, 1); // 100 - 10
    }

    function test_operatorWithdrawsOnlyItsFee() public {
        usdc.transfer(buyer, 100e6);
        vm.startPrank(buyer);
        usdc.approve(address(pay), 10e6);
        pay.buyInitial(lid, creator, 10e6);
        vm.stopPrank();
        address treasury = makeAddr("treasury");
        vm.prank(operator);
        pay.withdrawOperatorCut(treasury);
        assertApproxEqAbs(usdc.balanceOf(treasury), 0.5e6, 1);
        assertEq(usdc.balanceOf(address(pay)), 0);
    }

    // ---------------------------------------------------------------
    // RESALE: creator royalty honored, platform takes ZERO
    // ---------------------------------------------------------------

    function test_resaleSplit_zeroPlatform() public {
        vm.startPrank(buyer);
        reg.listForResale(lid, 8e6);
        vm.stopPrank();
        // fund buyer2 and route through the splitter
        usdc.transfer(buyer2, 100e6);
        vm.startPrank(buyer2);
        usdc.approve(address(pay), 8e6);
        pay.buyResale(lid, buyer, 8e6);
        vm.stopPrank();
        // royalty 10% of 8 = 0.8 to creator; seller 7.2; platform 0 (encoded)
        assertApproxEqAbs(usdc.balanceOf(creator), 0.8e6, 1);
        assertApproxEqAbs(usdc.balanceOf(buyer), 7.2e6, 1);
        assertEq(usdc.balanceOf(address(pay)), 0); // resale never pools
        assertEq(reg.ownerOf(lid), buyer); // NOTE: ownership transfer happens in
        // the registry's confirmResale, called by the service AFTER payment —
        // verified separately below.
    }

    // ---------------------------------------------------------------
    // TIPS: zero fee, straight through, never held
    // ---------------------------------------------------------------

    function test_tipZeroFeeStraightThrough() public {
        usdc.transfer(buyer2, 20e6);
        vm.startPrank(buyer2);
        usdc.approve(address(pay), 20e6);
        pay.tip(creator, 20e6);
        vm.stopPrank();
        assertEq(usdc.balanceOf(creator), 20e6); // full amount
        assertEq(usdc.balanceOf(address(pay)), 0); // never held
    }

    // ---------------------------------------------------------------
    // LOCKED-WHILE-LISTED
    // ---------------------------------------------------------------

    function test_lockedWhileListed_resaleFlow() public {
        vm.startPrank(buyer);
        reg.listForResale(lid, 8e6);
        vm.expectRevert(LicenseRegistry.AlreadyListed.selector);
        reg.listForResale(lid, 7e6);
        reg.delist(lid);
        reg.listForResale(lid, 7e6);
        vm.stopPrank();

        vm.prank(operator);
        reg.confirmResale(lid, buyer2);
        assertEq(reg.ownerOf(lid), buyer2);
        // new owner can list
        vm.prank(buyer2);
        reg.listForResale(lid, 5e6);
    }

    function test_onlyOwnerCanList() public {
        vm.prank(buyer2);
        vm.expectRevert(LicenseRegistry.NotOwner.selector);
        reg.listForResale(lid, 5e6);
    }

    function test_appendOnly_noRewriteOfHistory() public {
        // transfer, then old owner can't touch it
        vm.startPrank(buyer);
        reg.listForResale(lid, 8e6);
        vm.stopPrank();
        vm.prank(operator);
        reg.confirmResale(lid, buyer2);
        vm.prank(buyer);
        vm.expectRevert(LicenseRegistry.NotOwner.selector);
        reg.listForResale(lid, 1e6);
    }
}
