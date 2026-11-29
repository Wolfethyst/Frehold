/** Build a SIWE-formatted message string for tests. */
export function generateSiweMessage(opts: {
  address: string;
  domain: string;
  statement?: string;
  chainId: number;
}): string {
  const issuedAt = new Date().toISOString();
  const nonce = crypto.randomUUID().replace(/-/g, "");
  return [
    `${opts.domain} wants you to sign in with your Ethereum account:`,
    opts.address,
    "",
    opts.statement ?? "Sign in with Ethereum to Frehold.",
    "",
    `URI: https://${opts.domain}`,
    "Version: 1",
    `Chain ID: ${opts.chainId}`,
    `Nonce: ${nonce}`,
    `Issued At: ${issuedAt}`,
  ].join("\n");
}
