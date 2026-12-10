# Contributing

## Getting Started

1. Fork the repository
2. Create a feature branch: `git checkout -b feature/amazing-feature`
3. Make your changes and add tests
4. Commit: `git commit -m 'feat: add amazing feature'`
5. Push: `git push origin feature/amazing-feature`
6. Open a Pull Request

## Code Style

- TypeScript strict mode
- Follow existing naming conventions
- Add JSDoc comments for public APIs
- Write tests for new functionality
- Use [conventional commits](https://www.conventionalcommits.org/)

## Software bill of materials

Run `bun install` to update `bun.lock` when changing dependencies. After a
lockfile, Bun patch, or package version change, run `bun run sbom:generate`
and include `sbom.cdx.json` in the same pull request. The required
`Build and Test` job runs `bun run sbom:check` on every pull request. It
regenerates the expected content in memory and fails if the file is missing or
stale, if the manifest and lockfile disagree, or if an unsupported package
source appears.

Release Please updates the application version and its references in the SBOM
when it opens a release pull request. The same freshness check verifies that
the release candidate matches the lockfile and all Bun patches.

The CycloneDX 1.6 file inventories the distinct npm packages and versions
resolved by `bun.lock`, including runtime, development, transitive, and
platform-specific optional packages. It records direct application edges.
Transitive relationships are unspecified. SHA-512 hashes identify the
original registry tarballs. The TypeDoc patch has a separate SHA-256 hash.
The lockfile and patch hashes use LF line endings.

This source-tree inventory excludes GitHub Actions, host and test-container
packages, the external Foundry server, and the contents of the published npm
tarball.

## Development

See [docs/guides/development.md](docs/guides/development.md) for project structure, testing, and build instructions.
