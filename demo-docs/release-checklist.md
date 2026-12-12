# Demo release checklist

## Release gates

The demo release requires successful build and test checks on the candidate head
and resolution of the linked release blocker.

```release-policy
{
  "releaseId": "demo-release",
  "github": { "owner": "frostx9", "repo": "agentic-ai", "pullNumber": 1 },
  "requiredChecks": [
    { "name": "build", "producer": "github-actions" },
    { "name": "test", "producer": "github-actions" }
  ],
  "failureConclusions": ["failure", "timed_out", "cancelled"],
  "linear": { "teamId": "dc29f48e-f043-48e8-936a-b60cc327c059", "issueId": "ASY-35" },
  "openStates": ["Todo", "In Progress"],
  "resolvedStates": ["Done"]
}
```
