.PHONY: runtime-check install lint build dev test-runtime smoke

runtime-check:
	node scripts/check-runtime.mjs

install: runtime-check
	node scripts/check-install-policy.mjs
	npm --ignore-scripts=false --strict-allow-scripts=true --dangerously-allow-all-scripts=false --workspaces=false ci

lint build dev: runtime-check
	npm run $@

test-runtime:
	node --test scripts/*.test.mjs

smoke: test-runtime lint build
