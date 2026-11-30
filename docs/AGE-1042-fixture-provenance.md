# AGE-1042: provenance of tracked fixtures

The audit fixtures in `src/lib/audit/fixtures/` are tracked test inputs. `test-helpers.ts` reads `audit-full.json` and `audit-prod.json`; `decide.test.ts` reads `real-npm-graph.json`. The files themselves support those contents and uses, not a claim that they reflect current dependencies or a current audit.

`real-npm-graph.json` contains example package names and advisory identifiers. Its name alone does not establish when, where, or how it was captured. The capture date, command and source environment for all three files are ambiguous from the fixtures themselves. The craft rules require a captured tool sample to record its command and producing machine; these fixtures do not establish that provenance. No live system was consulted.
