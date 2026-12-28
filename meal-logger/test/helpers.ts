const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

export async function keypair() {
  const kp = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const pubHex = hex(await crypto.subtle.exportKey("raw", kp.publicKey) as ArrayBuffer);
  return { pubHex, priv: kp.privateKey };
}

export async function sign(priv: CryptoKey, msg: string) {
  return hex(await crypto.subtle.sign("Ed25519", priv, new TextEncoder().encode(msg)));
}

/** A Messages API response with one text block. */
export const claudeReply = (stop_reason: string, text: string) => Response.json({
  id: "msg_1", type: "message", role: "assistant", model: "m", stop_reason, stop_sequence: null,
  content: [{ type: "text", text }], usage: { input_tokens: 1, output_tokens: 1 },
});
