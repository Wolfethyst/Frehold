# Deploying ProfileRegistry to Polygon MAINNET — contract #001

The real one. Public, permanent, admin-less. Gas budget: < $0.05 of POL.

## Preconditions
- [ ] Deployer wallet holds >= $0.10 of POL for gas
- [ ] Working mainnet RPC: https://polygon-bor-rpc.publicnode.com (verified
      live; polygon-rpc.com and polygon.technology public endpoints are retired)

## Who deploys?
Either; the contract grants the deployer ZERO power (no admin). Use a fresh
burner: `cast wallet new`, fund it with ~$2 of POL (swap a slice of USDC in
the Tangem app or via Coinbase), deploy, discard.

## Run (fish)
```fish
set -x MAINNET_RPC_URL https://polygon-bor-rpc.publicnode.com
set -x MAINNET_DEPLOYER_PRIVATE_KEY 0x<burner key>
cd ~/Projects/Frehold/contracts
forge script script/DeployMainnet.s.sol --rpc-url $MAINNET_RPC_URL --broadcast -vvvv
# then: unset the key, clear history
set -e MAINNET_DEPLOYER_PRIVATE_KEY
```

## After
1. Record the address in docs/STATUS.md and services/identity/.env
2. Verify source on polygonscan — the public, checkable "no admin" proof
3. Switch the sign-in page + service to chain 137 (mainnet); Amoy remains the
   experimental sandbox
4. Dogfood for real: Tangem ring SIWE sign-in -> createProfile on MAINNET ->
   the first permanent Frehold profile
