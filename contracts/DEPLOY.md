# Deploying ProfileRegistry to Polygon Amoy

1. **Burner key only.** `cast wallet new` → this key holds testnet MATIC and
   nothing else. Never a Tangem seed, never a funded key. The contract has no
   admin, so the deployer key's ongoing power is zero — it can be thrown away
   after deployment.
2. Fund the burner: https://faucet.polygon.technology (choose Amoy).
3. Run:
   ```sh
   export DEPLOYER_PRIVATE_KEY=0x...        # burner
   export RPC_URL=...                        # optional; public endpoint default
   forge script script/Deploy.s.sol --rpc-url $RPC_URL --broadcast -vvvv
   ```
4. Copy the printed address into `services/identity/.env` as REGISTRY_ADDRESS.
5. Verify the "no admin" property live: the deployer can call linkWallet only
   as itself, unlink only itself, and never delete — polygonscan's "Write
   contract" tab is the public proof.

## Why burner-only is also the philosophical answer

The structural-trust promise is "the chain is the source of truth, the
company is a cache." A deployer key with privileges would be a permanent
temptation and a permanent attack surface. This contract grants the deployer
nothing after creation, so the correct posture is: use it once, then let it
rot. The rotation story lives in the *registry* (wallets link/unlink
themselves), not in an owner key.
