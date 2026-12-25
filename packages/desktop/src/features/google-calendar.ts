import { app, dialog, safeStorage, shell } from "electron";
import { readFile, writeFile, rename, stat } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { calendarArgs, calendarEdit } from "./calendar-brief.js";
import {
  accountSchema,
  primaryForNewAccount,
  editScope,
  writeEvent,
  calendars,
  options,
  schedule,
  scopes,
  type Account,
  type Read,
} from "./google-agenda.js";

const client = z.object({
  client_id: z.string().regex(/^[a-zA-Z0-9._-]+\.apps\.googleusercontent\.com$/),
  client_secret: z.string().min(1).max(1024),
});
const schema = z.object({ installed: client.optional(), accounts: z.array(accountSchema) });
type State = z.infer<typeof schema>;
const file = () => path.join(app.getPath("userData"), "neko-google-calendar-v1.bin");
async function load(): Promise<State> {
  if (!safeStorage.isEncryptionAvailable()) throw Error("Encryption unavailable");
  try {
    return schema.parse(JSON.parse(safeStorage.decryptString(await readFile(file()))));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { accounts: [] };
    throw error;
  }
}
async function save(state: State) {
  const temp = file() + ".tmp";
  await writeFile(temp, safeStorage.encryptString(JSON.stringify(state)), { mode: 0o600 });
  await rename(temp, file());
}
function plugin(name: string) {
  return import(
    pathToFileURL(
      path.join(
        process.resourcesPath,
        "builtin-plugins",
        "external-connections",
        "google",
        name + ".mjs",
      ),
    ).href
  );
}
async function session(state: State) {
  const config = state.installed;
  if (!config) throw Error("Client required");
  const { createGoogleTokenBroker } = await plugin("token-broker");
  let dirty = false;
  const pending: Account = { name: "", credential: "", calendars: [] };
  const entries = [pending, ...state.accounts];
  const broker = createGoogleTokenBroker({
    clientId: config.client_id,
    getClientSecret: async () => config.client_secret,
    store: {
      read: async (key: string) => entries[Number(key)]?.credential || null,
      write: async (key: string, value: string) => {
        entries[Number(key)]!.credential = value;
        dirty = true;
      },
      delete: async (key: string) => {
        entries[Number(key)]!.credential = "";
        dirty = true;
      },
    },
  });
  function reader(account: Account): Read {
    return async (route, params, scope) => {
      const token = await broker.getAccessToken({
        account: String(entries.indexOf(account)),
        scope,
      });
      const response = await fetch(
        "https://www.googleapis.com/calendar/v3/" + route + "?" + params,
        {
          redirect: "error",
          headers: { Authorization: "Bearer " + token },
          signal: AbortSignal.timeout(15000),
        },
      );
      if (!response.ok) throw Error("Calendar API unavailable");
      return response.json();
    };
  }
  async function connect(editing: boolean) {
    const requested = editing ? [scopes[0]!, editScope] : scopes;
    pending.editing = editing;
    const { startGoogleOAuthCallback } = await plugin("oauth-callback");
    const flow = await startGoogleOAuthCallback({
      clientId: config!.client_id,
      scopes: requested,
      onExchange: async (exchange: URLSearchParams) => {
        const result = await broker.acceptAuthorization({
          account: "0",
          exchange,
          requestedScopes: requested,
        });
        if (!requested.every((scope) => result.scopes.includes(scope)))
          throw Error("Incomplete consent");
        Object.assign(pending, await calendars(reader(pending)));
        state.accounts = state.accounts.filter((a) => a.name !== pending.name).concat(pending);
        await save(state);
      },
    });
    try {
      const url = new URL(flow.authorizationUrl);
      if (url.origin !== "https://accounts.google.com") throw Error("Invalid origin");
      url.searchParams.set("prompt", "select_account consent");
      await shell.openExternal(url.href);
      await flow.completion;
      return pending;
    } finally {
      flow.cancel();
    }
  }
  async function send(account: Account, route: string, init: RequestInit) {
    const token = await broker.getAccessToken({
      account: String(entries.indexOf(account)),
      scope: editScope,
    });
    const response = await fetch("https://www.googleapis.com/calendar/v3/" + route, {
      ...init,
      redirect: "error",
      headers: {
        ...init.headers,
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw Error("Calendar write failed");
  }
  return { reader, connect, send, dirty: () => dirty };
}
async function run(input: unknown) {
  const state = await load();
  const failed: string[] = [];
  let addedPrimary: string | undefined;
  const mutation = calendarEdit.safeParse(input);
  if (mutation.success) {
    const s = await session(state);
    try {
      await writeEvent(state.accounts, mutation.data, s.reader, s.send);
    } finally {
      if (s.dirty()) await save(state);
    }
    return { status: "saved" };
  }
  if (input === "add" || input === "add-edit") {
    if (!state.installed) {
      const result = await dialog.showOpenDialog({
        title: "Google Calendar · Desktop OAuth client JSON",
        properties: ["openFile"],
        filters: [{ name: "Google OAuth", extensions: ["json"] }],
      });
      const location = result.filePaths[0];
      if (!location || (await stat(location)).size > 16384) throw Error("Client required");
      state.installed = z
        .object({ installed: client })
        .parse(JSON.parse(await readFile(location, "utf8"))).installed;
    }
    const previous = new Set(state.accounts.map((a) => a.name));
    const added = await (await session(state)).connect(input === "add-edit");
    addedPrimary = primaryForNewAccount(previous, added);
  } else if (
    typeof input === "object" &&
    input &&
    "remove" in input &&
    typeof input.remove === "string"
  ) {
    const name = input.remove;
    state.accounts = state.accounts.filter((a) => a.name !== name);
    if (!state.accounts.length) delete state.installed;
    await save(state);
  } else if (input === "choose") {
    if (!state.accounts.length) return { status: "ready", accounts: [], failed: [], calendars: [] };
    const s = await session(state);
    for (const account of state.accounts) {
      try {
        const result = await calendars(s.reader(account));
        if (result.name !== account.name) throw Error("Account changed");
        account.calendars = result.calendars;
      } catch {
        failed.push(account.name);
      }
    }
    await save(state);
  } else {
    const ids = calendarArgs(input).slice(1);
    if (!state.accounts.length) return { status: "ready", events: [], partial: true };
    const s = await session(state);
    const result = await schedule(state.accounts, ids, s.reader);
    if (s.dirty()) await save(state);
    return result;
  }
  return {
    status: "ready",
    accounts: state.accounts.map((a) => a.name),
    failed,
    addedPrimary,
    calendars: state.accounts.flatMap(options),
  };
}
// Serialize refresh, account changes and encrypted writes across desktop windows.
let queue = Promise.resolve();
export function googleCalendar(input: unknown) {
  const result = queue
    .then(() => run(input))
    .catch(() => {
      throw Error("Google Calendar unavailable");
    });
  queue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}
