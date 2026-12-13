{ fetchurl, pnpm_10 }:
# Match package.json and the version used to normalize the dependency store.
pnpm_10.overrideAttrs (_: {
  version = "10.34.9";
  src = fetchurl {
    url = "https://registry.npmjs.org/pnpm/-/pnpm-10.34.9.tgz";
    hash = "sha256-foqUYQjnuqsRnlHSfCTWF4tGVFQiZD28keNOLx7jLg8=";
  };
})
