{ fetchurl, pnpm_10 }:
# Match package.json and the version used to normalize the dependency store.
pnpm_10.overrideAttrs (old: {
  version = "10.34.9";
  # Backport pnpm/pnpm#13646: worker-thread link destinations must stay rooted
  # at lockfileDir while patched dependencies temporarily change process.cwd().
  patches = (old.patches or [ ]) ++ [ ./pnpm-10-hoisted-link-paths.patch ];
  src = fetchurl {
    url = "https://registry.npmjs.org/pnpm/-/pnpm-10.34.9.tgz";
    hash = "sha256-foqUYQjnuqsRnlHSfCTWF4tGVFQiZD28keNOLx7jLg8=";
  };
})
