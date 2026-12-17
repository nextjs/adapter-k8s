# Releasing

The release artifact is the packed npm tarball. Every release must pass unit tests, typechecks, linting, formatting, Kubernetes schema validation, build, and packed-package verification:

```bash
npm run release:check
```

`npm run test:package` packs the tarball with lifecycle scripts disabled, checks the published file list, installs the tarball and supported Next.js peer in a temporary directory, imports every public export, and runs the installed CLI without access to this repository's `node_modules`.

## Publishing 0.1.x

1. Bump `version` in the root `package.json` and workspace-linked fixture lockfiles, then run `npm run release:check` on a clean checkout.
2. Merge the release PR, then create and publish a GitHub Release tagged `v<package.json version>` pointing to a commit on `main` (the release workflow verifies both).
3. Configure npm trusted publishing for `nextjs/adapter-k8s` and `release.yml`, and require maintainer approval on the repository's `npm` environment. The workflow publishes with OIDC (`id-token: write`), public access, and provenance.
4. For the initial publication (before the package exists on npm), if npm requires a token, configure a short-lived `NPM_TOKEN` secret owned by a `@next-community` maintainer, publish the release, switch to trusted publishing, and delete the secret.
5. Verify the published npm artifact and provenance, update `README.md` to remove the unpublished notice, and record the released commit in [docs/verification.md](./verification.md).

Never publish from an unmerged branch. Do not widen `peerDependencies.next` during a routine version bump without recording compatibility evidence for the new Next.js minor first.
