## Description

In a few sentences: what did you change, and why?

## Type of Change

- [ ] Bug fix (fixes a problem without breaking anything)
- [ ] New feature (adds something without breaking anything)
- [ ] Breaking change (a fix or feature that changes how something already works)
- [ ] Documentation update

## Testing

- [ ] I added or updated tests
- [ ] All tests pass (`npm test`)
- [ ] Linting passes (`npm run lint`)
- [ ] I tried it against a PagerDuty test service, if this changes what the plugin sends or how it reads a response

## Checklist

- [ ] The code follows the existing style
- [ ] I reviewed the code myself
- [ ] I added comments where the logic is complex
- [ ] I updated the docs that describe this
- [ ] I rebuilt `dist/` and committed it (`npm run build`). CI fails if it doesn't match `src/`
- [ ] Accessories keep their identity, or I explained below what happens to them (if an identity changes, HomeKit creates the accessory again, and it loses its room and automations)
- [ ] The signal store interface didn't change (`src/signals/schema.ts`, the store path or the rules in `docs/SIGNALS.md`), or the change follows [Signal store interface](../DEVELOPMENT.md#signal-store-interface), and a breaking one has a new interface identifier
- [ ] The PR title is a Conventional Commit (release-please writes CHANGELOG.md, so I didn't edit it by hand)

## Related Issues

Closes #

## Additional Notes

Anything else a reviewer should know.
