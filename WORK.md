# Release Readiness Assistant

Status: building
Branch: `master` (current workspace)
Execution: sliced

## Why

The demo release policy, CI results, and blocker status live in three sources.
A learner needs one traceable answer that distinguishes a release blocker from evidence that is still pending or unavailable.

## Approved design

### Scope and outcome

- Build a single-user local React/TypeScript chat UI and Node backend in the Windows Orca workspace. The terminal proof comes before the UI.
- Use one local Codex App Server with Codex-managed ChatGPT sign-in on the user's eligible plan. Use a separate, bounded, tool-free model turn to select a supported chat view.
- Use three read-only MCP integrations for one configured release. Filesystem supplies `demo-docs/release-checklist.md`, GitHub supplies a single demo PR and its checks, and Linear supplies one required issue from a test team, including status and owner.
- Use sample fixtures throughout, including the live smoke test. The example uses checklist section `Release gates`, PR `#42`, and issue `DEMO-17`.
- Dashboard, hosted access, source writes, RAG, long-term memory, scheduled automation, and multiple agents are later scope.

### Evidence flow and ownership

1. Validate local configuration at startup. Pin the release ID, canonical checklist path, exact source identities, connector endpoints and tool allowlists. Keep credentials outside the app configuration.
2. Use fixed App Server RPC operations over child-process stdio. Read the checklist first. Strictly parse the structured policy under its named section. It declares the release ID, repo and PR, required check identities and producers, and exact required Linear team and issue. Match it against the configured scope. Missing, malformed, or mismatched policy yields Unknown before remote lookups.
3. Fetch GitHub PR/check evidence and Linear issue evidence independently after validating policy. Node consumes direct MCP replies, validates typed fields and source identity, and discards source prose. The checklist establishes the PR-to-issue link. Validate the returned Linear issue and team against that mapping.
4. Node computes one immutable evaluation record from that run's observations. Include observation time, policy digest or version, candidate SHA when available, gate outcomes, reason codes, verdict, and validated citations. The terminal and browser use this same record. Runs use fresh evidence, allow one evaluation at a time, and discard late replies by request ID. GitHub and Linear observations are independent snapshots.
5. The browser offers a direct Check readiness action and chat views for summary, blockers, and checks. Give Codex only the bounded question and allowed intents. Validate its selection. Node renders every factual statement and citation from the record. On a turn timeout or invalid intent, show the standard readiness summary. Keep the UI history in memory and verify ephemeral Codex turns.

### Gate and verdict rules

| Evidence | Outcome |
| --- | --- |
| Required GitHub check identity and producer report success on the candidate head | Passed |
| Matching candidate-head check is queued or running | Pending |
| Authoritative matching candidate-head run reports a policy-defined failure | Failed |
| Check is absent, on another SHA, ambiguous across reruns, truncated, or unmapped | Unverified |
| Exact required Linear issue is in the configured open-state mapping | Open blocker |
| Exact required Linear issue is in the configured resolved-state mapping | Resolved |
| Linear identity, linkage, status, or required response fields cannot be verified | Unverified |

- Capture the PR head before fetching the check results. Re-read the head before finalizing GitHub evidence and invalidate CI findings if it changed or cannot be confirmed. Verify repository and PR identity, SHA, producer, pagination completeness, and the authoritative run for each required check. A combined status is insufficient.
- Display the verified Linear assignee or `Unassigned` when the source explicitly reports no assignee. Surface malformed or missing owner data as an evidence gap. A verified issue identity, link, and open state can still establish a blocker.
- Apply precedence in Node. **Blocked** if a required check has a confirmed failure or the required linked issue is confirmed open. Otherwise **Unknown** if any required evidence is pending, absent, malformed, unavailable, or conflicting. Otherwise **Ready** only when all gates are confirmed. Conflicting observations of one gate leave that gate unverified. A separate confirmed blocker still determines the verdict.
- Cite the checklist section, exact PR number, and linked Linear ID for verified observations. Report the source and reason for gaps without presenting rejected evidence as verified.

### Trust boundaries

| Input boundary | Validation | Permitted readers |
| --- | --- | --- |
| Browser to Node | Serve UI and API from the same `127.0.0.1` origin. Require expected API `Host` and `Origin`, a per-launch session capability, and bounded JSON. Accept the question or supported action only. | Local browser session holding the capability |
| Config and filesystem to Node | Validate config and the policy schema. Use a fixed canonical checklist path and a fixture-only read-only filesystem root. Check effective confinement on Windows, including junction handling. | Local backend, with validated facts and citations available to the browser |
| GitHub and Linear to Node | Use fixed connector identities, destinations, allowlisted read operations, and exact argument bindings. Validate response size, types, scope, and linkage. Treat source text as untrusted. | Local backend, with validated facts and citations available to the browser |
| Model response to Node | Accept a supported view identifier only. Use a standard summary when classification fails. Keep the model turn tool-free. | Local backend, with the rendered view available to the browser |
| Credentials to runtime | Codex owns ChatGPT sign-in and refresh. Use a read-only demo-repo GitHub credential and a read-only Linear connection scoped to the test team. Keep secrets in the local credential store or connector runtime. | Codex and the connector processes that require them |

- Launch App Server with fixed executable arguments and no shell interpolation. Browser or source text cannot supply commands, paths, destinations, or tool arguments. Render labels as text and link only to validated citation destinations.
- Apply a timeout to every lookup and a deadline to the evaluation. Discard late replies. Return stable public reasons for timeout, unavailability, or unverifiable evidence. Keep raw errors, source prose, and secrets out of browser replies and model inputs.
- Verify Windows filesystem confinement with a fixture-only root and account for the reference server's documented limits under concurrent local directory changes. Linear team scoping still permits workspace-level data, so expose only the exact fixture issue operation through Node.

### Version checks for the terminal proof

- Pin the installed App Server and connector versions. Check App Server's generated schema for initialization, direct MCP calls, RPC replies, tool-free ephemeral turns, timeout or cancellation, and managed auth. Verify entitlement by completing a model turn. [Getting started](https://learn.chatgpt.com/docs/app-server#getting-started) · [Auth endpoints](https://learn.chatgpt.com/docs/app-server#auth-endpoints)
- Verify effective Codex per-server tool allowlists, startup behavior, and tool timeouts. Verify the filesystem package's Windows read-only and confinement behavior. [Codex MCP](https://learn.chatgpt.com/docs/extend/mcp?surface=cli) · [Filesystem MCP](https://github.com/modelcontextprotocol/servers/blob/main/src/filesystem/README.md)
- Verify GitHub read-only mode, minimum credential permissions, and candidate-head check fields and pagination. Verify Linear Streamable HTTP, read-only OAuth, test-team scope, and lookup fields for team, issue, workflow state, and assignee. Unsupported or unverifiable fields leave their gate unverified. [GitHub MCP](https://github.com/github/github-mcp-server) · [Linear MCP](https://linear.app/docs/mcp)
- Resolve version issues within the approved architecture. Surface any required change to the direct-RPC, read-only, or tool-free guarantees for design review before the UI slice.

## Slice 1 — Evidence contract and offline suite

- [x] 1. Create the Node/TypeScript scaffold, shared runtime evidence schemas, deterministic evaluator, fixture checklist, and offline tests with a fake App Server transport. Files: `WORK.md`, `.gitignore`, `package.json`, `package-lock.json`, `tsconfig.json`, `demo-docs/release-checklist.md`, `src/evidence.ts`, `src/evaluate.ts`, `test/evaluate.test.ts`, `test/fixtures/mcp-responses.json`. Verify: `npm run test:offline`.

The offline suite runs the production validation and verdict path without credentials, network, or a model. Assert Ready with all gates confirmed, Blocked with green CI and open Linear, and Blocked with a confirmed required check failure. Assert Unknown for pending and missing checks, wrong SHA or SHA drift, conflicting reruns, malformed policy or evidence, and unlinked or wrong-team issues. Test each connector's timeout and unavailability, a confirmed independent blocker with a source outage, and citation provenance. Verify that instruction-like source text cannot choose tools, sources, or verdicts.

## Slice 2 — Windows terminal proof and live smoke

- [ ] 2. Wire the App Server stdio client, validated release configuration, connector adapters, and terminal entry point. Add the opt-in live smoke command and document the verified Windows setup and version checks using sample resources. Files: `WORK.md`, `package.json`, `.gitignore`, `README.md`, `config/demo.example.json`, `src/config.ts`, `src/app-server.ts`, `src/connectors.ts`, `src/chat-intent.ts`, `src/report.ts`, `src/terminal.ts`, `test/smoke.ts`. Verify: `npm run verify:terminal`.

`verify:terminal` runs the offline suite and type check, then the opt-in live smoke. In Orca on Windows, the smoke verifies managed auth via a bounded model turn, direct reads through all three configured MCP servers, exact source bindings, and all three citations. The live sample has passing candidate-head CI and the open required issue. It must print Blocked. Keep connector credentials local and run only against sample data. The usual offline command remains independent of the live smoke.

## Slice 3 — Loopback chat UI

- [ ] 3. Serve one local React/TypeScript chat UI and its same-origin Node API. Reuse the terminal's evaluator, report, and chat intent selection. Files: `WORK.md`, `package.json`, `package-lock.json`, `tsconfig.json`, `README.md`, `index.html`, `vite.config.ts`, `src/server.ts`, `src/web/main.tsx`, `src/web/styles.css`, `test/chat.test.ts`. Verify: `npm run verify:ui`.

`verify:ui` runs the offline suite, type check, API/UI acceptance tests, and production build. Assert browser and terminal verdict and citation parity for identical fixtures, verified summary on chat timeout, stale reply rejection, wrong-origin and invalid-session rejection, and source text isolation. Check that the UI shows the candidate SHA, observation time, reasons, and exact citations when available.

## Log

- 2026-12-02 Slice 1 passed 37 offline tests and TypeScript checking. The fixture evaluator requests one bounded check page and treats incomplete pages as unverified. Slice 2 still needs to verify live reply shapes and tool capabilities.
