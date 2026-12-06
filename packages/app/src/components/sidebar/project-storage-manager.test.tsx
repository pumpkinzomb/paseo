// @vitest-environment jsdom
import React, { type ReactNode } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { mayManageProjectStorage, ProjectStorageManager } from "./project-storage-manager";

const native = vi.hoisted(() => ({ pick: vi.fn(), confirm: vi.fn(), local: true }));
vi.mock("react-native", () => {
  function Container({ children, testID }: { children?: ReactNode; testID?: string }) {
    return <div data-testid={testID}>{children}</div>;
  }
  return { View: Container, Text: Container };
});
vi.mock("react-native-unistyles", () => ({ StyleSheet: { create: () => ({}) } }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: { path?: string }) =>
      options?.path ? `${key}: ${options.path}` : key,
  }),
}));
vi.mock("@/desktop/host", () => ({ getDesktopHost: () => ({ dialog: { open: vi.fn() } }) }));
vi.mock("@/desktop/pick-directory", () => ({ pickDirectory: native.pick }));
vi.mock("@/hooks/use-is-local-daemon", () => ({ useIsLocalDaemon: () => native.local }));
vi.mock("@/utils/confirm-dialog", () => ({ confirmDialog: native.confirm }));
vi.mock("@/components/ui/button", () => ({
  Button: ({
    children,
    disabled,
    onPress,
  }: {
    children: ReactNode;
    disabled?: boolean;
    onPress(): void;
  }) => (
    <button type="button" disabled={disabled} onClick={onPress}>
      {children}
    </button>
  ),
}));
vi.mock("@/components/settings/headings/settings-group", () => ({
  SettingsGroup: ({ children }: { children: ReactNode }) => <section>{children}</section>,
}));

const location = {
  id: "43e939b9-094f-42b9-8f34-f8c542f84819",
  placement: {
    mount: "/fixture/External",
    volumeUuid: "6d58149a-dc8b-4306-834a-b32b486e99a1",
    worktreesRoot: "/fixture/External/tasks",
    releases: "/fixture/External/donors",
  },
  state: "connected" as const,
};
type Client = Pick<DaemonClient, "manageProjectStorage">;
type Snapshot = NonNullable<Awaited<ReturnType<Client["manageProjectStorage"]>>["snapshot"]>;
function clientFor(
  rpc: Client["manageProjectStorage"],
  settings?: Pick<DaemonClient, "getDaemonConfig" | "patchDaemonConfig">,
) {
  return { manageProjectStorage: rpc, ...settings };
}

function fixture(
  initial: Snapshot["locations"] = [],
  settings?: Pick<DaemonClient, "getDaemonConfig" | "patchDaemonConfig">,
  supportsVolume = false,
  registrationError?: string,
) {
  let snapshot: Snapshot = {
    revision: 9,
    preferredLocationId: null,
    locations: initial,
    placementEnabled: false,
  };
  const rpc = vi.fn<Client["manageProjectStorage"]>(async (_id, operation) => {
    if (operation.kind === "register" || operation.kind === "registerVolume") {
      if (registrationError)
        return { requestId: "fixture", snapshot: null, error: registrationError };
      const registered =
        operation.kind === "register"
          ? location
          : {
              ...location,
              placement: {
                ...location.placement,
                mount: operation.mount,
                worktreesRoot: `${operation.mount}/Paseo/worktrees`,
                releases: `${operation.mount}/Paseo/dependency-releases`,
              },
            };
      snapshot = { ...snapshot, revision: 10, locations: [registered] };
    }
    if (operation.kind === "prefer")
      snapshot = {
        ...snapshot,
        revision: snapshot.revision + 1,
        preferredLocationId: operation.locationId,
      };
    if (operation.kind === "remove")
      snapshot = { ...snapshot, revision: snapshot.revision + 1, locations: [] };
    return { requestId: "fixture", snapshot, error: null };
  });
  const client = clientFor(rpc, settings);
  const open = () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <QueryClientProvider client={queryClient}>
        <ProjectStorageManager
          client={client}
          serverId="local"
          projectId="exact-project"
          volumeRegistrationSupported={supportsVolume}
        />
      </QueryClientProvider>,
    );
  };
  return Object.assign(rpc, { open, view: open() });
}

beforeEach(() => {
  native.local = true;
  native.pick.mockReset();
  native.confirm.mockReset();
});
afterEach(cleanup);

it("requires all three owner management grants", () => {
  expect(mayManageProjectStorage(undefined)).toBe(false);
  expect(mayManageProjectStorage(["daemon.manage", "workspace.manage"])).toBe(false);
  expect(mayManageProjectStorage(["workspace.manage", "access.manage", "daemon.manage"])).toBe(
    true,
  );
});

it("does not register until both existing directories are chosen and the user saves", async () => {
  native.pick
    .mockResolvedValueOnce(location.placement.worktreesRoot)
    .mockResolvedValueOnce(location.placement.releases);
  const rpc = fixture();
  fireEvent.click(await screen.findByText("sidebar.storage.chooseWorktrees"));
  await screen.findByText(`sidebar.storage.worktreePath: ${location.placement.worktreesRoot}`);
  fireEvent.click(screen.getByText("sidebar.storage.chooseReleases"));
  await screen.findByText(`sidebar.storage.releasePath: ${location.placement.releases}`);
  expect(rpc.mock.calls.map(([, operation]) => operation.kind)).toEqual(["list"]);
  expect(native.pick).toHaveBeenCalledTimes(2);
  expect(native.pick).toHaveBeenCalledWith(undefined, { createDirectory: false });
  fireEvent.click(screen.getByText("sidebar.storage.register"));
  await waitFor(() =>
    expect(rpc).toHaveBeenCalledWith("exact-project", {
      kind: "register",
      revision: 9,
      worktreesRoot: location.placement.worktreesRoot,
      releases: location.placement.releases,
    }),
  );
  await screen.findByText(location.placement.mount);
  expect(screen.getByText("sidebar.storage.inactive")).toBeTruthy();
});

it("preference does not turn routing on, and unregister requires a separate confirmation", async () => {
  const rpc = fixture([location]);
  fireEvent.click(await screen.findByText("sidebar.storage.prefer"));
  await waitFor(() =>
    expect(rpc).toHaveBeenCalledWith("exact-project", {
      kind: "prefer",
      revision: 9,
      locationId: location.id,
    }),
  );
  expect(screen.getByText("sidebar.storage.inactive")).toBeTruthy();
  native.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  fireEvent.click(screen.getByText("sidebar.storage.remove"));
  await waitFor(() => expect(native.confirm).toHaveBeenCalledOnce());
  expect(rpc.mock.calls.some(([, operation]) => operation.kind === "remove")).toBe(false);
  fireEvent.click(screen.getByText("sidebar.storage.remove"));
  await waitFor(() =>
    expect(rpc).toHaveBeenCalledWith("exact-project", {
      kind: "remove",
      revision: 10,
      locationId: location.id,
    }),
  );
});

it("does not send local picker paths to a remote daemon", async () => {
  native.local = false;
  fixture();
  await screen.findByText("sidebar.storage.localPickerOnly");
  expect(screen.queryByText("sidebar.storage.chooseWorktrees")).toBeNull();
  expect(native.pick).not.toHaveBeenCalled();
});

it("changes only this project's automatic dependency setting", async () => {
  const config = {
    mcp: { injectIntoAgents: false },
    browserTools: { enabled: false },
    providers: {},
    metadataGeneration: { providers: [] },
    autoArchiveAfterMerge: false,
    enableTerminalAgentHooks: false,
    appendSystemPrompt: "",
    automaticProjectDependencyDonors: { prj_other: true } as Record<string, boolean>,
  };
  const patch = vi.fn<DaemonClient["patchDaemonConfig"]>(async (input) => {
    Object.assign(config.automaticProjectDependencyDonors, input.automaticProjectDependencyDonors);
    return { requestId: "fixture", config };
  });
  const read = vi.fn<DaemonClient["getDaemonConfig"]>(async () => ({
    requestId: "fixture",
    config,
  }));
  fixture([], { getDaemonConfig: read, patchDaemonConfig: patch });
  fireEvent.click(await screen.findByText("sidebar.storage.enableAutomaticDependencies"));
  await screen.findByText("sidebar.storage.disableAutomaticDependencies");
  expect(patch).toHaveBeenCalledWith({
    automaticProjectDependencyDonors: { "exact-project": true },
  });
  expect(config.automaticProjectDependencyDonors.prj_other).toBe(true);
});

it("previews two default paths from one selection and reloads their saved values after reopening", async () => {
  const mount = "/Volumes/Work SSD";
  native.pick.mockResolvedValueOnce(mount);
  const rpc = fixture([], undefined, true);
  fireEvent.click(await screen.findByText("sidebar.storage.chooseVolume"));
  const draft = within(screen.getByTestId("project-storage-registration"));
  const worktrees = `sidebar.storage.worktreePath: ${mount}/Paseo/worktrees`;
  const releases = `sidebar.storage.releasePath: ${mount}/Paseo/dependency-releases`;
  await draft.findByText(worktrees);
  await draft.findByText(releases);
  expect(rpc.mock.calls.map(([, op]) => op.kind)).toEqual(["list"]);
  expect(screen.getByText("sidebar.storage.noLocations")).toBeTruthy();
  fireEvent.click(draft.getByText("sidebar.storage.register"));
  await waitFor(() =>
    expect(rpc).toHaveBeenCalledWith("exact-project", {
      kind: "registerVolume",
      revision: 9,
      mount,
    }),
  );
  await within(screen.getByTestId("registered-project-storage")).findByText(worktrees);
  rpc.view.unmount();
  rpc.open();
  await screen.findByText(mount);
  const saved = within(screen.getByTestId("registered-project-storage"));
  expect(saved.getByText(worktrees)).toBeTruthy();
  expect(saved.getByText(releases)).toBeTruthy();
  expect(
    within(screen.getByTestId("project-storage-registration")).queryByText(worktrees),
  ).toBeNull();
});

it("does not present a failed registration as saved or erase the chosen paths", async () => {
  const mount = "/Volumes/Work SSD";
  native.pick.mockResolvedValueOnce(mount);
  fixture([], undefined, true, "Volume was disconnected");
  fireEvent.click(await screen.findByText("sidebar.storage.chooseVolume"));
  await screen.findByText(`sidebar.storage.worktreePath: ${mount}/Paseo/worktrees`);
  fireEvent.click(screen.getByText("sidebar.storage.register"));
  await screen.findByText("Volume was disconnected");
  expect(screen.getByText("sidebar.storage.noLocations")).toBeTruthy();
  expect(screen.getByText(`sidebar.storage.worktreePath: ${mount}/Paseo/worktrees`)).toBeTruthy();
});
