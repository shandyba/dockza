# Contributing to dockza

Thanks for taking the time to help out. The project is small and the surface area is intentionally narrow — issues and PRs of any size are welcome.

## Getting set up

```bash
git clone https://github.com/shandyba/dockza.git
cd dockza
npm install
npm run dev
```

You'll need a running Docker daemon to exercise changes against real containers, images, and volumes. A few stacks running via `docker compose up` give the Stacks view something interesting to render.

## Project layout

```
src/
  cli.ts                  Entry point. Boots App, owns the only process.exit().
  theme.ts                Color palette (C) + tag helpers (t.purple(...), etc.).
  docker/                 Dockerode wrappers. Pure transformations live alongside. cascade.ts removes
                          what a deletion takes, in the order the daemon allows. disk.ts reads
                          `/system/df` and clears the build cache.
  models/docker.ts        Shared types: ContainerInfo, ImageInfo, VolumeInfo, ...
  models/nav.ts           Navigation types: ViewId, ResourceRef, Location (a screen to go back to).
  utils/                  Pure helpers: format, stats, status, stacks, term-caps, env-vars,
                          viewport, clipboard (strategy selection + an injectable spawn),
                          mounts, ports, compose (labels), list-cells (`● name +N` summaries),
                          nav-history (back / forward), marks (rows marked on a list), deletion
                          (what a deletion takes along, and what stops it), disk-usage (what a set
                          of objects frees), cleanup (each object's group, and what a pick removes),
                          cleanup-tree (the Cleanup view's rows), and the joins App applies across
                          listings: container-images (the listed image each container runs),
                          volume-users, image-users, network-users, outdated, orphans,
                          container-links, provenance.
  ui/                     neo-blessed widgets.
    app.ts                Screen, polling loop, global keys; wires the tabs to the router.
    router.ts             Every navigation (views, panels, links, back / forward) and its history.
    view-tab.ts           The ViewTab contract each view implements, and TabNav, how it navigates.
    widgets.ts            Shared factories + Dims interface.
    resource-list-tab.ts  Shared base for the simple list views: marks, delete, clean-up (`D`) and
                          an optional detail panel, given a delete policy.
    action-runner.ts      The one way a tab asks about a mutation, runs it and reports on it.
    delete-dialogs.ts     What `d` comes to for every kind of object: a dialog, or why there is none.
    bulk-actions.ts       Deleting rows one after another, and the `D` dialog by kind.
    mark-keys.ts          Space, `a` and Esc on a list, its gutter and its `N marked`.
    top-bar.ts            One-row header (socket, version, counters, stats).
    footer.ts             One-row context-aware key hints + last-refresh ticker.
    side-rail.ts          28-col left rail: views, live stacks, then Cleanup in its own section. Tab walks its rows.
    help-overlay.ts       Help modal toggled with `h`.
    copy-menu.ts          `y` "Copy to clipboard" popup, shared by any view that offers copies.
    detail/               DetailPanel (the scrollable panel every detail view lives in), the
                          PanelSection contract, RefSection (a section listing references), the
                          RELATED spec, and the shared "copy all names" option.
    stacks/               Stacks view + stack tree + stack detail (+ its SERVICES / VOLUMES /
                          NETWORKS specs).
    containers/           Containers tab, detail panel (+ its RELATED rows and PORTS / NETWORKS /
                          MOUNTS / DEPENDS ON specs, and the ENV section), log viewer, confirm dialog.
    images/               Images tab + image detail (+ its USED BY spec).
    volumes/              Volumes tab + volume detail (+ its RELATED rows and USED BY spec).
    networks/             Networks tab + network detail (+ its RELATED rows and USED BY spec).
    cleanup/              Cleanup tab + how a row of its tree reads.
tests/                    Vitest tests parallel to src/. Pure logic only.
```

Imports use TypeScript path aliases (`@docker/*`, `@ui/*`, `@utils/*`, `@models/*`, `@theme`) configured in `tsconfig.json` and rewritten to relative paths at build time by `tsc-alias`. Prefer the alias over deep `../../` paths.

## Coding conventions

- **TypeScript strict** mode. Avoid `any` outside the dockerode-narrowing edge — when you do need it, add `// eslint-disable-next-line @typescript-eslint/no-explicit-any` with a comment explaining why.
- **One primary export per file**, named (not default). No `index.ts` barrels.
- **File names**: `kebab-case.ts` (e.g. `container-list.ts`, `status-bar.ts`).
- **Async** functions wrap their bodies in `try` / `catch` and rethrow with a human-readable message — never swallow errors silently.
- **`process.exit()`** is only allowed in `src/cli.ts`. Inside widgets, signal shutdown through events.
- **`screen.render()`** is the caller's responsibility, not the widget's — except inside the widget's own key handler responding to user input.
- **Colors** always come from `src/theme.ts` (the `C` object or `t.<color>` helpers). Never hardcode hex tags inline.
- **Status-driven coloring** for containers goes through `src/utils/status.ts` (`statusDot`, `statusLabel`, `colorByStatus`, `isActive`, `cpuColor`, `memColor`, `formatCpuCell`, `formatMemCell`).
- **Shared widget factories** in `src/ui/widgets.ts` (`createListWidget`, `createHeaderBar`, `createCenteredMessage`, `listSelected`) — use them instead of re-rolling `blessed.list` config.
- **Key handlers** registered with `screen.key()` when a widget is shown **must** be removed with `screen.removeKey()` when it hides — otherwise they leak across views.
- **Popups that own the keyboard** set `screen.grabKeys` while open and take keys on their own element (see `copy-menu.ts`, `help-overlay.ts`). That mutes every `screen.key` handler underneath — a tab's `k` (kill) can't fire behind the popup — without each tab having to guard against it.
- **Two `screen.key` handlers on one key don't stack safely.** blessed's emitter walks the live listener list, so a handler that removes itself (every `hide()` does) makes the next handler for that key get skipped. That is how Esc once closed the detail panel under the help overlay and left the help up. Give overlays the keyboard instead (above).
- **`hide()` is safe to call twice.** blessed's `removeListener` deletes a key's *only* listener whichever handler it is given, so a stray `screen.removeKey('k', …)` from a widget that isn't even open takes away the tab's `k` (kill). Every `hide()` returns early when not visible, and a tab's `show()` / `hide()` guard on whether it is active (a second `show()` would bind every key twice).
- **Navigation goes through the router.** A tab never opens or closes a panel on the user's say-so itself: it calls the `TabNav` App injects (`nav.open(panel)`, `nav.open(null)`, `nav.follow(ref)`), and the router records the step, then calls the tab's `restore(location)`. That is what makes back / forward work for every screen, current and future. Panels emit `close-request` on Esc rather than hiding themselves. The one exception: a poll that finds a panel's subject gone closes it directly — the user didn't take that step, so it isn't one.
- **The footer is pulled, not pushed.** A tab answers `footerContext()` from its own state and emits a bare `context` event when that may have changed; App only listens to the active tab.
- **Footer hints over a panel come from the focused section.** A `PanelSection` may answer `footerHints()`; `RefSection` derives them from its spec (`↵ <follow>` only when a row leads somewhere), and a detail passes them up through `focusedHints()`. A named `FooterContext` is only for what has no section focused — a list, or a panel's base (`detail`, `image-detail`, …). Don't add a context per section: they differ only in what `Enter` does.
- **New detail views build on `DetailPanel`** (`src/ui/detail/`). A list of references to other objects is a `RefSection` given a spec, as data: a row's cells, where `Enter` takes it, what `y` copies. A reference the subject has exactly one of (its image, its stack) is a row in its RELATED section instead (`relatedRows`, rows built by the detail), so `Tab` reaches all of them in one stop. That keeps links looking and behaving the same everywhere.
- **Joins happen in App, before data reaches a tab.** Who uses an image, volume or network, which containers are outdated, orphans, links between containers: each is a pure function in `src/utils/` that App applies to its listings, so a tab only ever renders what it is given.
- **Untrusted text** (env values, names, docker errors) goes into tagged content through `displaySafe` / `oneLine` and `escapeTags` from `src/utils/format.ts`, so it can neither inject terminal sequences nor be read as blessed tags. Measure and pad before escaping.
- **Tabs never fetch.** `src/ui/app.ts` is the only module that imports `list*` from `@docker/*`; it owns every listing and pushes results in through `setData`, and every listing joined through `setWorld`. Mutations go through the `RunMutation` callback App injects into each tab, which invalidates in-flight polls (via `runWithGates` in `src/utils/refresh-gate.ts`) and refetches — otherwise a poll that straddles the mutation writes its pre-mutation snapshot back over the result. `grep -rn "listContainers\|listImages\|listVolumes\|listNetworks\|readDiskUsage\|readImageLayers" src/ui` must match only `app.ts`.

## Deleting things

Every view deletes the same way, and whatever cleans up in bulk builds on the same rules. They come from what the daemon actually does, which is not always what you'd guess.

- **Every delete is a dialog builder in `delete-dialogs.ts`, run by `ActionRunner`.** A builder is pure up to its choices' `run`, and returns a dialog or `{ blocked }`. No tab has its own confirm path or its own way to run a mutation.
- **"In use" counts stopped containers, and the client has to enforce it.** The daemon refuses to delete a volume any container mounts, but it lets a network go with a stopped container attached (that container then fails to start), and lets a container go while another runs with `--network container:` in it (that one fails on its next restart). `blockedReason` and `settleRemoval` are what stop those. A container hidden from the listing counts too: `hiddenOnNetworks` keeps its network out of `leftovers`, and a network's `never` says why it can't go. Where a hidden container holds an image or a volume, the daemon's refusal protects it.
- **Images and volumes never get `force`.** By ID, `force` deletes an image from under a stopped container. To remove a whole image, untag all but one by name, then delete by ID (`imageRemovalSteps`): the daemon's refusal is then what protects a container created since the last poll. A container's `force` applies only to the container going, and only `removeAll`'s `stop` list gets it: see the next point.
- **A poll's "stopped" may be stale, so only what a dialog said it stops is forced.** Every other removal gets `force: false`, so one started since is refused, not killed. A refusal is a normal outcome: once a container has failed to go, `removeAll` skips networks and images (the daemon doesn't protect a network from a stopped user, and `removeImageRefs` takes tags by name before the ID is refused). Volumes still run, because the daemon refuses those itself.
- **Things go along only through `leftovers`.** A resource goes only if every user, stopped ones included, is going. An image with several tags loses only the tags its containers were created from. Built-in networks never go. Named volumes go only on a pick whose line names them.
- **`also` comes from `alsoFor`,** never by hand, so a cascade reads every listing it changed.
- **Dialog keys mean one thing.** `y` is the safest pick and picking is the confirmation; `v` adds volumes, `i` images, `a` everything, `c` takes stopped containers along, digits pick an image's other tags. `D` kinds: `d` dangling, `o` orphaned, `u` unused. Reuse a letter only for what it already means.
- **A key that is offered is never silent.** It opens a dialog or says `Cannot delete <name>: <reason>` in the footer, and an `[d]` in a panel greys out only where no dialog would open.
- **Marks live on the list; a panel is about its one subject.** `d` over a panel ignores them, and `D` is ignored there. Marks are by key, so they survive polls, filters and view switches. A row that is blocked or fails to go stays marked. `bindMarkKeys` runs before the list's `FilterBar`, so Esc clears the filter first and the marks second.

### Reclaiming disk

The Cleanup view is another route to the same machinery: same keys, a dialog builder (`reclaimDialog`), `ActionRunner`. Its figures promise what really gets freed, which takes more than the daemon says:

- **Every figure comes from `reclaim`,** a row's, a kind's, a group's and the running total alike, so they can't disagree. Never show the daemon's `Reclaimable`: it is the sum of unique bytes of unused images, so it leaves out layers shared only among them. `freedImages` works from sets of layers instead.
- **Shared layers are estimates, and read as such.** The daemon gives no layer sizes. `RootFS.Layers` and non-zero `/history` sizes line up for most images, scaled to the image's `SharedSize`. An image that doesn't line up adds nothing, and a layer counts only once every image holding it is going, those in use included. Until every image is read, no shared bytes count. Errors must run low.
- **A built image frees little while the build cache holds its layers.** `LayersSize` drops; the disk doesn't. Without the cache selected, a built image counts `max(0, B − held)`, and the rest is `upTo`. A run reads back through `usedBytes`, which doesn't fall when bytes merely move into the cache.
- **Images go before the build cache.** A record with `Shared` can't be pruned until its image is gone, and then it can.
- **`pruneBuildCache` is the only prune dockza calls.** Object prunes delete whatever qualifies when they run, including things created since the screen was drawn, so they can't honour a selection. `filters.id` on `/build/prune` is not a selector: with `all` it takes the whole unshared cache, so the cache goes whole, as one row. It goes through the modem, because dockerode's `pruneBuilder` drops its options.
- **Classify from `/system/df` as well as the listing.** Docker Desktop hides its extensions' containers from `/containers/json`; df counts them, mounts and all. What they use is In use (`hiddenContainers`); the networks they're on aren't listed at all (`hiddenOnNetworks`).
- **Nothing is forced, and nothing is stopped.** The rule for a stale "stopped" under [Deleting things](#deleting-things) holds with no `stop` list at all: every container gets `force: false`. Rows that needed it gone are skipped, each with why. `rm -v` is never used here: volumes are named explicitly.
- **A failure stays on its row.** Footer messages expire, so `failures` holds the reason until the row's mark changes or the next run.
- **App owns all of it.** df has its own `diskGate` on the 10 s tick. A failed read keeps the last good one and says so; with none yet, the view gives the reason in place of its rows. Both go on trying on the tick. Layers are read once per image, and only from the first time the view opens. Cleanup's `RunMutation` waits for df, and for every gate, since a clean-up can touch every listing. Any other mutation that reads the containers again reads df too, without waiting: until it lands, a container just removed would still look hidden and hold on to what it used.

## Tests

Vitest, with `tests/` mirroring `src/`. We test:

- Pure functions (`format`, `stats`, `status`, `stacks`, `term-caps`, `env-vars`, `viewport`, `mounts`, `ports`, `compose`, `list-cells`, `nav-history`, `marks`, `deletion`, `disk-usage`, `cleanup`, `cleanup-tree`, `refresh-gate`), and the joins (`volume-users`, `image-users`, `network-users`, `outdated`, `orphans`, `container-links`, `provenance`).
- `clipboard`, with the platform, environment and `spawn` injected, so every platform's strategy runs on any CI host.
- `env-section` and `ref-section` (the detail panel's sections), which are blessed-free.
- The `router`, against fake tabs: history steps, snapshots, inert states, targets that have gone.
- `delete-dialogs`, `bulk-actions` and `cascade`, with the docker layer mocked: which keys each object offers, what each pick takes, in what order, and what a failure leaves. `pruneBuildCache` too, since what dockerode would send isn't what it was asked.
- Pure transformations from dockerode payloads (`toContainerInfo`, `toContainerStats`, `toImageInfo`, `toImageInspect`, `toHistorySizes`, `toVolumeInfo`, `toNetworkInfo`, `toDiskUsage`).

We intentionally **do not** test blessed widgets (they need a real terminal) or thin try/catch shells around dockerode IO (testing them tests the mock). When you add a new pure utility, add tests next to it.

The one deliberate exception is `tests/ui/resource-list-tab.test.ts`: the stale-poll regression it guards lives in the seam between a tab and App's poller, so it has to drive a real tab. It builds the screen with injected `PassThrough` streams (`isTTY`, explicit `columns`/`rows`, stubbed `setRawMode`) — under a pipe blessed reports 1×1 and layout-dependent code degenerates. Keep new widget tests to that bar: only when the behaviour cannot be reached from a pure unit. `tests/ui/container-detail.test.ts` meets it too. It covers the copy menu holding the keyboard while a tab's screen keys stay registered, and blessed's own wrapping of the panel's lines. So do `tests/ui/containers-tab-nav.test.ts` and the detail tests (`volume-detail`, `image-detail`, `network-detail`, `stack-detail`, `log-viewer-nav`): a tab's screen-level `Enter` and its open panel's own `Enter` meet in blessed's key routing (screen first, then the focused box), and the stray-`hide()` hazard above lives in blessed's emitter. `tests/ui/list-rows.test.ts` guards blessed's own wrapping: a list row as wide as its item, with a space near its end, wraps onto a line the one-row item never shows. `tests/ui/filter.test.ts` drives the filter on real tabs: while it is typed, the input holds the keyboard (`grabKeys`), so a view's `d` or `q` must land in the query, and the arrow keys must still reach the list. `tests/ui/marks.test.ts`, `tests/ui/stack-actions.test.ts` and `tests/ui/cleanup-tab.test.ts` drive the delete keys: Space and `a` on the list, one Esc shared with the filter, `d` and `D` on the screen under a dialog or panel that owns the keyboard, a stack header against its services under the filter, and a followed row coming back with its marks. All of them share the headless screen in `tests/ui/headless.ts`, whose `press()` sends raw bytes through blessed's real key parser (`screen.emit('key …')` would bypass `grabKeys` and the parser).

```bash
npm test               # one-shot
npm run test:watch     # while iterating
npm run test:coverage  # writes ./coverage/index.html
```

Coverage thresholds are enforced in CI (see `vitest.config.mts`). Bump them as you raise the floor — don't lower them to make a red build green.

## Pre-PR checklist

These are exactly what CI runs. If they pass locally they pass in CI:

```bash
npm run lint
npm run format:check
npm test
npm run build
```

`format:check` fails on style drift — run `npm run format` to auto-fix.

## Submitting a pull request

1. Fork and create a feature branch off `main`.
2. Keep the diff focused — one logical change per PR. If your branch grows tendrils, split it.
3. **Don't edit [`CHANGELOG.md`](./CHANGELOG.md).** Release notes are written at release time from the full diff since the last tag (see [Releasing](#releasing)), and `[Unreleased]` is rewritten wholesale each time — so a hand-written entry there would be discarded. Instead, describe the user-visible impact in your PR description; that is what the release notes are drawn from.
4. If the change adds a new dependency, explain why in the PR description — we keep the dep tree small on purpose.
5. Open the PR. Describe **what** changed and **why** (the code shows the what; the why is what reviewers need).
6. CI must be green before merge.

## Commit messages

No strict convention enforced, but short imperative subjects help (`fix log-viewer race on close`, `add isConfirmOpen to ImagesTab`, `remove deprecated heartbeat scaffolding`). Reference issues with `Fixes #N` where applicable.

## Releasing

Maintainer-only. `CHANGELOG.md` is the single source of truth: the npm release, the GitHub Release page and any future site listing are all derived from it, so nothing ships without notes.

**1. Write the notes.** Rewrite the `[Unreleased]` section from everything since the last release tag — its commits, plus whatever is staged on top of them — following the house style below:

```bash
git log --format='%h %s' "$(git describe --tags --abbrev=0)..HEAD"
git diff --cached "$(git describe --tags --abbrev=0)" -- . ':!package-lock.json' ':!coverage' ':!dist'
```

**2. Promote:**

```bash
npm run release                 # asks major / minor / patch (default) / custom; dates the
                                # section, rewrites link refs, bumps both manifests
```

This is the one place a version is chosen. It can also be given up front — `npm run release minor`, `npm run release 0.3.0-rc.1`.

**3. Commit, tag, push:**

```bash
npm run release-git             # commits staged work, then [Release] v<version>; tags; pushes
```

It reads the version back out of `package.json`, shows what it is about to do, asks once, and then:

- **Commits whatever is staged, on its own, first.** Work you already committed needs nothing; work you staged and released straight away still gets its own commit rather than vanishing into the release one. `CHANGELOG.md` and the version bump are held out of it even when staged. The message is yours: `-m`, your editor, or a proposal from a draft command (below) that you accept or edit at the prompt.
- **Commits `[Release] v<version>`** with `CHANGELOG.md`, `package.json` and `package-lock.json` and nothing else. Unstaged changes to other files stay unstaged and are listed — the notes were not written from them, so they are not in the release.
- **Tags `v<version>` and runs `git push --atomic origin main v<version>`**, so the tag cannot reach GitHub without the commit it points at.

It refuses to start off `main`, behind `origin/main`, or before `npm run release` has bumped the version, and writes nothing if you decline. Rerun it after a failed push, or after `--no-push`, and it only pushes. Its own flags go after `--`, which npm otherwise keeps for itself: `npm run release-git -- --yes` (no question), `-- --no-push`, `-- -m "[Fix] ..."` (your message instead of a draft).

To have that first message proposed rather than typed, point `git config release.draftCommand` at a command of your own. It is optional and local to your clone; the contract it is run under is at the top of `scripts/release-git.mjs`.

By hand, the same step is the old two lines — which put anything staged into the release commit:

```bash
git commit -am "[Release] v0.2.4"
git tag v0.2.4 && git push origin main v0.2.4
```

Push both refs explicitly. `git push --follow-tags` pushes *annotated* tags only, and these are lightweight — it skips them and still exits 0, so the release silently never starts.

CI then verifies the tag matches `package.json`, verifies `CHANGELOG.md` has a non-empty section for that version, publishes to npm, and creates the GitHub Release using that section as the body.

**`[Unreleased]` is derived, not accumulated.** It is rewritten wholesale from `<latest tag>..HEAD` each time rather than appended to, which is why it cannot drift out of date the way it did at 0.2.2 and 0.2.3 — both of which shipped to npm with no changelog entry at all. Rewrite it whenever you want to see what is pending.

**If the gate fails**, the tag already exists but nothing was published. Delete it, fix the changelog, re-tag:

```bash
git tag -d v0.2.4 && git push --delete origin v0.2.4
```

Useful directly:

```bash
npm run release --dry-run         # preview the promotion, write nothing
npm run release-git -- --no-push  # commit and tag, push later
npm run changelog 0.2.3           # print one section (what CI gates on)
```

### House style for changelog entries

Group by [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) category — `Fixed`, `Security`, `Changed`, `Added`, `Removed`, `Deprecated` — omitting any that are empty. Each entry opens in bold with the user-visible symptom, then gives the cause and the fix.

**Keep entries short.** One sentence is the default. Two when cause and fix both need saying, three only for a regression with real blast radius. Budget roughly 40 words; 60 is the ceiling. A patch release's whole section should be scannable in about fifteen seconds — someone deciding whether to upgrade, not someone debugging.

A trivial fix is one clause:

> - **Top-bar counters ran into their status dots** — `●7` now renders as `● 7`.

A real regression still fits in three sentences:

> - **Deleted rows came back.** A background poll straddling the deletion wrote its stale snapshot over the fresh list, so removed images, volumes and networks reappeared for a moment — and stopped containers flipped back to `running`. Listings now carry a generation token, so an outraced response is discarded.

Cut, in roughly this order:

- **The second telling.** Describing the symptom in user terms and then again in code terms is the most common way these double in length. Pick one.
- **Mechanism beyond one clause.** "A poll straddling the deletion wrote a stale snapshot back" is the whole explanation; the reader debugging it has the commit.
- **Exhaustive enumeration** of every affected view, file or function once the pattern is clear.
- **Hedges and qualifications** — "rather than known to be broken", "so behaviour is no longer verified". State the fact or drop it.
- **Anything about what you didn't change**, considered, or tested.

Entries in sections 0.1.0–0.2.3 run considerably longer than this; treat them as the model for *voice*, not for length.

What separates this changelog from a commit log:

- **Lead with the symptom, not the change.** "Deleted rows came back", not "added a generation token to the refresh gate". The reader is a user deciding whether to upgrade.
- **One narrative per user-visible problem, not one per commit.** Three commits fixing one race is one entry. A commit that only refactors is no entry at all.
- **Say who was affected and how badly** where the code supports it — "every user with a portless container", "anyone following the npm install instructions verbatim". Don't guess at blast radius the diff doesn't show.
- **Note the affected version range** when a bug predates the current release.
- **Mechanism, briefly** — enough that a reader understands why it happened, not a code tour.
- Purely internal work (tests, CI, refactors) goes under `### Project meta`, and only when genuinely notable.
- Never write roadmap items, "coming soon", or anything the diff doesn't support.
- Match the surrounding prose: em dashes, inline code for identifiers, `GiB`/`MiB` sizes, `4d 2h` uptimes.

## Reporting bugs

Open an issue at [github.com/shandyba/dockza/issues](https://github.com/shandyba/dockza/issues) with:

- Your OS and Node.js version (`node --version`)
- Your Docker version (`docker version`)
- The exact command you ran (e.g. `npx dockza.app@0.2.0`)
- Steps to reproduce
- What you expected vs. what happened
- Any error message from stderr, verbatim

Terminal recordings (asciinema, vhs) or screenshots are extremely helpful for layout, color, or interaction bugs.

## Suggesting features

Open an issue using the **Feature request** template before writing code for anything beyond a small fix. It saves both sides time if the idea isn't a fit — dockza is intentionally a focused tool, not a full Docker Desktop replacement.

## License

By contributing you agree that your contributions are licensed under the project's [MIT License](./LICENSE).

dockza is a fork of [docktui](https://github.com/0xShady/docktui) by Achraf El Fadili, continued independently under a new name. See [NOTICE](./NOTICE) for the full attribution and third-party licenses. Please open issues and pull requests here rather than upstream.
