# Tessera Local — live evidence (run 2026-12-18-tessera-local)

Final coordinator evidence for the production DSH adapter, release packaging, and regular-profile install.

- **Merged code main:** `95d96eb2777b01a9c71e0bda4b1b7e17ed33a362` (store `40f08bf`, adapter `17cd308`, packaging `95d96eb`). Evidence/doc commit `89e2eda`; any later commits for this run are docs-only closure. Final gate: `final-gate.txt`.
- **Harness:** DSH **0.3.0-rc.4**, isolated `DSH_HOME` at `%TEMP%\tessera-dsh-local-final\dsh-home` for the walk profile; the regular desktop profile was changed only by the requested `plugin_manager install_bundle` of the verified `0.1.0` tarball.
- **Model:** local mock LLM only (no real provider credentials, no external requests).
- **Full merged gate:** `pnpm build`, `pnpm typecheck`, `pnpm test` exit 0 — **276 tests** (core 31, service 9, store 81, client 6, dsh 149); boundary check OK; dsh bundle 278,900 bytes self-contained (core + store + client inlined; `node:sqlite` builtin).

## Walk index

| Walk | Result | Summary | Evidence |
|---|---|---|---|
| W-TL-01 | PASS | SQLite store: ingest/get/search, reopen dedupe, tamper rejected/repair, rollback trigger atomicity, concurrent ingests; store suite 81 tests | `w-tl-01-walk.txt` (commit `2c0427a`) + store-sqlite tests |
| W-TL-02 | PASS | 26 tools (baseline+3 ctx); auto-capture 6,020-char `pwsh` result → 950-char pointer, artifact `art_689ea0898e908810d9291486705655f1`; `ctx_get` recovered 6,383 chars incl marker + full run; `ctx_search` 1 hit; small result 18 chars pass-through; unreachable remote fail-open kept 6,020 chars, no pointer; capture-only (`replaceLargeResults:false`) kept 6,032 chars, artifact `art_984bc5853aa7302c267b6944e214a64c` stored/searchable | `w-tl-02/` |
| W-TL-03 | PASS | Same cwd project-a `ctx_search` → 1 hit with artifact; different cwd project-b → 0 hits; cross-workspace `ctx_get` → "not found in this workspace" | `w-tl-03/` |
| W-TL-04 | PASS | `ctx_resume save` → `ckpt_34a771e9-21bf-4a7e-8851-1b3e7d9c7d02` rev 1 (2 items); resume session request-1 `userMessageTexts` contains "Tessera resume note for this session." + `WALK-TL-04-RESUME-MARKER`; load/list return checkpoint; new session has no note and `found:false` | `w-tl-04/` |
| W-TL-05 | PASS | Default surface 26 tools (no admin/exec/probe); admin overlay 29 tools, `ctx_doctor` ok (0 failed / 22 checks), `ctx_stats`, `ctx_purge` DRY RUN; `execToolEnabled:true` refused with warning, exit 0, 23 baseline tools, no ctx tools; PTC root request 1 only `run_code`, `ctx_search`/`ctx_get` executed as bindings; package metadata 0.1.0; **regular-profile install applied** and live session auto-captured a 70-tool list including `ctx_search`, `ctx_get`, `ctx_resume` (artifact `art_0f5ed16da4d6def7dfa7302881e7157a`) | `w-tl-05/`, `live-regular-profile.txt`, `release.txt` |

## Regular-profile install (final)

- `plugin_manager install_bundle` target `C:\Workspace\agenticos\.dsh\releases\agenticos-tessera-dsh-0.1.0.tgz` → `application: applied`, `enabled: true`, `changed: true`, bundle `@agenticos/tessera-dsh` version `0.1.0`, warnings `[]`.
- Profile dependency now `file:C:/Workspace/agenticos/.dsh/releases/agenticos-tessera-dsh-0.1.0.tgz` (durable; not run scratch).
- Installed package contains `docs/`, `lib/`, `locale/en.json`, `cordis.patch.yml`, `icon.svg`, `LICENSE`, `package.json`, `README.md`; version `0.1.0`.
- Live `cordis_inspect` Tool list was automatically captured and replaced by a verified Tessera pointer; direct read of the stored artifact shows **70 tools**, including `ctx_search`, `ctx_get`, `ctx_resume`, and **not** `ctx_execute`, admin tools, or probe tools. This is the end-to-end install + capture + pointer proof in the real profile.
- Config row `include:tessera-dsh` exists via `Config.listConfigs` with `status: absent` (raw validation; no native Config schema).

## Not verified / residual limits

- Rendered Plugins page, icon, detail/preview, light/dark and 390 px behavior: **unverified** (the authenticated GUI page was unavailable to this agent).
- Real LLM provider/TLS/production auth; remote mode against a real service; hosted cloud (`OPS-01`, owner-only).
- `clear`/`compact` `agent/created` emitters do not exist in installed rc.4 (fake-context tested only); no post-compaction re-inject.
- PTC nested capture/replace pass-through is unit-tested; the live PTC walk exercised `ctx_search`/`ctx_get` bindings, not a nested large-result capture.
- End-to-end capture latency was not separately benchmarked; store 60k baseline is ~22–50 ms ingest / ~1 ms search / ~1–4 ms get on this machine.
- Node 22/23 not exercised (verified on Node 24.19 and DSH's Electron Node 24.22.3); `node:sqlite` experimental; cross-process busy-waits; no retention/VACUUM; rank order/top-N backend-local; README limits for full list.
