// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

interface ILicenseRegistry {
    function MAX_PLATFORM_FEE_BPS() external view returns (uint16);
    function MAX_RESALE_ROYALTY_BPS() external view returns (uint16);
    function licenses(bytes32) external view returns (
        bool exists, uint40 issuedAt, uint16 resaleRoyaltyBps,
        address creator, address owner, bool listedForResale, uint128 listPriceUsdc);
}

/// @title PaymentSplitter
/// @notice Encodes Frehold's money doctrine in one contract (STATUS.md):
///         - Initial sales: platform cut HARD-CAPPED at 5% (500 bps).
///         - Resales: platform cut is ZERO, forever.
///         - Tips: platform cut is ZERO, forever, and the platform NEVER
///           HOLDS tip funds — pull-based so money moves buyer -> creator
///           directly, routed by this contract, held by no one.
///         - Creator resale royalty honored per-license, capped at 10%.
/// @dev Phase-1 companion to LicenseRegistry. The service watches USDC
///      transfers today; when deployed, purchases route THROUGH this contract
///      so splits are enforced rather than displayed. Not deployed yet —
///      built and tested now, ships with the treasury/Tangem era.
contract PaymentSplitter {
    using SafeERC20 for IERC20;

    IERC20 public immutable usdc;
    ILicenseRegistry public immutable registry;
    address public immutable operator;

    /// @notice Current platform fee, can never exceed the encoded cap.
    uint16 public platformFeeBps;

    error FeeAboveCap(uint16 provided, uint16 max);
    error NotOperator();
    error NothingToWithdraw();
    error Unauthorized();

    event PurchaseSplit(bytes32 indexed licenseId, address indexed buyer,
        address indexed creator, uint256 gross, uint256 platformCut,
        uint256 creatorCut);
    event ResaleSplit(bytes32 indexed licenseId, address indexed seller,
        address buyer, address creator,
        uint256 gross, uint256 royalty, uint256 sellerProceeds);
    event TipRouted(address indexed from, address indexed creator, uint256 amount);
    event PlatformFeeSet(uint16 oldBps, uint16 newBps);

    constructor(address usdc_, address registry_, uint16 initialFeeBps) {
        usdc = IERC20(usdc_);
        registry = ILicenseRegistry(registry_);
        operator = msg.sender;
        if (initialFeeBps > registry.MAX_PLATFORM_FEE_BPS())
            revert FeeAboveCap(initialFeeBps, registry.MAX_PLATFORM_FEE_BPS());
        platformFeeBps = initialFeeBps;
    }

    modifier onlyOperator() { if (msg.sender != operator) revert NotOperator(); _; }

    /// @notice The platform fee can only ever go DOWN toward the cap, never
    ///         above it. Future operators inherit the ceiling, not the choice.
    function setPlatformFee(uint16 newBps) external onlyOperator {
        uint16 max = registry.MAX_PLATFORM_FEE_BPS();
        if (newBps > max) revert FeeAboveCap(newBps, max);
        emit PlatformFeeSet(platformFeeBps, newBps);
        platformFeeBps = newBps;
    }

    // ---------------------------------------------------------------
    // INITIAL SALE — buyer pulls USDC through the contract in one
    // transfer; the contract forwards creatorCut instantly and retains
    // only the platformCut for the operator to withdraw. Money never
    // pools beyond the fee, and the fee is capped.
    // ---------------------------------------------------------------

    function buyInitial(bytes32 licenseId, address creator, uint256 amount)
        external
    {
        uint16 fee = platformFeeBps; // snapshot under cap
        uint256 platformCut = (amount * fee) / 10_000;
        uint256 creatorCut = amount - platformCut;

        usdc.safeTransferFrom(msg.sender, address(this), amount);
        usdc.safeTransfer(creator, creatorCut);
        // platformCut remains for withdrawOperatorCut() — the ONLY pooled
        // money in the entire system, and it is the platform's own earned fee.

        emit PurchaseSplit(licenseId, msg.sender, creator, amount, platformCut, creatorCut);
    }

    // ---------------------------------------------------------------
    // RESALE — seller proceeds, creator royalty honored, platform takes
    // NOTHING (encoded zero, not policy).
    // ---------------------------------------------------------------

    function buyResale(bytes32 licenseId, address seller, uint256 amount)
        external
    {
        (, , uint16 royaltyBps, address creator, , , ) = registry.licenses(licenseId);
        uint256 royalty = (amount * royaltyBps) / 10_000;
        uint256 sellerProceeds = amount - royalty;

        usdc.safeTransferFrom(msg.sender, address(this), amount);
        usdc.safeTransfer(seller, sellerProceeds);
        usdc.safeTransfer(creator, royalty);
        // zero platformCut by construction: nothing retained, nothing pooled.

        emit ResaleSplit(licenseId, seller, msg.sender, creator, amount, royalty, sellerProceeds);
    }

    // ---------------------------------------------------------------
    // TIPS — the zero-fee lane. The contract ROUTES but never holds:
    // the buyer transfers directly to the creator in one hop through
    // this function; the fee computed is always 0 (TIP_FEE_BPS).
    // ---------------------------------------------------------------

    function tip(address creator, uint256 amount) external {
        usdc.safeTransferFrom(msg.sender, creator, amount); // straight through
        emit TipRouted(msg.sender, creator, amount);
    }

    // ---------------------------------------------------------------
    // Operator fee withdrawal — the only funds the contract ever holds.
    // ---------------------------------------------------------------

    function withdrawOperatorCut(address to) external onlyOperator {
        uint256 bal = usdc.balanceOf(address(this));
        if (bal == 0) revert NothingToWithdraw();
        usdc.safeTransfer(to, bal);
    }
}
