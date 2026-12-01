// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {ProfileRegistry} from "../src/ProfileRegistry.sol";

/// @notice Deploy ProfileRegistry to Polygon Amoy.
///
/// Usage (NEVER use a funded/real key — generate a test-only burner):
///   cast wallet new                     # save the output somewhere safe-ish
///   export DEPLOYER_PRIVATE_KEY=0x...
///   # optional: export RPC_URL=https://polygon-amoy.g.alchemy.com/v2/<key>
///   forge script script/Deploy.s.sol \
///     --rpc-url $RPC_URL --broadcast -vvvv
///
/// Amoy RPC defaults to the free public endpoint if RPC_URL is unset.
/// Get testnet MATIC from https://faucet.polygon.technology (select Amoy).
contract Deploy is Script {
    function run() external returns (ProfileRegistry registry) {
        uint256 deployerKey = vm.envUint("DEPLOYER_PRIVATE_KEY");
        vm.startBroadcast(deployerKey);
        registry = new ProfileRegistry();
        vm.stopBroadcast();

        console2.log("ProfileRegistry deployed to:", address(registry));
        console2.log("Next steps:");
        console2.log("  1. Record this address in services/identity (.env REGISTRY_ADDRESS)");
        console2.log("  2. Verify on https://amoy.polygonscan.com/address/%s", address(registry));
        console2.log(unicode"  3. The deployer key can now be discarded — the contract has no admin.");
    }
}
