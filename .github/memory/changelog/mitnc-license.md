# Relicensed to MITNC-1.0 (2026-12-20)

**When to read this**: you wonder why the project is not under the plain MIT licence any more,
what `LicenseRef-MITNC-1.0` in `pyproject.toml` means, or where the licence text came from.

On 2026-12-20 the repository was relicensed from MIT to the
[MIT + NO CLAUDE License (MITNC-1.0)](https://github.com/the-shop/mitnc). It keeps MIT-style terms
for everyone except Anthropic, PBC, its affiliates and parties acting for it, and is source-available,
not OSI-approved open source.

## What changed

- `LICENSE` is the upstream MITNC-1.0 text with only the copyright line changed
  (`The Shop` → `AmethystLuna`); it carries `SPDX-License-Identifier: LicenseRef-MITNC-1.0`.
- `pyproject.toml` uses the PEP 639 SPDX expression `license = "LicenseRef-MITNC-1.0"` (the bare
  `MITNC-1.0` is not a valid SPDX expression) and keeps `license-files = ["LICENSE"]`. The built
  wheel reports `License-Expression: LicenseRef-MITNC-1.0` and ships the licence file.
- The three READMEs (badge and licence section), `CONTRIBUTING.md` and `CHANGELOG.md` name the new
  licence.
