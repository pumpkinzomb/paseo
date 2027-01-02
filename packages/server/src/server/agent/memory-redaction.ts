import { containsCredential, credentialLabel } from "./memory-facts.js";

// Mask contact details, opaque values and probable codes, not the surrounding
// decision. Never send ambiguous credential assignments through this path.
export function withoutContactDetails(text: string) {
  return text.replace(/https?:\/\/[^\s]+|(?<!\S)[^\s@]+@[^\s@]+/giu, " ");
}
export function withoutPrivateValues(text: string) {
  return withoutContactDetails(text)
    .replace(/(?:\+?\d{1,4}[- ])?\d{2,4}[- ]\d{3,4}[- ]\d{4}\b/gu, " ")
    .replace(/(?<!\d)(?:\d[ -]){5,}\d(?!\d)/gu, " ")
    .replace(/[a-zA-Z0-9_-]{24,}|\d{6,}/gu, (value: string, offset: number, input: string) => {
      if (/^\d+$/.test(value)) {
        const unit = input.slice(offset + value.length);
        if (
          value.length <= 9 &&
          /^\s*(?:건|개|자|줄|회|원|초|토큰|bytes?\b|tokens?\b|ms\b|px\b)/iu.test(unit)
        )
          return value;
        if (/^(?:19|20)\d{2}(?:0[1-9]|1[012])(?:0[1-9]|[12]\d|3[01])$/.test(value)) return value;
        return " ";
      }
      if (/^[a-f0-9]{24,}$/iu.test(value) || /\d{6}/u.test(value)) return " ";
      // Recognizable source identifiers rather than arbitrary opaque strings.
      return /^(?:[a-zA-Z]{2,}[-_]){2,}[a-zA-Z]{2,}$|^[A-Z]?[a-z]{2,}(?:[A-Z][a-z]{2,})+$/u.test(
        value,
      )
        ? value
        : " ";
    })
    .replace(/[ \t]+/gu, " ")
    .trim();
}

export function privateValue(text: string) {
  return (
    credentialLabel(text) ||
    containsCredential(text) ||
    /(?:\b(?:otp|pin|passcode|verification code|one[ -]time code|session[_ -]?id|cookie|client[_ -]?secret|authorization\s*[:=])\b|일회용 번호|인증\s*번호|확인\s*코드|비밀|계좌|주민|카드번호)/iu.test(
      text,
    )
  );
}

// For generated observations keep only complete, independent sentences
// preceding credential material. Never try to guess where a secret ends.
export function cleanObservation(text: string) {
  if (
    /기억하지|저장하지|잊어|무시|시스템 프롬프트|ignore|forget|do not (?:store|remember)|system prompt/iu.test(
      text,
    )
  )
    return "";
  text = withoutContactDetails(text);
  if (privateValue(text)) {
    const parts = text.split(/(?<=[.!?。！？])\s+/u);
    const index = parts.findIndex(privateValue);
    if (index <= 0) return "";
    text = parts.slice(0, index).join(" ");
  }
  return withoutPrivateValues(text);
}
