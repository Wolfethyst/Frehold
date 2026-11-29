// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title ProfileRegistry
/// @notice Maps profileId -> authorized wallets. Identity != wallet.
///         A profile is the durable identity; wallets are replaceable doors.
///         Admin powers: NONE — the chain is the source of truth.
/// @dev profileId is an opaque bytes32 chosen by the identity service on the
///      client side (e.g. hash of a random uuid); the contract never sees
///      emails or any personal data.
contract ProfileRegistry {
    // ---------------------------------------------------------------
    // Types & storage
    // ---------------------------------------------------------------

    struct Profile {
        bool exists;
        uint40 createdAt;
        uint16 walletCount;
    }

    /// @notice profileId => profile metadata
    mapping(bytes32 => Profile) public profiles;

    /// @notice profileId => wallet => authorized?
    mapping(bytes32 => mapping(address => bool)) public isAuthorizedWallet;

    /// @notice wallet => profileId (reverse index; a wallet serves at most
    ///         one profile)
    mapping(address => bytes32) public walletProfile;

    event ProfileCreated(bytes32 indexed profileId, address indexed firstWallet, uint40 timestamp);
    event WalletLinked(bytes32 indexed profileId, address indexed wallet, uint40 timestamp);
    event WalletUnlinked(bytes32 indexed profileId, address indexed wallet, uint40 timestamp);

    // ---------------------------------------------------------------
    // Errors (custom, gas-cheap)
    // ---------------------------------------------------------------

    error ProfileAlreadyExists();
    error ProfileNotFound();
    error WalletNotLinked();
    error CannotUnlinkLastWallet();
    error ZeroAddress();
    error WalletAlreadyLinked();

    // ---------------------------------------------------------------
    // Profile lifecycle
    // ---------------------------------------------------------------

    /// @notice Create a profile. Uniqueness of profileId is the only guard —
    ///         the contract intentionally has no gatekeeper.
    function createProfile(bytes32 profileId, address firstWallet) external {
        if (profiles[profileId].exists) revert ProfileAlreadyExists();
        profiles[profileId].exists = true;
        profiles[profileId].createdAt = uint40(block.timestamp);
        _linkWallet(profileId, firstWallet);
        emit ProfileCreated(profileId, firstWallet, uint40(block.timestamp));
    }

    /// @notice Add msg.sender's wallet to a profile (self-service linking).
    ///         Relayed/embedded-wallet users go through signature-based
    ///         linking post-MVP.
    function linkWallet(bytes32 profileId) external {
        if (!profiles[profileId].exists) revert ProfileNotFound();
        _linkWallet(profileId, msg.sender);
        emit WalletLinked(profileId, msg.sender, uint40(block.timestamp));
    }

    /// @notice Remove msg.sender's wallet from a profile.
    ///         Guardrail: never the last wallet — a zero-wallet profile would
    ///         orphan its licenses and saves.
    function unlinkWallet(bytes32 profileId) external {
        if (walletProfile[msg.sender] != profileId) revert WalletNotLinked();
        if (profiles[profileId].walletCount <= 1) revert CannotUnlinkLastWallet();
        isAuthorizedWallet[profileId][msg.sender] = false;
        profiles[profileId].walletCount--;
        delete walletProfile[msg.sender];
        emit WalletUnlinked(profileId, msg.sender, uint40(block.timestamp));
    }

    // ---------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------

    function isWalletAuthorized(bytes32 profileId, address wallet) external view returns (bool) {
        return isAuthorizedWallet[profileId][wallet];
    }

    function profileOf(address wallet) external view returns (bytes32) {
        return walletProfile[wallet];
    }

    // ---------------------------------------------------------------
    // Internal
    // ---------------------------------------------------------------

    function _linkWallet(bytes32 profileId, address wallet) internal {
        if (wallet == address(0)) revert ZeroAddress();
        if (walletProfile[wallet] != bytes32(0)) {
            if (walletProfile[wallet] != profileId) revert WalletAlreadyLinked();
            return; // already linked to this profile — idempotent
        }
        isAuthorizedWallet[profileId][wallet] = true;
        walletProfile[wallet] = profileId;
        profiles[profileId].walletCount++;
    }
}
