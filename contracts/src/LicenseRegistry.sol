// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title LicenseRegistry
/// @notice Permanent ownership records for purchased works. NOT an NFT:
///         no token interface, no metadata, no approval machinery — a county
///         recorder, not a collectible. Doctrine (STATUS.md): the registry
///         governs economics (who owns, who may sell, who gets paid), never
///         bytes. Writers: the operator only, and records are APPEND-ONLY —
///         ownership can change hands via the encoded transfer path, but no
///         one, including the operator, can rewrite history.
contract LicenseRegistry {
    // -------------------------------------------------------------------
    // Doctrine constants — encoded, not promised
    // -------------------------------------------------------------------

    /// @notice Hard cap on the platform's cut of an initial sale. 500 = 5%.
    uint16 public constant MAX_PLATFORM_FEE_BPS = 500;

    /// @notice Hard cap on a creator-set resale royalty. 1000 = 10%.
    uint16 public constant MAX_RESALE_ROYALTY_BPS = 1000;

    /// @notice Tips are NEVER charged a platform fee. Encoded zero.
    uint16 public constant TIP_FEE_BPS = 0;

    // -------------------------------------------------------------------
    // Types & storage
    // -------------------------------------------------------------------

    struct License {
        bool exists;
        uint40 issuedAt;          // first-sale time
        uint16 resaleRoyaltyBps;  // creator's cut of any resale (capped)
        address creator;          // rightsholder payout address
        address owner;            // current owner
        bool listedForResale;     // locked-while-listed
        uint128 listPriceUsdc;    // asking price when listed
    }

    /// @notice licenseId => License
    mapping(bytes32 => License) public licenses;

    /// @notice owner => licenseId => exists (per-owner catalog)
    mapping(address => mapping(bytes32 => bool)) public ownedBy;

    /// @notice every licenseId ever issued, for escrow reconstruction
    bytes32[] public licenseIndex;

    address public immutable operator;

    event LicenseIssued(bytes32 indexed licenseId, address indexed buyer,
        address creator, uint16 royaltyBps, uint40 timestamp);
    event ResaleListed(bytes32 indexed licenseId, uint128 priceUsdc, uint40 timestamp);
    event ResaleDelisted(bytes32 indexed licenseId, uint40 timestamp);
    event LicenseTransferred(bytes32 indexed licenseId, address indexed from,
        address to, uint128 priceUsdc, uint256 creatorRoyalty,
        uint256 platformAmount, uint40 timestamp);
    /// @dev resale flow hooks: emitted so the service can re-wrap the key to
    ///      the new buyer; the REGISTRY stays out of bytes entirely.
    event ReWrappedTo(bytes32 indexed licenseId, address indexed newOwner);
    event PriceChanged(bytes32 indexed licenseId, uint256 newPriceUsdCents, uint40 timestamp);

    error NotOperator();
    error LicenseNotFound();
    error NotOwner();
    error AlreadyListed();
    error NotListed();
    error RoyaltyTooHigh(uint16 provided, uint16 max);

    constructor() { operator = msg.sender; }

    modifier onlyOperator() {
        if (msg.sender != operator) revert NotOperator();
        _;
    }

    // -------------------------------------------------------------------
    // Issuance (operator-mediated, Phase 1)
    // -------------------------------------------------------------------

    /// @notice Record a first sale. Royalty is creator-chosen, hard-capped.
    function issueLicense(
        bytes32 licenseId,
        address buyer,
        address creator,
        uint16 resaleRoyaltyBps
    ) external onlyOperator {
        if (licenses[licenseId].exists) revert LicenseNotFound(); // id collision
        if (resaleRoyaltyBps > MAX_RESALE_ROYALTY_BPS)
            revert RoyaltyTooHigh(resaleRoyaltyBps, MAX_RESALE_ROYALTY_BPS);

        licenses[licenseId] = License({
            exists: true,
            issuedAt: uint40(block.timestamp),
            resaleRoyaltyBps: resaleRoyaltyBps,
            creator: creator,
            owner: buyer,
            listedForResale: false,
            listPriceUsdc: 0
        });
        ownedBy[buyer][licenseId] = true;
        licenseIndex.push(licenseId);

        emit LicenseIssued(licenseId, buyer, creator, resaleRoyaltyBps, uint40(block.timestamp));
    }

    // -------------------------------------------------------------------
    // Resale: list -> (buyer pays on a separate rail; operator confirms) ->
    // transfer. Locked-while-listed: a listed license cannot double-sell.
    // -------------------------------------------------------------------

    function listForResale(bytes32 licenseId, uint128 priceUsdc) external {
        License storage l = licenses[licenseId];
        if (!l.exists) revert LicenseNotFound();
        if (l.owner != msg.sender) revert NotOwner();
        if (l.listedForResale) revert AlreadyListed();

        l.listedForResale = true;
        l.listPriceUsdc = priceUsdc;
        emit ResaleListed(licenseId, priceUsdc, uint40(block.timestamp));
    }

    function delist(bytes32 licenseId) external {
        License storage l = licenses[licenseId];
        if (!l.exists) revert LicenseNotFound();
        if (l.owner != msg.sender) revert NotOwner();
        if (!l.listedForResale) revert NotListed();

        l.listedForResale = false;
        l.listPriceUsdc = 0;
        emit ResaleDelisted(licenseId, uint40(block.timestamp));
    }

    /// @notice Operator confirms a paid resale (payment verified on the USDC
    ///         rail by the service). Splits are COMPUTED HERE as doctrine —
    ///         callers can verify the amounts, but this contract stays
    ///         USDC-payment-free in Phase 1 (no token transfers here).
    /// @dev When the payment splitter contract era arrives, it will CALL this
    ///      so the registry and the money never disagree.
    function confirmResale(bytes32 licenseId, address newOwner) external onlyOperator {
        License storage l = licenses[licenseId];
        if (!l.exists) revert LicenseNotFound();
        if (!l.listedForResale) revert NotListed();

        // Split math visible on-chain, capped by encoded constants.
        uint256 price = l.listPriceUsdc;
        uint256 royalty = (price * l.resaleRoyaltyBps) / 10_000;
        // Phase 1 doctrine: resales are UNTOUCHED by the platform (0%).
        uint256 platformAmount = 0;

        address from = l.owner;
        ownedBy[from][licenseId] = false;
        l.owner = newOwner;
        l.listedForResale = false;
        l.listPriceUsdc = 0;
        ownedBy[newOwner][licenseId] = true;

        emit LicenseTransferred(licenseId, from, newOwner, uint128(price),
            royalty, platformAmount, uint40(block.timestamp));
        emit ReWrappedTo(licenseId, newOwner);
    }

    // -------------------------------------------------------------------
    // Price changes (creator repricing is a service-layer concern; the
    // registry only records it for the public record)
    // -------------------------------------------------------------------

    function recordPriceChange(bytes32 licenseId, uint256 newPriceUsdCents)
        external onlyOperator
    {
        if (!licenses[licenseId].exists) revert LicenseNotFound();
        emit PriceChanged(licenseId, newPriceUsdCents, uint40(block.timestamp));
    }

    // -------------------------------------------------------------------
    // Views (chain-verify-at-read-time)
    // -------------------------------------------------------------------

    function ownerOf(bytes32 licenseId) external view returns (address) {
        return licenses[licenseId].owner;
    }

    function licenseCount() external view returns (uint256) {
        return licenseIndex.length;
    }
}
