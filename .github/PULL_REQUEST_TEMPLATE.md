## What changed

<!-- One paragraph. What the code does now that it did not do before. -->

## Why

<!-- The reason. A behaviour change without a reason gets reverted by the next person. -->

## Checks

- [ ] `npm run typecheck`
- [ ] `npm run styles`
- [ ] `npm test` (or `npm run test:changed` when the change is narrow)
- [ ] `npm run check` when the permission model, the desktop controller or packaging changed

## Notes for the reviewer

<!-- Anything the diff cannot show: a decision you made, an alternative you rejected, a
     follow-up you deliberately left out. -->

## Documentation

- [ ] The page under `docs/` for the subsystem this touches is updated
- [ ] A `CHANGELOG.md` entry under `## [Unreleased]` names the change and the reason
