import type { ReadSql } from "../database/index.js";
import { projectAgentMessages } from "./agent-messages/envelope.js";

// Only explicit history repair may recover older submissions without a
// receipt. Never promote native history imports or a provider's raw text.
export function historicalSubmission(sql: ReadSql, scope: number, seq: number, id: string) {
  const rows = sql.all<{ seq: number; text: string | null; prompt: string | null }>(
    `SELECT seq_start seq,
      CASE WHEN turn_trigger=1 AND length(turn_id)>0
        AND json_type(row,'$.item.confirmedPlainUserText') IS NULL
        AND json_extract(row,'$.item.type')='user_message'
        AND json_extract(row,'$.item.source') IS NULL
        AND json_extract(row,'$.item.images') IS NULL
        AND json_extract(row,'$.item.voiceCallId') IS NULL
        AND json_extract(row,'$.item.clientMessageId')=client_message_id
        AND json_extract(row,'$.item.messageId')=client_message_id
        AND json_extract(row,'$.rejected') IS NOT TRUE
        AND length(json_extract(row,'$.providerMessageId'))>0
        AND json_type(row,'$.item.text')='text'
        AND length(json_extract(row,'$.item.text')) BETWEEN 1 AND 4096
      THEN json_extract(row,'$.item.text') END text,
      CASE WHEN json_type(row,'$.providerPromptText')='text'
        AND length(json_extract(row,'$.providerPromptText')) BETWEEN 1 AND 131072
      THEN json_extract(row,'$.providerPromptText') END prompt
     FROM timeline_rows WHERE scope_id=? AND client_message_id=?
       AND retired_by IS NULL AND item_type='user_message' LIMIT 2`,
    scope,
    id,
  );
  const row = rows[0];
  if (rows.length !== 1 || row?.seq !== seq || !row.text || !row.prompt) return;
  const items = projectAgentMessages({ type: "user_message", text: row.prompt });
  const item = items[0];
  if (items.length === 1 && item?.type === "user_message" && !item.source && item.text === row.text)
    return row.text;
}
