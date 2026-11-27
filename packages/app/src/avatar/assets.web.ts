import { Asset } from "expo-asset";
// Literal asset requires are bundled by Metro. No preview server or runtime path lookup.
export const sunnyAssets = {
  portrait: Asset.fromModule(require("../../public/sunny-avatar/portrait.png")).uri,
  blink: Asset.fromModule(require("../../public/sunny-avatar/portrait-eyelids-v1.png")).uri,
  smile: Asset.fromModule(require("../../public/sunny-avatar/portrait-smile-v2.png")).uri,
  laugh: Asset.fromModule(require("../../public/sunny-avatar/portrait-laugh-v1.png")).uri,
  speaking: Asset.fromModule(require("../../public/sunny-avatar/portrait-speaking-v1.png")).uri,
  surprise: Asset.fromModule(require("../../public/sunny-avatar/portrait-surprise-v1.png")).uri,
  pout: Asset.fromModule(require("../../public/sunny-avatar/portrait-pout-v1.png")).uri,
  sad: Asset.fromModule(require("../../public/sunny-avatar/portrait-sad-v1.png")).uri,
  angry: Asset.fromModule(require("../../public/sunny-avatar/portrait-angry-v1.png")).uri,
};
