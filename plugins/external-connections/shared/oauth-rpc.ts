import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { connectionSchema } from "./preferences.js";
export const oauthRpc = defineRpc({
  name: "mcp.oauth",
  input: z
    .object({
      id: connectionSchema.shape.id,
      url: connectionSchema.shape.url,
      action: z.enum(["begin", "status", "forget"]),
    })
    .strict(),
  output: z
    .object({
      status: z.enum(["connected", "disconnected", "expired", "pending", "failed"]),
      authorizationUrl: z.string().url().optional(),
    })
    .strict(),
});
