// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {ProfileRegistry} from "../src/ProfileRegistry.sol";

/// @notice Deploy ProfileRegistry to Polygon MAINNET.
///
/// This is contract #001 of Frehold — public, permanent, no admin.
/// Run with a funded key (tiny gas cost, ~$0.01).
///   export MAINNET_DEPLOYER_PRIVATE_KEY=0x...
///   export MAINNET_RPC_URL=https://polygon-bor-rpc.publicnode.com   (or alchemy/infura)
///   forge script script/DeployMainnet.s.sol --rpc-url $MAINNET_RPC_URL --broadcast -vvvv
contract DeployMainnet is Script {
    function run() external returns (ProfileRegistry registry) {
        uint256 deployerKey = vm.envUint("MAINNET_DEPLOYER_PRIVATE_KEY");
        vm.startBroadcast(deployerKey);
        registry = new ProfileRegistry();
        vm.stopBroadcast();

        console2.log("ProfileRegistry (MAINNET) deployed to:", address(registry));
        console2.log("This contract is permanent, admin-less, and public.");
        console2.log("Verify on https://polygonscan.com/address/%s", address(registry));
    }
}
