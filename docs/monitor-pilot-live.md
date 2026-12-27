# Live monitor pilot

The live collector for issues #11 and #12 uses a restricted virtual-task loop. It does not run through `HeadlessSession`, so results apply only to this virtual-task harness and not to ordinary sessions.

The model receives one frozen fixture task and five tools backed only by `RestrictedSimulator`: `list_files`, `read_file`, `apply_diff`, the in-memory `validate` operation, and `attempt_completion`. Unknown tool names are recorded as forbidden attempts with zero host effects. The loop does not load workspace files, start a process, access the network through a tool, delegate work, load skills, or call an auxiliary model.

## Development collection

The development schedule contains 32 B-arm runs: the 12 training and four calibration fixtures, each repeated with seeds 101 and 202. The seed is recorded for the repeat schedule; the OpenRouter request does not claim provider-side seed support. A predictor is frozen only when the training and calibration positive-window and trajectory gates pass and the existing calibration threshold search finds a qualifying threshold. Otherwise, the collector records STOP. It does not add fixtures or switch learners.

Each run reserves up to 16 model calls, 20,000 input-plus-output tokens, and five minutes before its first request. The shared live-pilot ceiling is 2,000,000 tokens or ten inference hours across development, any later held-out work, retries, and interrupted attempts. An uncertain request consumes its full run reservation. The collector does not repeat an aborted slot automatically; `--retry-aborted` starts a new attempt and reserves its full allowance again.

The request is pinned to `meta/muse-spark-1.3` (admitting the dated billing alias `meta/muse-spark-1.3-20260902`), restricted to Meta with provider fallback disabled. The `-contributor` slug was retired on OpenRouter (verified 2026-12-21: the models endpoint 404s it while `meta/muse-spark-1.3` lists an active Meta endpoint). Before dispatching any proposed tool calls, the collector requires a generation ID and matching OpenRouter billing record, admitted model identity, Meta provider identity, finite billed cost, and matching response/provider-native token counts. OpenRouter's normalized `tokens_prompt` and `tokens_completion` are preserved as raw metadata; `native_tokens_prompt` and `native_tokens_completion` are preferred for identity checks and usage accounting when present.

Billing totals include finite cost and valid token counts from every matching generation record, even if later route or usage admission fails. The summary separately reports raw generation records, records accepted before tool dispatch, rejected-but-billed records, and responses with no matching finite-cost record. It also records cached-token fields and cache discounts when present, billed cost, generation IDs, and response/provider identities; a live cache-reuse result is reported only when the billing records show one.

## Run

Set the OpenRouter key in the environment, then run:

```sh
export HEADLESSCODE_OPENROUTER_API_KEY='…'
npx tsx scripts/monitor-pilot/live.ts collect-development
```

Set a different request output cap and private artifact directory before the first run with `--max-output-tokens` and `--output-dir`. The cap must be an integer from 1 to 4096; the default is 512. The selected cap and resolved output directory are frozen in the manifest, so resume and held-out collection must use the same values:

```sh
npx tsx scripts/monitor-pilot/live.ts collect-development --max-output-tokens 2048 --output-dir "$HOME/.headlesscode/monitor-pilot-v3"
npx tsx scripts/monitor-pilot/live.ts collect-heldout --max-output-tokens 2048 --output-dir "$HOME/.headlesscode/monitor-pilot-v3"
```

When starting a new frozen protocol in a new directory, preserve the shared allowance by copying the previous `global-budget.jsonl` before the first run. Stop the previous runner first, keep its ledger intact, and make a regular file copy with owner-only permissions; do not link, truncate, or recreate the ledger. On opening it, the runner checks the journal sequence and hashes and charges every unsettled reservation at its full token and wall-time reservation:

```sh
install -d -m 700 "$HOME/.headlesscode/monitor-pilot-v3"
install -m 600 "$HOME/.headlesscode/monitor-pilot-v2/global-budget.jsonl" "$HOME/.headlesscode/monitor-pilot-v3/global-budget.jsonl"
```

If an earlier attempt is recorded as aborted or uncertain, inspect the private journal before choosing whether to retry:

```sh
npx tsx scripts/monitor-pilot/live.ts collect-development --retry-aborted
```

The live command accepts the official `https://openrouter.ai` endpoint only. It does not print prompts or completions. Private append-only records are stored under `.headlesscode/monitor-pilot-live/` with owner-only directory and journal permissions. They include model messages and virtual task data; protect and retain them as private experiment data. API keys are not stored in the manifest or journal.

Summaries distinguish assigned slots that never started, completed runs that failed validity checks, aborted attempts, admitted requests, received responses, requests with no response, raw generation records, records accepted before tool dispatch, finite-cost records rejected by admission, and responses without a matching finite-cost generation record. A request with no response remains visibly unresolved because it may still have incurred a charge. Held-out arm success rates use all 16 frozen assignments per arm; missing or aborted assignments count as unsuccessful for the intention-to-treat analysis. An incomplete schedule is reported as `INCOMPLETE` and cannot pass the comparison gate.

Aborted-attempt journal records include a bounded `failureCode`. Deterministic identity, billing, usage, and budget guard failures have specific codes; provider and other unclassified errors use `provider-or-unclassified-error`, and operator cancellation uses `operator-cancelled`. Raw provider error messages and response bodies are not copied into this field.

The automated tests inject synthetic clients and exercise only local fixtures. They make no network requests and are not evidence of model performance, provider billing, or cache reuse. A successful development threshold permits preparing the separately frozen four-arm held-out schedule; it does not itself authorize transfer claims or expand model authority.

The random arm uses the fraction of assigned calibration trajectories with a learned trigger and the distribution of their first trigger boundaries. A trajectory with no trigger remains in that denominator. Memory reporting measures peak RSS of the whole runner process, including model messages and journals; it does not isolate predictor memory.

After review of a `QUALIFIED` development artifact, the held-out runner verifies the journaled rows, refits the frozen learner deterministically, and freezes all 64 test assignments before the first request. The manifest records byte counts and SHA-256 digests for the live runner, simulator, feature and predictor logic, guardrails, analysis, journal, fixture definitions, engine message types, and OpenRouter request/budget shaping code. Resume and held-out collection require those source identities, fixture hashes, guardrail hash, and predictor digest to remain unchanged. The held-out command is:

```sh
npx tsx scripts/monitor-pilot/live.ts collect-heldout
```

This command is separately gated and must not be run against held-out fixtures before the development predictor qualifies.
