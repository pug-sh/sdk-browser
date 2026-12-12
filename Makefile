# pug-web developer tasks. Mirrors sdk-android / sdk-flutter proto vendoring: the
# published package carries generated code (src/gen), so consumers just `npm install`
# with no Buf Schema Registry entry in their .npmrc.

.PHONY: sync-protos protos typed-events check-codegen check-proto-pin proto-latest build lint knip typecheck test check ci test-tabs

# BSR module + pinned commit that proto/ is vendored from. The pin makes `make sync-protos`
# reproducible and makes taking newer upstream protos a deliberate, reviewable change:
# builds and CI never touch BSR (proto/ + src/gen are committed). To bump: run
# `make proto-latest` for the newest commit, set PROTO_COMMIT below, then
# `make sync-protos && make protos` and review + commit the diff.
PROTO_MODULE  := buf.build/pugsh/pug
PROTO_COMMIT  := 469145e8b75c4c4eab9c3632a609848c

# Re-vendor proto/ from the pinned BSR commit. `buf export` is a read-only download; --path is
# an allowlist and buf pulls in transitive imports (buf/validate, google WKTs) automatically,
# so backend-only trees (shared/**, dashboard/**, workers/**, and public/** apart from
# public/protocol/v1, where Hello and its version table live) and the unused common/v1
# filter/time protos are never synced. Add a --path when the SDK consumes a new package.
sync-protos:
	@command -v buf >/dev/null || { echo "buf CLI required: https://buf.build/docs/installation"; exit 1; }
	rm -rf proto
	buf export $(PROTO_MODULE):$(PROTO_COMMIT) --output proto \
	  --path sdk \
	  --path common/events/v1 \
	  --path common/v1/property_value.proto \
	  --path public/protocol/v1
	@echo "Synced SDK protos into proto/ at $(PROTO_COMMIT). Run 'make protos' to regenerate src/gen."

# Print the newest commit on the module's main branch, to update PROTO_COMMIT above.
proto-latest:
	@buf registry module commit resolve $(PROTO_MODULE):main

# Release gate: proves proto/ is exactly what the pinned BSR commit exports, i.e. that nothing is
# hand-patched ahead of the pin.
#
# Nothing else in the repo can detect that divergence. `make check-codegen` runs `make protos`
# against the *committed* mirror and diffs src/gen, so a hand-patched proto/ regenerates
# consistently and stays green: CI is structurally incapable of noticing. Only re-downloading from
# BSR and diffing can, which is why this is a separate target: it needs network access, so it runs
# at publish time rather than on every CI run.
check-proto-pin:
	@command -v buf >/dev/null || { echo "buf CLI required: https://buf.build/docs/installation"; exit 1; }
	@rm -rf .proto-pin-check
	@buf export $(PROTO_MODULE):$(PROTO_COMMIT) --output .proto-pin-check \
	  --path sdk \
	  --path common/events/v1 \
	  --path common/v1/property_value.proto \
	  --path public/protocol/v1
	@if diff -r -q proto .proto-pin-check >/dev/null 2>&1; then \
	  rm -rf .proto-pin-check; \
	  echo "proto/ matches $(PROTO_MODULE):$(PROTO_COMMIT); safe to release."; \
	else \
	  echo ""; \
	  echo "RELEASE BLOCKED: proto/ diverges from the pinned BSR commit $(PROTO_COMMIT)."; \
	  echo ""; \
	  diff -r proto .proto-pin-check || true; \
	  rm -rf .proto-pin-check; \
	  echo ""; \
	  echo "proto/ is hand-patched ahead of the pin. Merge the backend branch, then:"; \
	  echo "  make proto-latest             # newest commit on main"; \
	  echo "  \# update PROTO_COMMIT in the Makefile"; \
	  echo "  make sync-protos && make protos"; \
	  echo "and re-run this target until it is clean. Publishing now would ship generated code"; \
	  echo "for a wire contract the backend has not agreed to."; \
	  exit 1; \
	fi

# Regenerate committed protobuf-es TypeScript from the vendored proto/ mirror, then refresh
# what derives from it: Hello's minors (protocol.json, src/protocol.generated.ts) and the typed
# track() surface. proto/public stays out of src/gen: Hello speaks JSON, so it needs no message
# code. protoc-gen-es is a devDependency, resolved from node_modules/.bin.
protos:
	@command -v buf >/dev/null || { echo "buf CLI required: https://buf.build/docs/installation"; exit 1; }
	buf generate --exclude-path proto/public
	bun scripts/strip-validate-deps.mjs
	bun scripts/gen-protocol.mjs
	$(MAKE) typed-events

# Rebuild the well-known-event artifacts from the generated schemas: the type-only
# registry (src/well-known-events.generated.ts) and the human reference
# (WELL_KNOWN_EVENTS.md). Web analog of sdk-flutter's typed-track. The script introspects
# a throwaway compile of src/gen rather than the .ts source, so nothing here touches the
# Buf Schema Registry.
typed-events:
	bun --bun tsc -p tsconfig.gen.json
	bun scripts/gen-well-known-events.mjs
	rm -rf .codegen-tmp

# CI gate: committed codegen (src/gen, Hello's minors, typed events and the reference doc)
# must match a fresh generate. Depends on `protos` (not just `typed-events`) so a standalone
# `make check-codegen` also regenerates src/gen; otherwise src/gen drift passes unchecked
# here while the real GitHub CI (which diffs all paths) fails. buf.gen.yaml's clean:true
# means a stale src/gen would otherwise be silently overwritten with no drift reported.
check-codegen: protos
	@git diff --exit-code -- src/gen src/protocol.generated.ts protocol.json \
	  src/well-known-events.generated.ts WELL_KNOWN_EVENTS.md \
	  || { echo "codegen drift: run 'make protos' and commit"; exit 1; }

build:
	bun run build
lint:
	bun run lint
knip:
	bun run knip
typecheck:
	bun run typecheck
test:
	bun run test

check: lint knip typecheck test build

# The two-tab tests for the stored identify(): the CDN build in two real Chromium tabs of one origin,
# against a fake server (tabs/). Chromium comes from Playwright, pinned with it.
test-tabs: build
	cd tabs && npm install --no-audit --no-fund --loglevel=error && npx playwright install chromium && npx playwright test
# Strict CI target: regenerate protobufs from scratch, then run every check.
ci: protos check-codegen check
