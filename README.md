# Frehold

You bought it. You should own it.

Ownership-first digital media distribution: buyers purchase encrypted media and
truly own permanent, non-revocable copies. The chain is the ownership registry;
Arweave is permanent storage; the player verifies ownership locally — no
phone-home, ever. The company is a cache, not a warehouse.

## Layout

- `contracts/` — ProfileRegistry (identity ≠ wallet). No admin, no proxy, no pause.
- `packages/license-verifier/` — pure local ownership verification + decryption.
- `services/identity/` — stateless cache: SIWE verify, wallet→profile reads.
- `apps/reader/` — minimal encrypted reader (next up).
- `docs/` — working notes.

## Tooling (portable, lives in ~/Projects/.toolchain)

- Node 22: `export PATH=$HOME/Projects/.toolchain/node/bin:$PATH`
- Foundry: `export PATH=$HOME/Projects/.toolchain/foundry:$PATH`

## Running tests

```sh
# contracts
cd contracts && forge test
# license-verifier
cd packages/license-verifier && npm install && npm test
# identity service
cd services/identity && npm install && npm test
```

## Rules this codebase must never break

- The chain is the source of truth; the company is a cache.
- No admin entrypoints, no upgradeability proxy, no pause switch.
- Key export always available, prominently.
- Points are ordinary save data, never tokens.
