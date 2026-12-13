{
  lib,
  stdenv,
  callPackage,
  fetchPnpmDeps,
  pnpmConfigHook,
  nodejs_22,
  python3,
  makeWrapper,
  autoPatchelfHook,
  # node-pty needs libuv headers on Linux
  libuv,
  # Downstream nixpkgs revisions may normalize the dependency store differently.
  pnpmDepsHash ? lib.fileContents ./pnpm-deps.hash,
}:
let
  pnpm = callPackage ./pnpm-tool.nix { };
in
stdenv.mkDerivation rec {
  pname = "paseo";
  version = (builtins.fromJSON (builtins.readFile ../package.json)).version;

  src = lib.cleanSourceWith {
    src = ./..;
    filter = path: type:
      let
        baseName = builtins.baseNameOf path;
        relPath = lib.removePrefix (toString ./..) path;
      in
      # Exclude non-daemon workspace contents (keep package.json for workspace resolution)
      !(lib.hasPrefix "/packages/app/android" relPath)
      && !(lib.hasPrefix "/packages/app/ios" relPath)
      && !(lib.hasPrefix "/packages/website/src" relPath)
      && !(lib.hasPrefix "/packages/website/public" relPath)
      && !(lib.hasPrefix "/packages/desktop/src" relPath)
      && !(lib.hasPrefix "/packages/desktop/src-tauri" relPath)
      # Exclude documentation, CI definitions and agent/editor configuration.
      && !(lib.hasPrefix "/docs" relPath)
      && !(lib.hasPrefix "/.github" relPath)
      && !(lib.hasPrefix "/.agents" relPath)
      && !(lib.hasPrefix "/.claude" relPath)
      && !(lib.hasPrefix "/.codex" relPath)
      && !(lib.hasPrefix "/docker" relPath)
      # Top-level prose only (README, CHANGELOG, AGENTS...). Deeper markdown is
      # not necessarily documentation: skills/*/SKILL.md is a runtime file the
      # daemon's trace script copies into the output.
      && builtins.match "/[^/]+\\.md" relPath == null
      # Exclude test fixtures and debug files
      && !(lib.hasPrefix "/packages/app/e2e" relPath)
      && !(lib.hasPrefix "/packages/desktop/e2e" relPath)
      && !(lib.hasPrefix "/packages/cli/tests" relPath)
      && !(lib.hasPrefix "/packages/server/e2e" relPath)
      && !(lib.hasSuffix ".test.ts" baseName)
      && !(lib.hasSuffix ".test.tsx" baseName)
      && !(lib.hasSuffix ".test.mjs" baseName)
      && !(lib.hasSuffix ".spec.ts" baseName)
      && !(lib.hasSuffix ".e2e.test.ts" baseName)
      && baseName != "node_modules"
      && baseName != ".git"
      && baseName != ".paseo"
      && baseName != ".DS_Store";
  };

  nodejs = nodejs_22;

  pnpmDeps = fetchPnpmDeps {
    inherit pname pnpm;
    src = callPackage ./pnpm-inputs.nix { };
    fetcherVersion = 3;
    # Cold stores fetch optional binary packages for every platform. Limit
    # concurrent bodies and bound individual fetch retries instead of allowing
    # a burst of large tarballs to leave the whole fixed-output build waiting.
    pnpmInstallFlags = [
      "--network-concurrency=1"
      "--fetch-timeout=180000"
      "--fetch-retries=2"
      "--fetch-retry-mintimeout=2000"
      "--fetch-retry-maxtimeout=8000"
    ];
    hash = pnpmDepsHash;
  };

  nativeBuildInputs = [
    nodejs
    pnpm
    pnpmConfigHook
    python3 # for node-gyp (node-pty compilation)
    makeWrapper
  ] ++ lib.optionals stdenv.hostPlatform.isLinux [
    autoPatchelfHook
  ];

  buildInputs = lib.optionals stdenv.hostPlatform.isLinux [
    libuv
    stdenv.cc.cc.lib # libstdc++ for sherpa-onnx prebuilt binaries
  ];

  # Match the desktop build heap for TypeScript on smaller Linux builders.
  env.NODE_OPTIONS = "--max-old-space-size=4096";

  buildPhase = ''
    runHook preBuild

    # The offline install applies the pnpm patches without running lifecycle scripts.
    # Build only the terminal addon using the runtime's pinned node headers.
    npm_config_nodedir=${nodejs} pnpm rebuild node-pty &
    pty_pid=$!
    pnpm run build:server
    wait "$pty_pid"

    # Terminal hooks resolve the CLI from the server's import context.
    # Stage this runtime-only workspace edge without creating a cyclic
    # server/CLI package dependency in pnpm's lockfile.
    mkdir -p packages/server/node_modules/@getpaseo
    if [ ! -e packages/server/node_modules/@getpaseo/cli ]; then
      ln -s ../../../cli packages/server/node_modules/@getpaseo/cli
    fi
    pnpm run build:daemon-web-ui

    runHook postBuild
  '';

  installPhase = ''
    runHook preInstall

    # Compute the daemon's runtime closure by static module-graph tracing
    # (@vercel/nft from supervisor-entrypoint.js, cli/dist/index.js, and the
    # forked terminal/speech worker processes) plus an explicit list of non-JS
    # assets read at runtime. The trace script is the single source of
    # truth for what the daemon needs at $out — auditable in plain JS, no
    # npm hoisting / .bin / workspace-symlink footguns.
    mkdir -p $out/lib/paseo
    node scripts/trace-daemon.mjs > daemon-files.txt
    grep -v '^$' daemon-files.txt | tar --no-recursion -T - -cf - | tar -xf - -C "$out/lib/paseo"

    # Shell hooks invoke the retained CLI bin directly, without a system Node.
    patchShebangs --build "$out/lib/paseo"

    # Root package.json lets node resolve the workspace layout when the
    # CLI/server bin starts from $out.
    cp package.json $out/lib/paseo/

    # Web UI Assets
    cp -r packages/server/dist/server/web-ui $out/lib/paseo/packages/server/dist/server/

    # Create wrapper for the server entry point (for systemd / direct use)
    mkdir -p $out/bin
    # Keep Paseo's runtime mode separate from NODE_ENV, which belongs to spawned agents.
    makeWrapper ${nodejs}/bin/node $out/bin/paseo-server \
      --add-flags "$out/lib/paseo/packages/server/dist/scripts/supervisor-entrypoint.js" \
      --set PASEO_NODE_ENV production

    # Create wrapper for the CLI
    makeWrapper ${nodejs}/bin/node $out/bin/paseo \
      --add-flags "$out/lib/paseo/packages/cli/dist/index.js" \
      --set NODE_PATH "$out/lib/paseo/node_modules"

    runHook postInstall
  '';

  meta = {
    description = "Self-hosted daemon for Claude Code, Codex, and OpenCode";
    homepage = "https://github.com/getpaseo/paseo";
    license = lib.licenses.asl20;
    mainProgram = "paseo";
    platforms = lib.platforms.linux ++ lib.platforms.darwin;
  };
}
