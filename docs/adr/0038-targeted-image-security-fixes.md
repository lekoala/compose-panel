# ADR 0038 — Targeted image security fixes

Status: accepted.

The later [ADR 0039](0039-temporary-compose-html-cve-exception.md) supersedes
the blocking/no-exception decision for CVE-2026-78661 below through 2027-02-19
(amended 2026-11-20: the vulnerable package is not linked into the Compose
binary).

## Context

The pinned Bun base contains apt/libapt-pkg7.0 3.0.3 and zlib1g
1:1.3.dfsg+really1.3.1-1+b1. The 2026-11-09 Trivy report flags fixable
HIGH findings: CVE-2026-109518, CVE-2026-76844 and CVE-2026-85091.
The existing build deliberately avoids blanket package upgrades.

## Decision

Allow targeted, explicitly version-pinned base-package security fixes while
retaining the pinned Bun base and Docker tooling. Install apt/libapt-pkg7.0
3.0.4 and zlib1g 1:1.3.dfsg+really1.3.1-1+deb13u1 before other package
downloads. An unavailable exact version fails the build; review and update
the pins or base digest rather than silently accepting different versions.
No distribution upgrade or runtime updater is introduced.

This amends the base-refresh-only policy in docs/ci.md. A future base refresh
should remove these pins when its packages include the fixes. CVE-2026-78661
in Compose's compiled golang.org/x/net dependency remains blocking; Debian
package updates cannot fix it and no Trivy exception is added.

## Verification and rollback

On an isolated Linux build runner, build both linux/amd64 and linux/arm64
images with a fresh build cache, inspect the three package versions with
`dpkg-query -W apt libapt-pkg7.0 zlib1g`, then run the existing socket-less
CI smoke test and Trivy scan. Verify the four Debian occurrences disappear;
the Compose finding must still fail the scan. These checks need no Docker
socket inside the image and must not mutate deployed stacks.

Local image verification remains pending: Docker daemon access is unavailable
in the Windows workspace. The existing CI image smoke and release platform
scans exercise the resulting image; no application Docker command changes.
Rollback is a revert of the targeted install and documentation; the scan
will again report the unfixed base packages. No host packages are changed.

## Amendment 2026-11-25

The same targeted-pin decision covers `libzstd1` 1.5.7+dfsg-1+deb13u1 for
CVE-2026-124851, the only fixable HIGH in the 2026-11-25 report. The Dockerfile
installs that exact version in the same early apt step; no Trivy exception is
added and no other package is upgraded. This supersedes the "local image
verification remains pending" note above for one amd64 build.

Verified on 2026-11-25 with a linux/amd64 build of the pinned base on WSL
Docker: `dpkg-query -W` shows the fixed `libzstd1` (with the earlier apt and
zlib pins), the socket-less smoke test from `ci.yml` passes, a scan without the
ignore file reports only the two documented Go-module findings, and Trivy
0.76.2 with `--severity HIGH,CRITICAL --ignore-unfixed --exit-code 1
--ignorefile .trivyignore.yaml` exits 0. The arm64 build and the CI runner
remain the release gates for those platforms.

## Amendment 2026-12-07

The same targeted-pin decision covers `openssl`, `libssl3t64` and
`openssl-provider-legacy` 3.5.10-1~deb13u1 for CVE-2026-107494 and
CVE-2026-124709, the only fixable HIGH findings in the 2026-12-07 report. That
version is the current trixie-security release of the `openssl` source package;
the Dockerfile installs all three exact versions in the same early apt step so
the pinned base's 3.5.7 packages are replaced before any other package or
repository access. No Trivy exception is added and no other package is
upgraded. Remove these pins when a base digest refresh already carries them.

Verified on 2026-12-07 with a linux/amd64 build of the pinned base on Windows
Docker Desktop: `dpkg-query -W` shows `openssl`, `libssl3t64` and
`openssl-provider-legacy` 3.5.10-1~deb13u1 (3.5.10 reports itself), the
socket-less CI smoke test passes, a Trivy 0.76.2 scan with
`--severity HIGH,CRITICAL --ignore-unfixed` reports zero Debian findings and
only the two documented Go-module findings, and the same scan with
`--ignorefile .trivyignore.yaml` exits 0. The arm64 build and the CI runner
remain the release gates for those platforms.

## Amendment 2026-12-19

The same targeted-pin decision covers `login.defs` and `passwd`
1:4.17.5-0+deb13u1 for CVE-2026-150246, the only fixable HIGH Debian finding in
the 2026-12-19 report. That version is the current trixie-security release of
the `shadow` source package; the Dockerfile installs both exact versions in
the same early apt step so the pinned base's 1:4.17.4-2 packages are replaced
before any other package or repository access. No Trivy exception is added
and no other package is upgraded. Remove these pins when a base digest refresh
already carries them.

Verified against Debian's trixie-security package index on 2026-12-19:
`login.defs` and `passwd` 1:4.17.5-0+deb13u1 are available for amd64. The
Windows workspace has no running Docker daemon, so the full image build and
CI image scan remain the verification gates.
