export function b64(s: string): Uint8Array {
  return new Uint8Array(Buffer.from(s, "base64"));
}
