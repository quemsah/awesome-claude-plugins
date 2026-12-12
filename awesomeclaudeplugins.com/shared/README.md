# Shared code

All code shared between `../ui` and `../crawler` belongs here. Packages should have one canonical owner for the published catalog contract, GitHub URL/identity helpers and marketplace parsing. Keep runtime-only logic inside the respective app. PR #378 will add `shared/catalog-contract` as the first actual package; don't duplicate its implementation here.

The initial directory-layout PR intentionally does **not** change dependency resolution or introduce a partially configured npm workspace.

The shared Biome config has a file-specific exception for catalog-contract/src/standalonePlugin.js. Its control-character regex intentionally rejects invalid plugin names. Keeping this exception in config preserves that parser file's bytes, which contribute to the standalone manifest fingerprint.

## Promise safety

`bun run lint:shared` from the workspace root checks both packages, including
JavaScript source (`.js`) and Bun tests (`.mjs`). The shared configuration inherits
`project` and `types` domains and the `noUndeclaredDependencies`,
`noFloatingPromises` and `noMisusedPromises` error-level rules from
`../biome.base.json`; it also enables `noNestedPromises` as an error locally.
CI already runs this command on shared changes.

Biome 2.6.6 supports these rules for JavaScript, but its two nursery Promise
rules rely on inferred types. Unresolved or dynamic values can therefore
escape detection; lint success is not a proof of complete Promise safety.
Review async callbacks and explicitly handle rejections, including intentional
background work. Prefer concurrent aggregation when operations are independent;
use `finally` for resources that must be released on failure.
