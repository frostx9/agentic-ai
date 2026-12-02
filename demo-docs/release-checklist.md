# Demo release checklist

## Release gates

The demo release requires successful build and test checks on the candidate head
and resolution of the linked release blocker.

```release-policy
{
  "releaseId": "demo-release",
  "github": { "owner": "demo-org", "repo": "readiness-demo", "pullNumber": 42 },
  "requiredChecks": [
    { "name": "build", "producer": "github-actions" },
    { "name": "test", "producer": "github-actions" }
  ],
  "failureConclusions": ["failure", "timed_out", "cancelled"],
  "linear": { "teamId": "demo-team", "issueId": "DEMO-17" },
  "openStates": ["Todo", "In Progress"],
  "resolvedStates": ["Done"]
}
```
