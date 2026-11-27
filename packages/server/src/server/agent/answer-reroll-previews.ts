import { randomUUID } from "node:crypto";
import type { LatestAssistantAlternative } from "./agent-sdk-types.js";

interface PreviewBinding {
  agentId: string;
  messageId: string;
  version: string;
  model: string;
  provider?: string;
  nativeId?: string;
  session?: object;
  postTool?: boolean;
}
interface Preview extends PreviewBinding {
  token: string;
  answer: LatestAssistantAlternative;
  expiresAt: number;
  expiry: ReturnType<typeof setTimeout>;
}

const lifetimeMs = 10 * 60_000;

/** Only the same live authenticated renderer may consume a draft, once. */
export class AnswerRerollPreviews {
  private readonly previews = new WeakMap<object, Preview>();
  private readonly claims = new WeakSet<object>();

  constructor(private readonly now: () => number = Date.now) {}

  private retire(owner: object, value: Preview): void {
    if (this.previews.get(owner) !== value) return;
    clearTimeout(value.expiry);
    this.previews.delete(owner);
    // A provider may remove only its positively owned, unadopted preview.
    void Promise.resolve()
      .then(() => value.answer.nativeCandidate?.discard())
      .catch(() => {});
  }

  async preview(
    owner: object,
    binding: PreviewBinding,
    generate: () => Promise<LatestAssistantAlternative>,
  ) {
    if (this.claims.has(owner)) throw new Error("Answer regeneration is already in progress.");
    this.claims.add(owner);
    const previous = this.previews.get(owner);
    if (previous) this.retire(owner, previous);
    try {
      const answer = await generate();
      const token = randomUUID();
      const expiry: ReturnType<typeof setTimeout> = setTimeout(
        () => this.retire(owner, preview),
        lifetimeMs,
      ).unref();
      const preview: Preview = {
        ...binding,
        token,
        answer,
        expiry,
        expiresAt: this.now() + lifetimeMs,
      };
      this.previews.set(owner, preview);
      return { token, text: answer.text, model: binding.model };
    } finally {
      this.claims.delete(owner);
    }
  }

  consume(owner: object, binding: PreviewBinding & { token: string }): LatestAssistantAlternative {
    const preview = this.previews.get(owner);
    const expired = preview !== undefined && preview.expiresAt <= this.now();
    if (expired) this.retire(owner, preview);
    if (
      !preview ||
      expired ||
      preview.token !== binding.token ||
      preview.agentId !== binding.agentId ||
      preview.messageId !== binding.messageId ||
      preview.version !== binding.version ||
      preview.model !== binding.model ||
      preview.provider !== binding.provider ||
      preview.nativeId !== binding.nativeId ||
      preview.session !== binding.session ||
      preview.postTool !== binding.postTool
    )
      throw new Error(
        "This regenerated answer expired or the conversation changed. Generate it again.",
      );
    this.previews.delete(owner);
    clearTimeout(preview.expiry);
    return preview.answer;
  }
}
