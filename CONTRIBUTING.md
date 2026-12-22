# Contributing

Start from a clean checkout. Use Node.js 22.6 or newer, npm, Python 3.12, FFmpeg and FFprobe. The full media tests need the subtitles and drawtext filters. Use a disposable home and synthetic fixtures. Never include personal recordings, private styles, AI configuration, model caches or access tokens in a patch or report.

```sh
npm ci --ignore-scripts
python3 scripts/privacy_guard.py
npm run typecheck
npm run build
node scripts/update_counts.mjs --check
npm test
npm run test:e2e
npm run test:tools -- --fast
npm run bundle
npm run test:beginner
```

The beginner test installs the archive in a fresh home, connects a real local MCP client, makes a draft and checks a second installation. It simulates the host scheduler. Add `-- --speech` to verify actual local speech downloads and recognition. Expect a large model download. The [editorial cases](evals/craft.json) test decisions that an encoder check cannot establish. Give a reviewer only the prompt, evidence and skills, then score against the expected decisions.

For a change to a released skill, add the SHA-256 of the previous official `SKILL.md` to `skills/retired.json` under `previous`. Use `npm run counts` after changing tools or skills. Update the root lockfile when dependencies or the release version change. Build only from an isolated clean tree. Review the explicit source list and dependency fingerprint in `scripts/release-files.json` when changing file membership or npm dependencies. Never add private files or unreviewed compiler output to make a packaging check pass. Keep the core local, with no required API purchase, telemetry or separate editor.

## Release preparation

A maintainer builds from a clean, reviewed tree. Bump the root version and lockfile together. Run the checks above. Run `python3 scripts/pack_runtime.py --pin` to record the new archive digest in both installers, then `python3 scripts/pack_runtime.py --check` on the same toolchain. Retest the pinned archive. Commit both installer pins. Keep the tested files outside Git.

After the merged revision passes CI, verify that its runtime matches the tested build. Publish one stable version tag with `vibe-edit-runtime.tar.gz`, `install.sh`, `install.ps1` and `SHA256SUMS`. Verify all four public assets and the tagged scripts, then test setup from the public release in a disposable home. A merge alone does not update existing users.
