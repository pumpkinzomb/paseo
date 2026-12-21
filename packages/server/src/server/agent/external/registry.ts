import { mkdir, writeFile, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { ExternalAgentOperation, ExternalAgentSnapshot } from "@getpaseo/protocol/messages";
import { channelSource } from "./channel-source.js";
export type Target = ExternalAgentSnapshot["targets"][number];
export type Letter = ExternalAgentSnapshot["messages"][number];
type Add = Extract<ExternalAgentOperation, { kind: "add" }>;
export function folder(home: string) {
  return join(home, "external-agents-v1");
}
export function transact<T>(home: string, fn: (db: DatabaseSync) => T): T {
  const root = folder(home);

  const db = new DatabaseSync(join(root, "mailbox.sqlite"));
  try {
    db.exec(`PRAGMA busy_timeout=1000;
 PRAGMA foreign_keys=ON;
 CREATE TABLE IF NOT EXISTS targets(id TEXT PRIMARY KEY, name TEXT UNIQUE COLLATE NOCASE,provider TEXT,address TEXT,sender TEXT);
 CREATE UNIQUE INDEX IF NOT EXISTS native_target ON targets(provider,address) WHERE address<>'';
 CREATE TABLE IF NOT EXISTS messages(id TEXT PRIMARY KEY,target TEXT REFERENCES targets(id) ON DELETE CASCADE,
 text TEXT,state TEXT,reply TEXT DEFAULT '',created INTEGER,turn TEXT DEFAULT '',request TEXT,UNIQUE(target,request));
 BEGIN IMMEDIATE;`);
    db.prepare("UPDATE messages SET state='failed' WHERE state='queued' AND created<=?").run(
      Date.now() - 3600000,
    );
    db.prepare("UPDATE messages SET state='unknown' WHERE state='sending' AND created<=?").run(
      Date.now() - 60000,
    );
    const value = fn(db);
    db.exec("COMMIT");
    return value;
  } finally {
    db.close();
  }
}
export async function wake(home: string, id: string) {
  await writeFile(join(folder(home), id), randomUUID(), { mode: 0o600 });
}
function validate(op: Add) {
  if (/[\p{Cc}\p{Cf}]/u.test(op.name)) throw Error("Invalid name");
  switch (op.provider) {
    case "claude-code":
      return "";
    case "codex":
      if (/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(op.address))
        return op.address.toLowerCase();
      break;
    case "dot":
      if (op.address === "tincan:dot-web") return op.address;
      if (
        /^[a-z\d.-]+@(?:[a-z\d-]+\.)?dotmail\.com$/i.test(op.address) &&
        /^[\w.+-]+@[\w.-]+\.[a-z]{2,}$/i.test(op.sender ?? "")
      )
        return op.address.toLowerCase();
      break;
    case "duet":
      if (op.address === "tincan:duet-web") return op.address;
      if (/^https:\/\/claude\.ai\/duet(?:\/[a-z\d_-]+)*\/?$/i.test(op.address)) return op.address;
      break;
    case "claude-chat":
      if (/^https:\/\/claude\.ai\/chat\/[a-f\d-]{36}$/i.test(op.address)) return op.address;
  }
  throw Error("Invalid external agent address or sender");
}
async function installChannel(home: string, id: string) {
  const file = join(folder(home), "channel.mjs");
  const tmp = file + "." + id;
  await writeFile(tmp, channelSource, { mode: 0o600, flag: "wx" });
  await rename(tmp, file);
  await wake(home, id);
}
export function snapshot(home: string, db: DatabaseSync): ExternalAgentSnapshot {
  const targets = db.prepare("SELECT * FROM targets ORDER BY rowid").all() as unknown as Target[];
  for (const t of targets)
    if (t.provider === "claude-code") {
      t.setup = JSON.stringify({
        mcpServers: { neko: { command: "node", args: [join(folder(home), "channel.mjs"), t.id] } },
      });
    }
  const messages = db
    .prepare(
      "SELECT id,target,text,state,reply,created FROM messages ORDER BY (state IN ('accepted','unknown','queued','manual','sending')) DESC, created DESC LIMIT 60",
    )
    .all() as unknown as Letter[];
  return { targets, messages };
}
export async function manageExternalAgents(home: string, op: ExternalAgentOperation) {
  await mkdir(folder(home), { mode: 0o700, recursive: true });
  const newId = randomUUID();
  if (op.kind === "add" && op.provider === "claude-code") await installChannel(home, newId);
  const result = transact(home, (db) => {
    if (op.kind === "add") {
      const id = newId;
      const address = validate(op);
      if (Number(db.prepare("SELECT count(*) n FROM targets").get()?.n) >= 24)
        throw Error("Too many external agents");
      if (
        !db
          .prepare("INSERT OR IGNORE INTO targets VALUES(?,?,?,?,?)")
          .run(
            id,
            op.name,
            op.provider,
            address,
            op.provider === "dot" && address !== "tincan:dot-web" ? op.sender! : "",
          ).changes
      )
        throw Error("Duplicate agent name or address");
    }
    if (op.kind === "remove") {
      if (db.prepare("SELECT 1 FROM messages WHERE target=? AND state='sending'").get(op.id))
        throw Error("Message in flight");
      db.prepare("DELETE FROM targets WHERE id=?").run(op.id);
    }
    if (op.kind === "resolve") {
      if (
        !db
          .prepare(
            "UPDATE messages SET state=?,reply=? WHERE id=? AND state IN ('unknown','manual','accepted','queued')",
          )
          .run(op.reply ? "answered" : "closed", op.reply, op.id).changes
      )
        throw Error("Message already changed");
    }
    return snapshot(home, db);
  });
  if (op.kind === "remove")
    await unlink(join(folder(home), op.id)).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e;
    });
  return result;
}
