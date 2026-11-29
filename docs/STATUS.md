# Frehold — Status & Notes

*Working notes for Caiden. Evenings-only, no deadlines. Rebuilt Nov 29 2026
after a backup failure cost the original tree — specs survived in chat, code
rebuilt against the same tests. Lesson: commit to a remote.*

## Current state (all tests green)

- **contracts/** — ProfileRegistry, 12/12 forge tests. North-star proofs:
  deployer cannot unlink wallets, profile cannot be deleted/overwritten,
  third parties cannot move wallets, wallet-change survival works.
- **packages/license-verifier/** — 5/5 tests. Publish→wrap→unwrap round trip
  proven; casual sharing dies; publisher binding + sha-256 integrity hold
  across arbitrary mirrors. (Note: @noble v2 requires `.js` import specifiers.)
- **services/identity/** — 3/3 tests. SIWE verify requires recovered signer
  to match declared address; registry reads best-effort (signature is the
  security boundary).

## Remaining before dogfooding

- [ ] Deploy ProfileRegistry to Amoy (forge script + TEST-ONLY burner key)
- [ ] Point REGISTRY_ADDRESS at deployment; re-run service against fork
- [ ] Relayer stub submitting encoded calldata (encoders exist in RegistryClient)
- [ ] Dogfood: Tangem SIWE sign-in → link → export → wallet change → verify
- [ ] Minimal reader app consuming license-verifier
- [ ] Encrypt BBA prologue PDF; sell one copy to a friend manually

## Rules

- Chain is source of truth; company is a cache.
- No admin entrypoints, no proxy, no pause.
- Key export always available, prominently.
- Points are ordinary save data, never tokens.
