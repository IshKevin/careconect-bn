# Triage rules engine (vendored)

`engine.ts` is a copy of `isanomed-triage/generated/typescript/engine.ts`, the triage rules engine the
server and the mobile app share (project plan section 7.3). **Do not edit it here.** Change the engine
in `isanomed-triage`, run its `npm run build`, then copy it again from the folder that holds both repos:

```sh
cp isanomed-triage/generated/typescript/engine.ts careconect-bn/src/triage/engine.ts
```

`src/services/rules-engine.service.ts` wraps it: it loads and checks rule files from
`isanomed-clinical` and keeps the API the rest of the backend uses.

`src/tests/triage-engine.test.ts` fails when the copy differs from `isanomed-triage`. It is skipped,
with a message, when that repo is not checked out next to this one; `TRIAGE_REPO_DIR` overrides the path.
