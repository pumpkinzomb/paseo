import { randomBytes } from "node:crypto";

const OPENCODE_ID_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
let lastOpenCodeMessageTimestamp = -1;
let openCodeMessageCounter = 0;

export function createOpenCodeMessageId(
  now = Date.now(),
  random = (length: number) =>
    Array.from(randomBytes(length), (value) => OPENCODE_ID_ALPHABET[value % 62]).join(""),
): string {
  if (now !== lastOpenCodeMessageTimestamp) openCodeMessageCounter = 0;
  lastOpenCodeMessageTimestamp = now;
  openCodeMessageCounter += 1;
  const ascending = (BigInt(now) * 0x1000n + BigInt(openCodeMessageCounter))
    .toString(16)
    .padStart(12, "0")
    .slice(-12);
  return `msg_${ascending}${random(14)}`;
}
