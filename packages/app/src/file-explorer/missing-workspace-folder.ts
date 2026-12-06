// The file-listing wire format currently carries only an error string. Only
// match a missing realpath of the workspace root, never a missing child entry.
export function isMissingWorkspaceFolder(error: string | null, root: string): boolean {
  if (!error || !root) return false;
  const match =
    /^(?:Error: )?(?:ENOENT: no such file or directory|ENOTDIR: not a directory), realpath (['"])(.*)\1$/s.exec(
      error,
    );
  return match?.[2] === root;
}
