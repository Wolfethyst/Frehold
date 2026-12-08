(async () => {
  const post = (p, b) => fetch("/api/onramp/" + p, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b)
  }).then(async r => ({ status: r.status, body: await r.json().catch(() => ({})) }));
  const addr = "0x5555555555555555555555555555555555555555";
  const log = (label, r) => console.log(label + "\n  -> " + r.status + " | " + JSON.stringify(r.body));
  const pause = (ms) => new Promise(r => setTimeout(r, ms));

  console.clear();
  console.log("============================================================");
  console.log("FREHOLD ONRAMP CHALLENGE PROTOCOL - CDP REVIEW VERIFICATION");
  console.log("host: " + location.host + " | " + new Date().toISOString());
  console.log("============================================================");
  await pause(400);

  // ---- CDP #1: REPLAY - identical resend of a used challenge ----
  console.log("%cCDP #1 - identical resend (replay) must be rejected", "font-weight:bold;color:#5b46e0");
  const ch1 = await post("challenge", { walletAddress: addr, fiatAmount: 25 });
  const replayBody = { walletAddress: addr, fiatAmount: 25, sig: "0xdeadbeef", challengeId: ch1.body.challengeId };
  log("first use (burns nonce, sig fails 401):", await post("session", { ...replayBody }));
  await pause(400);
  log("IDENTICAL RESEND:", await post("session", { ...replayBody }));
  await pause(600);

  // ---- CDP #2: WALLET SWAP - tamper is the FIRST use of a fresh challenge ----
  // (the nonce burns on any use, even a failed-signature one, so the tamper
  //  attempt must be the challenge's first contact to reach the binding check)
  console.log("%cCDP #2 - same challenge, altered walletAddress must be rejected", "font-weight:bold;color:#5b46e0");
  const ch2 = await post("challenge", { walletAddress: addr, fiatAmount: 25 });
  log("ALTERED walletAddress (first use of this challenge):", await post("session", { walletAddress: "0x" + "66".repeat(20), fiatAmount: 25, sig: "0xdeadbeef", challengeId: ch2.body.challengeId }));
  await pause(600);

  // ---- CDP #3: AMOUNT TAMPER - tamper is the FIRST use of a fresh challenge ----
  console.log("%cCDP #3 - same challenge, altered fiatAmount must be rejected", "font-weight:bold;color:#5b46e0");
  const ch3 = await post("challenge", { walletAddress: addr, fiatAmount: 25 });
  log("ALTERED fiatAmount (25 -> 2500, first use of this challenge):", await post("session", { walletAddress: addr, fiatAmount: 2500, sig: "0xdeadbeef", challengeId: ch3.body.challengeId }));
  await pause(600);

  // ---- Bonus: unknown challenge ID fails closed ----
  console.log("%cBONUS - unknown challenge ID fails closed", "font-weight:bold;color:#5b46e0");
  log("bogus challengeId:", await post("session", { walletAddress: addr, fiatAmount: 25, sig: "0xdeadbeef", challengeId: "oc_bogus" }));
  await pause(400);

  // ---- Bonus: challenge issuance sanity (the healthy path) ----
  console.log("%cBONUS - fresh challenge issuance works", "font-weight:bold;color:#5b46e0");
  const chOk = await post("challenge", { walletAddress: addr, fiatAmount: 25 });
  console.log("  -> " + chOk.status + " | challengeId: " + chOk.body.challengeId + " | expiresMs: " + chOk.body.expiresMs);
  console.log('  -> msg the buyer signs: "' + chOk.body.msg + '"');
  console.log("============================================================");
  console.log("END - clientIp passthrough is server-side (visible in CDP token request body, not reproducible from console)");
  console.log("============================================================");
})();
