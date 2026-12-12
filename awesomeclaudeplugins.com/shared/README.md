# Shared code

All code shared between `../ui` and `../crawler` belongs here. Packages should have one canonical owner for the published catalog contract, GitHub URL/identity helpers and marketplace parsing. Keep runtime-only logic inside the respective app. PR #378 will add `shared/catalog-contract` as the first actual package; don't duplicate its implementation here.

The initial directory-layout PR intentionally does **not** change dependency resolution or introduce a partially configured npm workspace.

The shared Biome config has a file-specific exception for catalog-contract/src/standalonePlugin.js. Its control-character regex intentionally rejects invalid plugin names. Keeping this exception in config preserves that parser file's bytes, which contribute to the standalone manifest fingerprint.

## Type checking

From `awesomeclaudeplugins.com`, run `bun run typecheck:shared`. It reuses the workspace TypeScript compiler and strictly checks the JavaScript implementations of both catalog packages. The `files` list in `shared/tsconfig.json` is intentional: TypeScript's normal glob discovery prefers a sibling `.d.ts` to a `.js` file. Add each new implementation with a corresponding declaration to this list so that it cannot silently escape checking. Public declarations remain the package exports; JSDoc annotations tie implementation signatures to the published contracts. The existing app CI job runs this command for relevant changes to either shared package.
