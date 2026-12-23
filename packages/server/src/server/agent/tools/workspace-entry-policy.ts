// One decision for list/read/create/replace/copy/delete. The native editor
// independently checks containment and inode identity, never the session role.
const invalid = /^(?:\.{1,2}$|[A-Za-z]:)|[/\\\p{Cc}]/u;
const restricted =
  /^(?:node_modules$|id_(?:ed25519|rsa|dsa|ecdsa)(?:[._-]|$)|credentials?(?:[._-]|$)|secrets?(?:[._-]|$))|\.(?:pem|key|pfx|p12|jks|kdbx|sqlite|sqlite3|db)$/iu;
export function workspaceEntryAllowed(name: string, managed = false, write = false) {
  if (!name || Buffer.byteLength(name) > 255 || invalid.test(name)) return false;
  if (managed) return true;
  return !name.startsWith(".") && !restricted.test(name) && !(write && /^paseo\.json$/i.test(name));
}

export function containsBinaryControls(text: string) {
  for (const c of text) {
    const byte = c.charCodeAt(0);
    if (byte === 127 || (byte < 32 && byte !== 9 && byte !== 10 && byte !== 13)) return true;
  }
  return false;
}
