{ lib }:
# Only include inputs needed by the workspace lock. Application source changes
# should not refetch the entire dependency store.
lib.fileset.toSource {
  root = ../.;
  fileset = lib.fileset.unions ([
    ../package.json
    ../pnpm-lock.yaml
    ../pnpm-workspace.yaml
    ../patches-pnpm
    ../plugins/package.json
  ] ++ map (package: ../packages + ("/" + package + "/package.json")) [
    "app" "cli" "client" "desktop" "expo-two-way-audio" "highlight" "plugin"
    "protocol" "react-native-enriched-markdown" "relay" "server" "website" "workflows"
  ]);
}
