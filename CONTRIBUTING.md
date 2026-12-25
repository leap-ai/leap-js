# Contributing to `@leap-ai/sdk`

The TypeScript types in `src/generated/schema.d.ts` are generated from Leap's OpenAPI 3.1 specification (`openapi/openapi.json` from `https://www.tryleap.ai/docs/openapi.json`).

## Updating from a new OpenAPI spec

```sh
npm run generate -- --fetch
npm run check
```

Do not hand-edit `src/generated/schema.d.ts`. Every pull request must pass `npm run check` (`check:drift`, `typecheck`, `build`, and `test`).
