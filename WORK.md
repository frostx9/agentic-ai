# Release Readiness Assistant

Status: building
Branch: `release-readiness/slice-3` (based on Slice 2)
Execution: sliced

## Why

The demo release policy, CI results, and blocker status live in three sources.
A learner needs one traceable answer that distinguishes a release blocker from evidence that is still pending or unavailable.

## Approved design

### Scope and outcome

- Build a single-user local React/TypeScript chat UI and Node backend in the Windows Orca workspace. The terminal proof comes before the UI.
- Use one local Codex App Server with Codex-managed ChatGPT sign-in. Defer model-based view selection until a supported tool-free turn is available.
- Use three read-only MCP integrations for one configured release. Filesystem supplies `demo-docs/release-checklist.md`, GitHub supplies a single demo PR and its checks, and Linear supplies one required issue from a test team, including status and owner.
- Use sample fixtures throughout, including the live smoke test. The example uses checklist section `Release gates`, `frostx9/agentic-ai` PR `#1`, and issue `ASY-35`.
- Dashboard, hosted access, source writes, RAG, long-term memory, scheduled automation, and multiple agents are later scope.

### Evidence flow and ownership

1. Validate local configuration at startup. Pin the release ID, canonical checklist path, exact source identities, connector endpoints and tool allowlists. Keep credentials outside the app configuration.
2. Use fixed App Server RPC operations over child-process stdio. Read the checklist first. Strictly parse the structured policy under its named section. It declares the release ID, repo and PR, required check identities and producers, and exact required Linear team and issue. Match it against the configured scope. Missing, malformed, or mismatched policy yields Unknown before remote lookups.
3. Fetch GitHub PR/check evidence and Linear issue evidence independently after validating policy. Node consumes direct MCP replies, validates typed fields and source identity, and discards source prose. The checklist establishes the PR-to-issue link. Validate the returned Linear issue and team against that mapping.
4. Node computes one immutable evaluation record from that run's observations. Include observation time, policy digest or version, candidate SHA when available, gate outcomes, reason codes, verdict, and validated citations. The terminal and browser use this same record. Runs use fresh evidence, allow one evaluation at a time, and discard late replies by request ID. GitHub and Linear observations are independent snapshots.
5. The browser offers a direct Check readiness action and chat views for summary, blockers, and checks. Use deterministic view selection and fall back to the standard summary for unsupported requests. Node renders every factual statement and citation from the record. Keep the UI history in memory.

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
| Credentials to runtime | Codex owns ChatGPT sign-in and refresh. Use public read-only GitHub lookups and a read-only Linear connection scoped to the test team. Keep secrets in the local credential store or connector runtime. | Codex and the connector processes that require them |

- Launch App Server with fixed executable arguments and no shell interpolation. Browser or source text cannot supply commands, paths, destinations, or tool arguments. Render labels as text and link only to validated citation destinations.
- Apply a timeout to every lookup and a deadline to the evaluation. Discard late replies. Return stable public reasons for timeout, unavailability, or unverifiable evidence. Keep raw errors, source prose, and secrets out of browser replies and model inputs.
- Verify Windows filesystem confinement with a fixture-only root and account for the reference server's documented limits under concurrent local directory changes. Linear team scoping still permits workspace-level data, so expose only the exact fixture issue operation through Node.

### Version checks for the terminal proof

- Pin the installed App Server and connector versions. Check App Server's generated schema for initialization, direct MCP calls, RPC replies, timeouts or cancellation, and managed auth. Verify managed sign-in through `account/read`. [Getting started](https://learn.chatgpt.com/docs/app-server#getting-started) · [Auth endpoints](https://learn.chatgpt.com/docs/app-server#auth-endpoints)
- Verify effective Codex per-server tool allowlists, startup behavior, and tool timeouts. Verify the filesystem package's Windows read-only and confinement behavior. [Codex MCP](https://learn.chatgpt.com/docs/extend/mcp?surface=cli) · [Filesystem MCP](https://github.com/modelcontextprotocol/servers/blob/main/src/filesystem/README.md)
- Use the approved local GitHub MCP adapter for public REST reads scoped to the configured PR and its observed candidate head. Verify check SHA, producer, and pagination. Verify Linear Streamable HTTP, read-only OAuth, test-team scope, and lookup fields for team, issue, workflow state, and assignee. Unsupported or unverifiable fields leave their gate unverified. [GitHub Checks REST API](https://docs.github.com/en/rest/checks/runs#list-check-runs-for-a-git-reference) · [Linear MCP](https://linear.app/docs/mcp)
- Resolve version issues within the approved architecture. A future model integration needs a verified tool-free contract before sending a question to the model.

## Slice 1 — Evidence contract and offline suite

- [x] 1. Create the Node/TypeScript scaffold, shared runtime evidence schemas, deterministic evaluator, fixture checklist, and offline tests with a fake App Server transport. Files: `WORK.md`, `.gitignore`, `package.json`, `package-lock.json`, `tsconfig.json`, `demo-docs/release-checklist.md`, `src/evidence.ts`, `src/evaluate.ts`, `test/evaluate.test.ts`, `test/fixtures/mcp-responses.json`. Verify: `npm run test:offline`.

The offline suite runs the production validation and verdict path without credentials, network, or a model. Assert Ready with all gates confirmed, Blocked with green CI and open Linear, and Blocked with a confirmed required check failure. Assert Unknown for pending and missing checks, wrong SHA or SHA drift, conflicting reruns, malformed policy or evidence, and unlinked or wrong-team issues. Test each connector's timeout and unavailability, a confirmed independent blocker with a source outage, and citation provenance. Verify that instruction-like source text cannot choose tools, sources, or verdicts.

## Slice 2 — Windows terminal proof and live smoke

- [x] 2. Wire the App Server stdio client, validated release configuration, connector adapters, and terminal entry point. Add the opt-in live smoke command and document the verified Windows setup and version checks using sample resources. Files: `WORK.md`, `package.json`, `package-lock.json`, `.gitignore`, `README.md`, `config/demo.example.json`, `demo-docs/release-checklist.md`, `src/config.ts`, `src/app-server.ts`, `src/connectors.ts`, `src/evaluate.ts`, `src/evidence.ts`, `src/github-mcp.ts`, `src/report.ts`, `src/terminal.ts`, `test/evaluate.test.ts`, `test/fixtures/mcp-responses.json`, `test/github-mcp.test.ts`, `test/smoke.ts`, `test/terminal.test.ts`. Verify: `npm run verify:terminal` for the offline suite and type check, then `npm run smoke:live` for full acceptance.

The opt-in smoke verifies managed ChatGPT sign-in via `account/read`, direct reads through all three MCP servers, exact source bindings, and all three citations on Windows. It passes when every required check has passed on the verified candidate head, the exact linked Linear issue is open with a verified owner field, and the verdict is Blocked. The test uses sample data and local credentials. The offline command remains independent of the live smoke.

## Slice 3 — Loopback chat UI

- [x] 3. Serve one local React/TypeScript chat UI and its same-origin Node API. Reuse the terminal's evaluator and report, and use deterministic view selection. Files: `WORK.md`, `.gitignore`, `package.json`, `package-lock.json`, `tsconfig.json`, `README.md`, `index.html`, `vite.config.ts`, `src/chat.ts`, `src/report.ts`, `src/server.ts`, `src/terminal.ts`, `src/web/main.tsx`, `src/web/styles.css`, `test/chat.test.ts`. Verify: `npm run verify:ui`.

`verify:ui` runs the offline suite, type check, API/UI acceptance tests, and production build. Assert browser and terminal verdict and citation parity for identical fixtures, a standard summary for unsupported requests, stale reply rejection, wrong-origin and invalid-session rejection, and source text isolation. Check that the UI shows the candidate SHA, observation time, reasons, and exact citations when available.

## Log

- 2026-12-02 Slice 1 passed 37 offline tests and TypeScript checking. The fixture evaluator requests one bounded check page and treats incomplete pages as unverified. Slice 2 still needs to verify live reply shapes and tool capabilities.
- 2026-12-02 Slice 2 passed 46 offline tests and TypeScript checking. The direct filesystem proof passed on Windows with Codex 0.173.0 and filesystem MCP 2.4.1 on Node.js 24, including rejection of a synthetic path outside the fixture root. The full smoke stopped at the required scoped GitHub credential. The Codex schema has no verified tool-free turn binding, and the official GitHub MCP check response omits the required SHA and producer fields.
- 2026-12-12 The approved local GitHub MCP adapter verified both checks on candidate `c574135` through public REST. The live smoke verified all three sources, managed sign-in, and the Blocked verdict, then stopped at the tool-free model turn requirement. The offline suite passed 52 tests and TypeScript checking.
- 2026-12-12 Approved deferral of model-based view selection. Slice 2 passed 52 offline tests, TypeScript checking, and the live three-connector smoke. The smoke exited zero after reporting Blocked on candidate `c574135` with both checks passing and `ASY-35` open.
- 2026-12-12 Slice 3 passed the 52 offline tests, TypeScript checking, production build, and four API/browser tests. The live terminal smoke and Windows Edge loopback chat both showed Blocked with passing candidate CI and `ASY-35` open.
