import {
  assertOwnerTaskStorageAdmission,
  type OwnerTaskStorageAdmission,
} from "./owner-task-storage-admission.js";
import { planNewManagedTaskPlacement } from "./project-new-task-placement.js";
import type { PreferredExternalTaskPlan } from "./project-new-task-placement.js";

interface OwnerPlacementInput {
  admission: OwnerTaskStorageAdmission;
  workspaceId: string;
  source: Parameters<typeof planNewManagedTaskPlacement>[0];
  choice: Parameters<typeof planNewManagedTaskPlacement>[1];
}

export async function prepareOwnerNewTaskPlacement<BranchPlan>(
  input: OwnerPlacementInput,
  ports: Parameters<typeof planNewManagedTaskPlacement>[2] & {
    prepareBranch(plan: PreferredExternalTaskPlan): Promise<BranchPlan>;
  },
) {
  const { admission, workspaceId, source, choice } = input;
  const assertCurrent = () =>
    assertOwnerTaskStorageAdmission(admission, source.projectId, workspaceId);
  assertCurrent();
  const placement = await planNewManagedTaskPlacement(source, choice, {
    ...ports,
    authorized: () => {
      assertCurrent();
      return ports.authorized();
    },
  });
  assertCurrent();
  if (placement.kind === "internal") return placement;
  const branch = await ports.prepareBranch(placement);
  await placement.placement.assertCurrent();
  assertCurrent();
  return { ...placement, branch };
}
