# Vendored contracts

Copies of the event contracts from `isanomed-contracts` (`events/` and `schemas/common/`). The backend checks every event against them before recording it (`src/services/events.service.ts`).

Do not edit these files here. Change the contract in `isanomed-contracts`, then copy it over:

```
cp ../isanomed-contracts/events/*.schema.json ../isanomed-contracts/events/catalogue.json src/contracts/events/
cp ../isanomed-contracts/schemas/common/common.v1.schema.json src/contracts/common/
```

`src/tests/contracts-vendored.test.ts` fails when these copies differ from `isanomed-contracts`.
