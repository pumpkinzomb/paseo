import AsyncStorage from "@react-native-async-storage/async-storage";
import { z } from "zod";
export const key = "neko.sidebar.coordinator.v1";
const schema = z.object({
  serverId: z.string().min(1),
  agentId: z.string().min(1),
  name: z.string().min(1),
});
export type Pin = z.infer<typeof schema>;
export async function readPin() {
  const value = await AsyncStorage.getItem(key);
  if (!value) return null;
  try {
    return schema.safeParse(JSON.parse(value)).data ?? null;
  } catch {
    return null;
  }
}
