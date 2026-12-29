import { useCallback, type ReactElement } from "react";
import { DragProvider, SortableList } from "@/dnd";
import type { DraggableRenderItemInfo } from "./draggable-list.types";

// The native pointer driver starts the gesture, so there is no imperative drag handle.
function automaticDrag() {}

export function SortableInlineList<T>({
  data,
  keyExtractor,
  renderItem,
  onDragEnd,
  disabled,
  onItemLayout,
}: {
  data: T[];
  keyExtractor: (item: T, index: number) => string;
  renderItem: (info: DraggableRenderItemInfo<T>) => ReactElement;
  onDragEnd?: (data: T[]) => void;
  disabled?: boolean;
  useDragHandle?: boolean;
  externalDndContext?: boolean;
  activeId?: string | null;
  getItemData?: (item: T, index: number) => Record<string, unknown>;
  onItemLayout?: (key: string, bounds: { x: number; width: number }) => void;
}) {
  const reorder = useCallback((next: T[]) => onDragEnd?.(next), [onDragEnd]);
  const render = useCallback(
    ({ item, index, isDragging }: { item: T; index: number; isDragging: boolean }) =>
      renderItem({ item, index, isActive: isDragging, drag: automaticDrag }),
    [renderItem],
  );
  return (
    <DragProvider>
      <SortableList
        data={data}
        keyExtractor={keyExtractor}
        axis="horizontal"
        retainedGestureHost
        disabled={disabled || !onDragEnd}
        onItemLayout={onItemLayout}
        onReorder={reorder}
        renderItem={render}
      />
    </DragProvider>
  );
}
