// A process can exit while lsof is resolving a text image. Only accept a
// complete new inventory with its live witness. Never ignore malformed rows.
export async function stableTextInventory(
  scan: () => Promise<string>,
  witness: { pid: number; executable: string },
  bundles: readonly string[],
) {
  for (let attempt = 0; ; attempt++) {
    const output = await scan();
    try {
      return maintenanceTextConsumers(output, witness, bundles);
    } catch (error) {
      if (
        attempt >= 2 ||
        !(error instanceof Error) ||
        error.message !== "Unknown maintenance text inventory record"
      )
        throw error;
    }
  }
}
/** lsof text-vnode inventory retains executable identity even when Node changes
 * process.title. Command-line substring checks alone miss supervisor/worker code. */
export function maintenanceTextConsumers(
  output: string,
  witness: { pid: number; executable: string },
  bundles: readonly string[],
) {
  const images = new Map<number, string[]>();
  let pid: number | undefined;
  for (const line of output.split("\n")) {
    if (!line) continue;
    if (/^p[1-9][0-9]*$/.test(line)) {
      pid = Number(line.slice(1));
      if (!images.has(pid)) images.set(pid, []);
    } else if (line === "ftxt") {
      if (!pid) throw Error("Unbound text inventory descriptor");
    } else if (line.startsWith("n/") && pid) images.get(pid)!.push(line.slice(1));
    else throw Error("Unknown maintenance text inventory record");
  }
  if (!images.get(witness.pid)?.includes(witness.executable))
    throw Error("Maintenance text inventory lacks its live witness");
  return [...images]
    .filter(
      ([processId, names]) =>
        processId !== witness.pid &&
        names.some((name) => bundles.some((bundle) => name.startsWith(`${bundle}/`))),
    )
    .map(([processId]) => processId);
}

export interface MaintenanceChromiumMetric {
  pid: number;
  type: string;
  creationTime: number;
  serviceName?: string;
  sandboxed?: boolean;
}
export interface MaintenanceChromiumProcess {
  pid: number;
  parentPid: number;
  startedAt: string;
  executable: string;
  command: string;
}

/** Only Chromium's two windowless services belong to the external owner. A
 * renderer, daemon, grandchild or reused PID remains a normal bundle consumer. */
export function maintenanceChromiumChildren(
  metrics: readonly MaintenanceChromiumMetric[],
  processes: readonly MaintenanceChromiumProcess[],
  owner: { pid: number; startedAt: string },
  helper: string,
  profile: string,
) {
  const sameStart = (metric: MaintenanceChromiumMetric, startedAt: string) =>
    Number.isFinite(metric.creationTime) &&
    Math.floor(metric.creationTime / 1000) === Math.floor(Date.parse(startedAt) / 1000);
  if (
    metrics.filter(
      (metric) =>
        metric.pid === owner.pid && metric.type === "Browser" && sameStart(metric, owner.startedAt),
    ).length !== 1
  )
    throw Error("Chromium owner identity unavailable");
  const allowed: number[] = [];
  for (const metric of metrics) {
    const gpu = metric.type === "GPU" && metric.serviceName === "GPU";
    const network =
      metric.type === "Utility" && metric.serviceName === "network.mojom.NetworkService";
    if ((!gpu && !network) || metric.sandboxed !== true || metric.pid === owner.pid) continue;
    if (metrics.filter((other) => other.pid === metric.pid).length !== 1) continue;
    const matches = processes.filter((candidate) => candidate.pid === metric.pid);
    if (matches.length !== 1) continue;
    const child = matches[0];
    if (
      child.parentPid !== owner.pid ||
      child.executable !== helper ||
      !sameStart(metric, child.startedAt)
    )
      continue;
    if (!allowedChromiumArguments(child.command, helper, profile, gpu)) continue;
    allowed.push(metric.pid);
  }
  return allowed;
}

function allowedChromiumArguments(command: string, helper: string, profile: string, gpu: boolean) {
  const prefix = `${helper} `,
    profileArgument = `--user-data-dir=${profile}`;
  if (!command.startsWith(prefix)) return false;
  const raw = command.slice(prefix.length);
  if (raw.split(profileArgument).length !== 2) return false;
  const args = raw.replace(profileArgument, "--user-data-dir=OWNED").split(/\s+/);
  const permitted = gpu
    ? [
        "--type=gpu-process",
        /^--gpu-recent-crash-count=(?:0|[1-9][0-9]{0,9})$/,
        /^--gpu-preferences=[A-Za-z0-9+/=]+$/,
      ]
    : [
        "--type=utility",
        "--utility-sub-type=network.mojom.NetworkService",
        "--service-sandbox-type=network",
        /^--lang=[A-Za-z0-9-]+$/,
      ];
  const common = [
    "--user-data-dir=OWNED",
    "--shared-files",
    "--variations-seed-version",
    /^--(?:field-trial-handle|pseudonymization-salt-handle)=[0-9]+,r,[0-9]+,[0-9]+,[0-9]+$/,
    /^--(?:enable|disable)-features=[A-Za-z0-9,]+$/,
    /^--(?:trace-process-track-uuid|seatbelt-client)=[0-9]+$/,
  ];
  const names = args.map((argument) => argument.split("=")[0]);
  if (
    new Set(names).size !== names.length ||
    args[0] !== permitted[0] ||
    !args.every((argument) =>
      [...permitted, ...common].some((rule) =>
        typeof rule === "string" ? argument === rule : rule.test(argument),
      ),
    )
  )
    return false;
  if (
    !gpu &&
    (!args.includes("--utility-sub-type=network.mojom.NetworkService") ||
      !args.includes("--service-sandbox-type=network"))
  )
    return false;
  return true;
}
