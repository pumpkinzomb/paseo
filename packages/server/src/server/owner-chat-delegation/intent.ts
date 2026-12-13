// Recognize only affirmative owner instructions, not quotes, agent output, or
// contextual mentions. The caller must still prove the native owner transport.
export type OwnerChatDelegationIntent = {
  host: string;
  scriptName?: string;
  workspaceTask?: true;
  runInline?: "read" | "edit";
  projectDefaultTarget?: true;
  exactTarget?: true;
  project: string;
  target: string;
  action:
    | "workspace.conversation.archive"
    | "workspace.checkout.archive"
    | "workspace.files.read"
    | "workspace.files.edit"
    | "workspace.script.start"
    | "agent.model.update"
    | "agent.provider.switch";
};

const operation = {
  "대화 보관": "workspace.conversation.archive",
  "작업폴더 정리": "workspace.checkout.archive",
  "파일 읽기": "workspace.files.read",
  "파일 수정": "workspace.files.edit",
  "파일 편집": "workspace.files.edit",
  "모델 변경": "agent.model.update",
  "프로바이더 변경": "agent.provider.switch",
} as const;

export function parseOwnerChatDelegationIntent(text: string): OwnerChatDelegationIntent | null {
  // The Files panel writes this visible header into the owner's draft. Only
  // this exact first line carries scope; subsequent lines are the work request.
  const firstNewline = text.indexOf("\n");
  const hasInstruction = firstNewline >= 0 && text.slice(firstNewline + 1).trim().length > 0;
  const header =
    /^(Paseo target: )([A-Za-z0-9_.:-]{1,128}) ([A-Za-z0-9_.:-]{1,128}) ([A-Za-z0-9_.:-]{1,128}) (read|edit)$/u.exec(
      text.slice(0, firstNewline >= 0 ? firstNewline : undefined).replace(/\r$/u, ""),
    );
  if (header && hasInstruction) {
    const [, , host, project, target, mode] = header;
    const edit = mode === "edit";
    return {
      host,
      project,
      target,
      action: "workspace.files.read",
      ...(edit ? { workspaceTask: true as const } : {}),
      runInline: edit ? "edit" : "read",
      exactTarget: true,
    };
  }
  const value = text.trim().normalize("NFC");
  if (value.length > 405 || /[\r\n`<>\u0000-\u001F]/u.test(value)) return null;
  // A direct, affirmative request with a named host and project is an
  // instruction to work, not a request to enter a separate grant command.
  const inline =
    /^(?:"([^"]{1,75})"|(맥미니|맥북|Mac ?mini|Mac ?Book|이 호스트|이 컴퓨터))(?:에서|의) (?:"([^"]{1,90})"|([^"!?.,;:·()]{1,90}?))(?: 프로젝트)?(?: 안의 "([^"]{1,120})")? (?:폴더|파일)(?:을|를)? (?:좀 |일단 )?(읽어|확인해|수정해|편집해)(?:\s?줘|봐)?[.!]?$/iu.exec(
      value,
    );
  if (inline) {
    const [, quotedHost, plainHost, quotedProject, plainProject, work, verb] = inline;
    const host = quotedHost ?? plainHost;
    const project = quotedProject ?? plainProject;
    if (
      ![host, project, ...(work ? [work] : [])].every(
        (label) => label && label === label.trim() && !/[*>]/u.test(label),
      )
    )
      return null;
    const edit = verb === "수정해" || verb === "편집해";
    return {
      host,
      project,
      target: work ?? project,
      action: "workspace.files.read",
      ...(edit ? { workspaceTask: true as const } : {}),
      runInline: edit ? "edit" : "read",
      ...(work ? {} : { projectDefaultTarget: true as const }),
    };
  }
  const task =
    /^(?:이 리드(?:에게|한테) )?"([^"]{1,90})"의? "([^"]{1,90})" 프로젝트 안의 "([^"]{1,120})" (?:파일 작업|읽기·수정)(?:과 등록된 "([^"]{1,120})" 실행)?(?:을|를)? (?:맡겨\s?줘|위임해\s?줘)[.!]?$/u.exec(
      value,
    );
  if (task) {
    const [, host, project, target, scriptName] = task;
    if (
      ![host, project, target, ...(scriptName === undefined ? [] : [scriptName])].every(
        (label) => label && label === label.trim(),
      )
    )
      return null;
    return {
      host,
      project,
      target,
      action: "workspace.files.read",
      workspaceTask: true,
      ...(scriptName !== undefined ? { scriptName } : {}),
    };
  }
  const script =
    /^(?:이 리드(?:에게|한테) )?"([^"]{1,90})"의? "([^"]{1,90})"(?: 프로젝트)? 안의 "([^"]{1,120})"에 등록된 "([^"]{1,120})" 실행(?:을)? (?:맡겨\s?줘|위임해\s?줘)[.!]?$/u.exec(
      value,
    );
  if (script) {
    const [, host, project, target, scriptName] = script;
    if (![host, project, target, scriptName].every((label) => label && label === label.trim()))
      return null;
    return { host, project, target, scriptName, action: "workspace.script.start" };
  }
  // Labels are quoted so an operation cannot absorb the names of a second target.
  const quoted =
    /^(?:이 리드(?:에게|한테) )?"([^"]{1,90})"의? "(?:프로젝트 )?([^"]{1,90})"(?: 프로젝트)?(?: 안의 |에 있는 | )"([^"]{1,120})"(?: 작업| 세션)?의? (대화 보관|작업폴더 정리|파일 읽기|파일 수정|파일 편집|모델 변경|프로바이더 변경)(?: 권한)?(?:을|를)? (?:맡겨\s?줘|위임해\s?줘)[.!]?$/u.exec(
      value,
    );
  const natural =
    /^([^"!?.,;:]{1,48}?)에서 ([^"!?.,;:]{1,75}?) 프로젝트의 ([^"!?.,;:]{1,95}?) (대화 보관|작업폴더 정리|파일 읽기|파일 수정|파일 편집|모델 변경|프로바이더 변경)(?: 권한)?(?:을|를)? 이 리드(?:에게|한테) (?:맡겨\s?줘|위임해\s?줘)[.!]?$/u.exec(
      value,
    );
  const match = quoted ?? natural;
  if (!match) return null;
  const [, host, project, target, action] = match;
  if (![host, project, target].every((label) => label === label.trim() && label.length))
    return null;
  return { host, project, target, action: operation[action as keyof typeof operation] };
}
