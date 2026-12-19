# Tessera 0.1.0 A/B token & cost experiment — 2026-12-19

**Question:** what does DSH cost with Tessera vs without Tessera on the same controlled tool-heavy tasks, using official DeepSeek prices for cache-miss input, cache-hit input, and output?

**Answer (headline):** across **16 fresh-session pairs / 32 runs**, at official `deepseek-flash` off-peak prices:

- **Without Tessera:** `$0.068173`, **2,254,313 tokens**
- **With Tessera:** `$0.026079`, **957,183 tokens**
- **Saved:** **`$0.042094` (61.7%)** and **1,297,130 tokens (57.5%)**
- Per-session savings are small in absolute dollars at Flash pricing; the percentage effect is large in tool-heavy sessions. See limits below.

---

## 1. Model and prices used

Actual provider/model in the experiment: `opengateway` / `deepseek/deepseek-v4.1-flash-eco` (same provider and model as the desktop profile). The official DeepSeek price table lists `deepseek-flash` (DeepSeek-V4.1-Flash-1214) and `deepseek-v4-pro`. Per instruction, I used the **official `deepseek-flash` prices** as the reference, assuming OpenGateway maps `deepseek/deepseek-v4.1-flash-eco` to that model; OpenGateway may bill differently.

Source: [DeepSeek API Docs — Models & Pricing](https://api-docs.deepseek.com/quick_start/pricing/), fetched 2026-12-19.

| deepseek-flash, per 1M tokens | Off-peak | Peak |
|---|---:|---:|
| Input, cache miss | $0.15 | $0.30 |
| Input, cache hit (cache read) | $0.003 | $0.006 |
| Output | $0.60 | $1.20 |

- Off-peak is half peak. Peak windows: 01:00–04:00 and 06:00–10:00 UTC, Monday–Friday, excluding Chinese public holidays; all other hours are off-peak.
- **All 32 runs occurred on Saturday 2026-12-19 (UTC): 220 assistant messages were off-peak, 0 were peak.** Every cost below is therefore off-peak. At peak, both costs and savings double (the 61.7% ratio is unchanged).
- Cost per assistant message = `(inputTokens × miss + cacheReadTokens × hit + outputTokens × out) / 1,000,000`, summed over the session.

## 2. Design

- **Harness:** DSH 0.3.0-rc.4; isolated experiment `DSH_HOME` at `.dsh/experiments/2026-12-19-tessera-ab/home`; headless profiles `exp-off` and `exp-on`; desktop profile untouched.
- **Arms:**
  - `off` — no Tessera; DSH's built-in spill only.
  - `on` — Tessera 0.1.0 installed from `.dsh/releases/agenticos-tessera-dsh-0.1.0.tgz`, default config (3 tools, capture/replace on, admin tools off).
- **Fresh session per run**, real provider, no resume, same `llm-pi-ai` overlay (OpenGateway, default model, title generation disabled), same cwd for the two arms in a pair.
- **Task:** one prompt; exact sequence: one `pwsh Get-Content -Raw .exp/big-<size>.txt`, then four separate `pwsh Write-Output 'ack-1'..'ack-4'` calls, then a final answer. The prompt allowed only `pwsh` plus the harness's recovery/search path for the first output, and forbade directly re-reading the `.exp` file after step 1.
- **Cells:** two sizes × two scenarios; 4 pairs per cell (2 `off→on`, 2 `on→off` to balance cache warm-up order):

| Cell | File | Lines | Approx chars | Final question |
|---|---|---:|---:|---|
| `medium-noretrieval` | `.exp/big-medium.txt` | 650 | 20.8k | "What value did the last acknowledgement print?" (`ack-4`) |
| `medium-targeted` | same | 650 | 20.8k | value on line `ROW-0600` |
| `large-noretrieval` | `.exp/big-large.txt` | 2,600 | 83.2k | `ack-4` |
| `large-targeted` | same | 2,600 | 83.2k | value on line `ROW-1600` |

- Data was regenerated with fresh random 16-hex values per run. The target row was absent from the baseline large spill result in all 4 `large-targeted` pairs, so baseline had to recover from the spill file (it used `grep`); treatment used `ctx_search`. For medium, the target was visible inline in baseline; treatment used `ctx_search`.
- **Measurement:** DSH session log `assistant/message.data.usage` (`inputTokens`, `cacheReadTokens`, `outputTokens`). Tessera's own ledger was used only for its capture/replacement/retrieval stats; cost was measured identically for both arms from DSH session logs.
- **Validation:** all 16 pairs / 32 runs are valid: exit 0, answer correct, big command called exactly once, four filler calls, no direct `.exp` re-read; treatment big result is a Tessera pointer; baseline large result is a DSH spill.
- **Backup / safety:** full `~/.dsh` mirror taken before any test profile work at `.dsh/backups/2026-12-19-tessera-ab-pre` (includes all profiles, plugins, sessions, data, cordis, credentials); active desktop profile untouched. See `MANIFEST.md` there.

## 3. Results

### Overall (16 pairs, 32 runs, official Flash off-peak)

| Metric | Without Tessera | With Tessera | Saved |
|---|---:|---:|---:|
| Cost (USD) | $0.068173 | $0.026079 | **$0.042094 (61.7%)** |
| Total tokens | 2,254,313 | 957,183 | **1,297,130 (57.5%)** |
| Input cache-miss tokens | 386,868 | 121,976 | 264,892 |
| Input cache-hit tokens | 1,859,840 | 826,368 | 1,033,472 |
| Output tokens | 7,605 | 8,839 | −1,234 |

The gap between 61.7% cost saved and 57.5% tokens saved is because baseline traffic is weighted toward more expensive cache-miss input/output, while treatment has more cheap cache-read tokens (and slightly more output from tool calls).

### By cell (mean per pair; n=4 each)

| Cell | Off cost | On cost | Saved $ | Saved % | Tokens saved | Forward / reverse mean saved $ |
|---|---:|---:|---:|---:|---:|---|
| `medium-noretrieval` | $0.003141 | $0.001589 | $0.001553 | **51.3%** | 43,595 | $0.000969 / $0.002136 |
| `medium-targeted` | $0.003075 | $0.001931 | $0.001145 | **36.1%** | 22,775 | $0.000996 / $0.001293 |
| `large-noretrieval` | $0.005022 | $0.001230 | $0.003793 | **76.7%** | 117,727 | $0.003515 / $0.004070 |
| `large-targeted` | $0.005804 | $0.001771 | $0.004033 | **69.8%** | 140,185 | $0.003690 / $0.004376 |

Per-pair savings ranged from **$0.000414 (12.3%)** to **$0.004864 (81.1%)**; 16/16 pairs saved money. Per-run token savings ranged from **−7,072** (one medium-targeted retrieval-heavy run that called `ctx_search` plus three `ctx_get` pages) to **140,681**; see `runs/summary.json` and the per-run table below.

### Per-run results (cost, official Flash off-peak)

| Pair | Order | Off $ | On $ | Saved $ | Saved % |
|---|---|---:|---:|---:|---:|
| medium-noretrieval r1 | off→on | 0.003368 | 0.002954 | 0.000414 | 12.3% |
| medium-noretrieval r2 | off→on | 0.003511 | 0.001986 | 0.001525 | 43.4% |
| medium-noretrieval r3 | on→off | 0.002410 | 0.000656 | 0.001754 | 72.8% |
| medium-noretrieval r4 | on→off | 0.003277 | 0.000759 | 0.002519 | 76.8% |
| medium-targeted r1 | off→on | 0.003290 | 0.002406 | 0.000884 | 26.9% |
| medium-targeted r2 | off→on | 0.003356 | 0.002247 | 0.001109 | 33.0% |
| medium-targeted r3 | on→off | 0.002392 | 0.001916 | 0.000476 | 19.9% |
| medium-targeted r4 | on→off | 0.003263 | 0.001153 | 0.002110 | 64.7% |
| large-noretrieval r1 | off→on | 0.005755 | 0.002783 | 0.002972 | 51.6% |
| large-noretrieval r2 | off→on | 0.004759 | 0.000700 | 0.004058 | 85.3% |
| large-noretrieval r3 | on→off | 0.004698 | 0.000765 | 0.003933 | 83.7% |
| large-noretrieval r4 | on→off | 0.004878 | 0.000670 | 0.004208 | 86.3% |
| large-targeted r1b | off→on | 0.006065 | 0.002349 | 0.003715 | 61.3% |
| large-targeted r2 | off→on | 0.006060 | 0.002395 | 0.003665 | 60.5% |
| large-targeted r3 | on→off | 0.005997 | 0.001133 | 0.004864 | 81.1% |
| large-targeted r4 | on→off | 0.005093 | 0.001205 | 0.003889 | 76.3% |

`summary.json` has full token breakdowns and validity flags. Raw per-session stdout/prompts and session logs are under `runs/` and `home/sessions/`.

## 4. What happened in the runs

- **Medium (20.8k file):** baseline tool result was 20.8k chars (no DSH spill); treatment tool result was a ~960-char pointer. Tessera artifact: 20,802 bytes. The model then carried the baseline output through the four filler requests; treatment carried only the pointer. Treatment used `ctx_search` in targeted runs; one run (`medium-targeted r3`) also paged `ctx_get` three times, which erased its token saving (−7,072 tokens) while its dollar cost was still $0.000476 lower under cache pricing.
- **Large (83.2k file):** DSH itself already spilled the baseline result: the model saw 49,931 chars + a spill notice and recovery path. Treatment did not expose the raw output: Tessera's artifact was 64,140 bytes (the pre-spill tool result) and the model saw a ~960-char pointer. In targeted runs, the target row (`ROW-1600`) was omitted from the baseline spill; baseline used `grep` on the spill file, while treatment used `ctx_search` on the artifact. The measured large-result savings are therefore **incremental over DSH's built-in spill**, not vs raw 83k chars.
- **Tessera's own `avoided_tokens_estimate` is a first-occurrence gross figure** (4,960 tokens medium; 15,795 tokens large for the captured 64,140 bytes). It does not include the repeated context/cache-read benefit over later requests, nor the treatment's extra output/tool calls. The A/B measurement is the meaningful session-level number: mean token savings were 43,595 (medium no-retrieval), 22,775 (medium targeted), 117,727 (large no-retrieval), and 140,185 (large targeted).
- **Cache warm-up is real:** a new session is not guaranteed cache-cold. Shared system/tool prefixes often arrived as cache hits (e.g., first-step cache reads for off/on). Reverse-order pairs were added to balance this; results stayed positive in all 16 pairs. Forward vs reverse means show high variance from cache state, especially in medium cells.
- **No DSH/Tessera failures:** all 32 responses completed; no direct `.exp` re-reads; all answers correct.

## 5. Interpretation

1. **For tool-heavy sessions with large tool outputs, Tessera materially cuts token and dollar cost.** In this controlled task, 61.7% overall, 76.7% on large no-retrieval, 69.8% on large targeted. The savings come mainly from not carrying the big result through subsequent requests (and from the pointer being tiny), plus DSH spill already bounding the baseline.
2. **The absolute dollars are small at official Flash prices** because Flash is cheap: average per pair (two sessions) save `$0.00263`; the full 32-run matrix used `$0.09425` total (both arms) at official rates and saved `$0.04209` by using Tessera. If you run 100 large-result sessions, the official-Flash saving is on the order of a few tenths of a dollar. At OpenGateway's actual rates or with more expensive models, the dollar figure scales; token counts/percentages stay.
3. **Retrieval strategy matters.** Searching snippets with `ctx_search` kept savings high; paging full content with multiple `ctx_get` calls can eliminate token savings (one run) and reduce dollar savings. The plugin's schema overhead (3 tools ≈ 4,475 chars ≈ 1,119 tokens per request) is included in the treatment cost automatically.
4. **This does not change the bigger context story.** Long-running chat context (the 48M-token live session) dwarfs tool-result savings. Tessera helps most when a session processes large tool outputs and then carries them; it is not a substitute for session/context management or provider caching policy.
5. **Earlier desk estimate:** the 66,440-token gross avoided figure for the live session was a first-occurrence estimate (and the DSH-spill-adjusted ~42k was closer); the A/B shows the same phenomenon at session level, where repeated cache reads can make actual savings larger than the one-time estimate, but high-cost cache-miss input is what drives dollars.

## 6. Limits

- n=4 pairs per cell (2 forward, 2 reverse); provider cache state causes variance; treat means as estimates, not tight confidence intervals.
- Synthetic high-entropy random-hex data; real prose/JSON/logs tokenize differently.
- Only one model/provider (`opengateway` / `deepseek/deepseek-v4.1-flash-eco`), priced with official `deepseek-flash` rates; OpenGateway's actual invoice may differ.
- Only 4 filler requests; more or fewer subsequent turns change the cumulative saving.
- DSH's baseline spill omits part of the large result; the measured saving is incremental over DSH's own spill behavior. The file was 83,200 bytes, baseline displayed 49,931 chars, treatment captured 64,140 bytes.
- No long sessions/compaction, PTC, admin tools, real user data, or remote-mode tests were part of this experiment.
- Session logs include only real provider usage; no dollar bill from OpenGateway was available.

## 7. Backup, isolation, and restore

- **Full backup:** `C:\Workspace\agenticos\.dsh\backups\2026-12-19-tessera-ab-pre` (full mirror of `C:\Users\TomSebastian\.dsh`, workspace state/releases, KEY-FILES). Manifest and restore steps: `MANIFEST.md`.
- **Active desktop profile checked:** `profiles/desktop/cordis.patch.yml`, `cordis.yml`, `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `.credentials.yaml`, `settings.yaml.imported` all SHA-256-match the pre-experiment backup. Desktop profile still has `@agenticos/tessera-dsh` from the 0.1.0 tarball.
- **Test isolation:** all test profiles, sessions, and the test Tessera store live under `.dsh/experiments/2026-12-19-tessera-ab/home`; the active profile was never edited. The only writes outside the experiment dir were the backup directory and the (now-removed) stray setup files at the user root; no active profile files changed. The test home retains its profiles/sessions/data for audit, but the copied `.credentials.yaml` was removed after the runs; to rerun, copy the active/backup credentials file back into the test home.
- **Post-run verification:** re-checked after all 32 runs — active profile critical hashes still match the pre-experiment backup; the test credential copy is gone; the backup and raw evidence remain.
- **Restore:** follow `MANIFEST.md` (quit DSH → robocopy backup back / copy KEY-FILES → restart → verify hashes and plugin/tool list). The backup includes **all** plugins' profile state and `~/.dsh` data, not only Tessera.

## 8. Evidence map

- `REPORT.md` (this file)
- `runs/summary.json` and `runs/summary.txt` — all per-run/per-cell numbers and validity
- `runs/<pair>-result.json` — raw run metadata, final answers, expected answers
- `runs/<pair>-analysis.json` — per-message usage, cost, big-result/pointer/spill detection, tool calls, ledger
- `runs/<pair>-<arm>-prompt.txt`, `runs/<pair>-<arm>/stdout.jsonl`, `stderr.txt` — raw prompts and DSH output
- `sessions/**/session.v4.jsonl.zstd` — DSH session logs (usage source)
- `scripts/analyze-ab.mjs`, `summarize-ab.mjs`, `steps-usage.mjs`, `inspect-calls.mjs`, `verify-from-evidence.mjs`, `build-evidence-index.mjs` — analyzers/verifiers (the credential-reading runner is local-only and omitted from the published evidence)
- `verification/recompute-from-session-logs.txt` — independent recomputation from the committed session logs
- `patches/open-gateway.patch.yml` — isolated real-provider overlay
- Backup: `C:\Workspace\agenticos\.dsh\backups\2026-12-19-tessera-ab-pre\MANIFEST.md`
