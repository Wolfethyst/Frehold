/**
 * Lane 2 keystone: gasless EIP-3009 USDC spend for invisible wallets.
 *
 * Doctrine: NO CUSTODY. The buyer's own invisible wallet signs a
 * transferWithAuthorization (EIP-3009) directly to the creator's payout
 * address; Frehold's relayer submits it on-chain and eats the ~cent of
 * POL gas. Customer funds move buyer -> creator in ONE hop under the
 * BUYER'S OWN signature. Frehold never holds, pools, or redirects them.
 *
 * Why EIP-3009: invisible wallets have no POL and can't send transactions,
 * but their in-browser viem account CAN produce EIP-712 typed-data
 * signatures. USDC's transferWithAuthorization is a one-shot spend from
 * the buyer's address, replay-protected by the authorization nonce baked
 * into the signature itself — the transaction itself is inert without it.
 */
import { state } from "./state.js?v={{BUILD_STAMP}}";
import { msg, checkoutStatus } from "./helpers.js?v={{BUILD_STAMP}}";
import { api } from "./helpers.js?v={{BUILD_STAMP}}";

/**
 * EIP-3009 typed-data for USDC transferWithAuthorization.
 * The domain (name/version/chainId/verifyingContract) comes from the
 * server, which reads DOMAIN_SEPARATOR from the live contract so the
 * client never guesses deployment parameters.
 */
export function buildTransferAuth({
  domain, from, to, value, validAfter = 0, validBefore, nonce,
}) {
  return {
    domain,
    primaryType: "TransferWithAuthorization",
    types: {
      EIP712Domain: [
        { name: "name", type: "string" },
        { name: "version", type: "string" },
        { name: "chainId", type: "uint256" },
        { name: "verifyingContract", type: "address" },
      ],
      TransferWithAuthorization: [
        { name: "from", type: "address" },
        { name: "to", type: "address" },
        { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" },
        { name: "validBefore", type: "uint256" },
        { name: "nonce", type: "bytes32" },
      ],
    },
    message: { from, to, value, validAfter, validBefore, nonce },
  };
}

/**
 * Server handshake for a gasless spend:
 *   1. Server loads the intent, confirms it is pending and the amount
 *      matches, reads the live USDC DOMAIN_SEPARATOR, and returns
 *      { domain, nonce, relayerReady } for the client.
 *   2. Nonce: server-generated random 32 bytes (EIP-3009 nonces are
 *      arbitrary; the contract cancels them on consumption). Bounded
 *      validBefore window keeps the authorization perishable.
 */
export async function prepareGaslessSpend(amountUnits, intent) {
  const r = await fetch(api("/api/payments/gasless/prepare"), {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ intentId: intent.id, amountUnits }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) return { error: j.error ?? "Gasless prepare failed." };
  return j;
}

/**
 * Full gasless path for invisible wallets: prepare -> sign EIP-712 ->
 * submit to relayer. Delivery + polling reuse the exact checkout flow
 * (findTransfer sees the relayed Transfer event like any other payment).
 *
 * Returns { relayed: true, txHash } — the caller continues with the
 * standard pollIntent() + unwrap sequence, unchanged.
 */
export async function gaslessPay(intent, amountUnits) {
  const addr = state.walletAddr;

  // 1. Prepare: domain + nonce from the server.
  checkoutStatus("Setting up your secure payment\u2026");
  const prep = await prepareGaslessSpend(amountUnits, intent);
  if (prep.error) throw new Error(prep.error);

  // 2. Sign: invisible wallet signs typed data (silent \u2014 no popup ever).
  //    state.invisible.account is the in-browser viem account that owns
  //    the funds; signTypedData produces the EIP-712 signature USDC checks.
  const typedData = buildTransferAuth({
    domain: prep.domain,
    from: addr,
    to: intent.to,
    value: BigInt(amountUnits),
    validBefore: BigInt(Math.floor(Date.now() / 1000) + 3600),
    nonce: prep.nonce,
  });
  const sig = await state.invisible.account.signTypedData(typedData);
  if (!sig) throw new Error("You declined the payment signature.");

  // 3. Relay: server verifies the signature against the intent, submits
  //    transferWithAuthorization on-chain paying gas itself, returns the tx.
  checkoutStatus("Authorizing your purchase \u2014 no action needed\u2026");
  const r = await fetch(api("/api/payments/gasless/relay"), {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      intentId: intent.id,
      sig,
      from: addr,
      to: intent.to,
      value: String(BigInt(amountUnits)),
      validAfter: typedData.message.validAfter,
      validBefore: typedData.message.validBefore,
      nonce: prep.nonce,
      domain: prep.domain,
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error ?? "Relay failed.");
  return { relayed: true, txHash: j.txHash };
}

/**
 * Checkout integration point: route to gasless if the connected wallet is
 * invisible (no POL, can't eth_sendTransaction). Injected/ WalletConnect
 * wallets keep paying directly \u2014 they already own gas.
 */
export function walletIsInvisible() {
  return !!state.invisible;
}
