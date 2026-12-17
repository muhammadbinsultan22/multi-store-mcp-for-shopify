# Contributing

Thanks for helping. Small, focused pull requests are easiest to review.

1. Fork, then `npm install`.
2. `python build.py` once, so the schema check can run.
3. Make the change. If it touches a tool, a guard or a policy rule, add a test to `test.mjs`.
4. `npm test` must pass (unit tests plus the schema check).
5. Open a pull request saying what changed and why.

Rules of the road:

- **Never weaken a guard without a test showing the case is safe.** Reads must never write; a broken policy must lock the agent out; missing switches mean off.
- **No secrets** in code, tests, examples or issues. Use placeholders like `store-a.myshopify.com|shpat_xxx`.
- **Shopify's errors pass through unchanged.** Do not rewrite them into custom messages.
- New shortcut tools must build their GraphQL in code and go through `checkMutation` / `checkReadOnly`, like the existing ones, and get a schema check in `check-fixed.mjs`.

Found a security problem? Please report it privately: see [docs/SECURITY.md](docs/SECURITY.md).
