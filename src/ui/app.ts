import blessed from 'neo-blessed';
import { getDockerSocketLabel, getDockerVersion } from '@docker/client';
import { listContainers, fetchStats } from '@docker/containers';
import { readDiskUsage } from '@docker/disk';
import { inspectImage, listImages, readImageLayers } from '@docker/images';
import { listVolumes } from '@docker/volumes';
import { listNetworks } from '@docker/networks';
import type {
  ContainerInfo,
  DeleteWorld,
  DiskModel,
  DiskUsage,
  ImageInfo,
  ImageLayers,
  NetworkInfo,
  VolumeInfo,
} from '@models/docker';
import type { ResourceRef, ViewId } from '@models/nav';
import { classifyCleanup, type CleanupReport } from '@utils/cleanup';
import { resolveImageIds } from '@utils/container-images';
import { withLinks } from '@utils/container-links';
import { diskModel, reclaimLabel, withVolumeSizes } from '@utils/disk-usage';
import { errorMessage } from '@utils/format';
import { withImageUsers } from '@utils/image-users';
import { describeRef, viewForRef } from '@utils/nav-history';
import { withNetworkUsers } from '@utils/network-users';
import { liveProjects, markDangling, markOrphans } from '@utils/orphans';
import { markOutdated } from '@utils/outdated';
import { imagesToInspect, withProvenance } from '@utils/provenance';
import { groupIntoStacks, type Stack } from '@utils/stacks';
import { withUsers } from '@utils/volume-users';
import { isActive } from '@utils/status';
import { RefreshGate, runWithGates } from '@utils/refresh-gate';
import { TopBar } from '@ui/top-bar';
import { Footer } from '@ui/footer';
import { SideRail, RAIL_WIDTH } from '@ui/side-rail';
import type { RunMutation } from '@ui/widgets';
import { HelpOverlay } from '@ui/help-overlay';
import { Router } from '@ui/router';
import type { TabNav, ViewTab } from '@ui/view-tab';
import { StacksTab } from '@ui/stacks/stacks-tab';
import { ContainersTab } from '@ui/containers/containers-tab';
import { ImagesTab } from '@ui/images/images-tab';
import { VolumesTab } from '@ui/volumes/volumes-tab';
import { NetworksTab } from '@ui/networks/networks-tab';
import { CleanupTab } from '@ui/cleanup/cleanup-tab';

export class App {
  private screen: blessed.Widgets.Screen;
  private topBar: TopBar;
  private footer: Footer;
  private rail: SideRail;
  private helpOverlay: HelpOverlay;

  private stacksTab: StacksTab;
  private containersTab: ContainersTab;
  private imagesTab: ImagesTab;
  private volumesTab: VolumesTab;
  private networksTab: NetworksTab;
  private cleanupTab: CleanupTab;
  private readonly tabs: Record<ViewId, ViewTab>;
  private readonly router: Router;

  private overlayOpen = false;

  /** As the daemon lists them. */
  private listed: ContainerInfo[] = [];
  /** `listed`, joined with what the other listings say about each (a newer image) and each other. */
  private containers: ContainerInfo[] = [];
  private stacks: Stack[] = [];
  // Each null until its first fetch lands, so the tab keeps "Loading…" rather than flashing "No images".
  private images: ImageInfo[] | null = null;
  private volumes: VolumeInfo[] | null = null;
  private networks: NetworkInfo[] | null = null;
  /** The volumes and networks as last pushed: joined with their users, orphans marked. */
  private joinedImages: ImageInfo[] = [];
  private joinedVolumes: VolumeInfo[] = [];
  private joinedNetworks: NetworkInfo[] = [];
  /** No container listing yet: no project can be called empty. */
  private containersListed = false;
  /** Each inspected image's declared `VOLUME`s, by image ID: where anonymous volumes come from. */
  private readonly imageVolumes = new Map<string, string[]>();
  /** What the daemon last said takes up the disk. A failed read keeps it, and says why here. */
  private disk: DiskUsage | null = null;
  private diskError: string | null = null;
  private model: DiskModel | null = null;
  /** Each read image's layers, by image ID: only read once the Cleanup view has been opened. */
  private readonly imageLayers = new Map<string, ImageLayers>();
  private layersWanted = false;
  private readingLayers = false;
  private report: CleanupReport | null = null;
  private aggregateStats: { cpuPercent: number; memUsageMB: number } | null = null;

  private pollTimers: NodeJS.Timeout[] = [];
  private footerMsgTimer: NodeJS.Timeout | null = null;
  private exitResolve: (() => void) | null = null;
  private pollingStats = false;
  /** Polling has stopped (shutting down): late results must not render into a destroyed screen. */
  private stopped = false;

  // One gate per listing so a mutation only invalidates the data it can affect — deleting an
  // image must not force a `listVolumes()`, and a slow listing can no longer delay the others the
  // way the old shared `allSettled` did. `docker system df` is slow enough to get its own: only the
  // Cleanup view forces it, whose figures are the point; the rest settle on the next tick.
  private readonly containersGate = new RefreshGate((token) => this.fetchContainers(token));
  private readonly imagesGate = new RefreshGate((token) => this.fetchImages(token));
  private readonly volumesGate = new RefreshGate((token) => this.fetchVolumes(token));
  private readonly networksGate = new RefreshGate((token) => this.fetchNetworks(token));
  private readonly diskGate = new RefreshGate((token) => this.fetchDisk(token));

  constructor() {
    this.screen = blessed.screen({
      smartCSR: true,
      mouse: true,
      fullUnicode: true,
      title: 'dockza',
      terminal: 'xterm-256color',
    });

    const tabDims = {
      top: 1,
      left: RAIL_WIDTH,
      width: `100%-${RAIL_WIDTH}`,
      height: '100%-2',
    };

    this.topBar = new TopBar(this.screen);
    this.footer = new Footer(this.screen);
    this.rail = new SideRail(this.screen);
    this.helpOverlay = new HelpOverlay(this.screen);

    const onContainers = this.mutationRunner(this.containersGate);
    this.stacksTab = new StacksTab(this.screen, tabDims, onContainers, this.navFor('stacks'));
    this.containersTab = new ContainersTab(this.screen, tabDims, onContainers, this.navFor('containers'));
    this.imagesTab = new ImagesTab(
      this.screen,
      tabDims,
      this.mutationRunner(this.imagesGate),
      this.navFor('images'),
    );
    this.volumesTab = new VolumesTab(
      this.screen,
      tabDims,
      this.mutationRunner(this.volumesGate),
      this.navFor('volumes'),
    );
    this.networksTab = new NetworksTab(
      this.screen,
      tabDims,
      this.mutationRunner(this.networksGate),
      this.navFor('networks'),
    );
    this.cleanupTab = new CleanupTab(
      this.screen,
      tabDims,
      // A clean-up can touch every listing: all of them are read again, so no poll restores a row.
      (action) => runWithGates(this.allGates(), action),
      this.navFor('cleanup'),
    );
    this.tabs = {
      stacks: this.stacksTab,
      containers: this.containersTab,
      images: this.imagesTab,
      volumes: this.volumesTab,
      networks: this.networksTab,
      cleanup: this.cleanupTab,
    };
    this.router = new Router(
      this.tabs,
      {
        isInert: () => this.overlayOpen || this.router.activeTab().isInert(),
        onNavigated: (view) => {
          if (view === 'cleanup') this.wantLayers();
          this.rail.setActiveView(view);
          this.syncFooter();
          this.render();
        },
        onMissing: (ref, reason) => this.reportMissing(ref, reason),
      },
      'stacks',
    );

    this.wireEvents();
    this.setupKeys();

    this.screen.on('destroy', () => this.stopPolling());
    this.screen.on('resize', () => this.handleResize());

    const externalShutdown = () => this.shutdown();
    process.once('SIGTERM', externalShutdown);
    process.once('SIGHUP', externalShutdown);
  }

  /** A tab's way to navigate: late-bound, because the router needs the tabs first. */
  private navFor(view: ViewId): TabNav {
    return {
      open: (panel) => this.router.open(view, panel),
      follow: (ref) => this.router.follow(ref),
    };
  }

  private wireEvents(): void {
    this.helpOverlay.on('hide', () => {
      this.overlayOpen = false;
      this.render();
    });

    this.rail.on('view-change', (id) => this.goToView(id));
    this.rail.on('stack-jump', (stackId) => this.goToStack(stackId, true));

    // Ahead of the handlers below, which render: the rail's stack stop goes where the tree's cursor goes.
    this.stacksTab.on('context', () => this.rail.followStack(this.stacksTab.selectedStackId()));

    // Polls re-emit `context` every few seconds; only the active view's hints reach the footer, and
    // they come from the tab's own state, so an open panel or log viewer keeps its hints.
    for (const tab of Object.values(this.tabs)) {
      tab.on('context', () => {
        if (tab.view !== this.router.activeView()) return;
        this.syncFooter();
        this.render();
      });
      tab.on('error', (msg) => this.setFooterMessage(msg, 'red'));
      tab.on('info', (msg) => this.setFooterMessage(msg, 'green'));
    }
  }

  private syncFooter(): void {
    this.footer.setContext(this.router.activeTab().footerContext());
  }

  /** A link or a history step pointed at something that isn't there (yet). */
  private reportMissing(ref: ResourceRef, reason: 'gone' | 'unlisted'): void {
    if (reason === 'gone') {
      this.setFooterMessage(`${describeRef(ref)} no longer exists`, 'red');
      return;
    }
    this.setFooterMessage(`${describeRef(ref)} isn't listed yet — refreshing`, 'normal');
    void this.gateFor(viewForRef(ref)).poll();
  }

  /** How every tab runs a docker mutation: only the listings it can change are read again. */
  private mutationRunner(gate: RefreshGate): RunMutation {
    return async (action, also = {}) => {
      // A plain stop must not pay for `listVolumes()`.
      const gates = new Set([
        gate,
        ...(also.containers ? [this.containersGate] : []),
        ...(also.images ? [this.imagesGate] : []),
        ...(also.volumes ? [this.volumesGate] : []),
        ...(also.networks ? [this.networksGate] : []),
      ]);
      try {
        await runWithGates([...gates], action);
      } finally {
        // Not awaited: a slow df mustn't hold up the result. Until it lands, a container just removed
        // would still count as one hidden from the listing, holding on to what it used.
        if (gates.has(this.containersGate)) void this.diskGate.force();
      }
    };
  }

  /** Opens help. Closing is the overlay's own job: it holds the keyboard while it is up. */
  private readonly openHelp = (): void => {
    if (this.overlayOpen || this.isHelpBlocked()) return;
    this.overlayOpen = true;
    this.helpOverlay.show();
  };

  private setupKeys(): void {
    // Inside a panel Tab moves between its sections: that's the panel's own key, so stay out.
    this.screen.key('tab', () => this.walkRail(1));
    this.screen.key('S-tab', () => this.walkRail(-1));

    for (const { id, key } of this.rail.getViews()) {
      this.screen.key(key, () => this.goToView(id));
    }

    // History works from panels too (that's how you get back from a followed link); the router
    // ignores it while help, a confirm or the filter is up.
    this.screen.key(['[', 'M-left'], () => this.router.back());
    this.screen.key([']', 'M-right'], () => this.router.forward());

    this.screen.key(['h'], this.openHelp);

    this.screen.key(['q', 'C-c'], () => {
      if (this.overlayOpen || this.isModalOpen()) return;
      this.shutdown();
    });
  }

  private walkRail(dir: 1 | -1): void {
    const stop = this.rail.nextStop(dir);
    if (stop.kind === 'view') this.goToView(stop.view);
    else this.goToStack(stop.stackId, false);
  }

  /** A view's own row in the rail: its key, a click, or Tab landing on it. */
  private goToView(view: ViewId): void {
    if (!this.canSwitchView() || !this.router.switchTo(view)) return;
    this.rail.setActiveStack(null);
    this.render();
  }

  /** A stack's row in the rail. A click opens the stack; Tab is passing through, so leaves it closed. */
  private goToStack(stackId: string, expand: boolean): void {
    if (!this.canSwitchView() || !this.router.switchTo('stacks')) return;
    this.stacksTab.jumpToStack(stackId, expand);
    this.rail.setActiveStack(stackId);
    this.render();
  }

  private canSwitchView(): boolean {
    return !this.overlayOpen && !this.isModalOpen();
  }

  /** Only the active view can have anything open: hidden tabs close their panels. */
  private isModalOpen(): boolean {
    return this.router.activeTab().isOverlayOpen();
  }

  private isHelpBlocked(): boolean {
    return this.router.activeTab().isInert();
  }

  private render(): void {
    this.screen.render();
  }

  setFooterMessage(text: string, color: 'red' | 'green' | 'normal', duration = 3000): void {
    if (this.footerMsgTimer) clearTimeout(this.footerMsgTimer);
    this.footer.setMessage({ text, color });
    this.render();
    this.footerMsgTimer = setTimeout(() => {
      this.footerMsgTimer = null;
      this.footer.setMessage(null);
      this.render();
    }, duration);
  }

  async start(): Promise<void> {
    const dockerVersion = await getDockerVersion();

    this.topBar.setSocketPath(getDockerSocketLabel());
    this.topBar.setDockerVersion(dockerVersion);
    this.topBar.setCounters({ running: 0, errored: 0, stopped: 0 });
    this.topBar.render();

    this.rail.setActiveView('stacks');
    this.rail.setCounts({ stacks: 0, containers: 0, images: 0, volumes: 0, networks: 0, cleanup: '—' });

    this.footer.setContext('global');
    this.footer.startTicker(() => this.render());

    for (const tab of Object.values(this.tabs)) tab.showLoading();

    this.router.start();
    this.render();

    await this.containersGate.poll();
    await Promise.all(this.resourceGates().map((gate) => gate.poll()));

    this.pollTimers.push(
      setInterval(() => {
        void this.containersGate.poll();
      }, 5000),
      setInterval(() => {
        for (const gate of this.resourceGates()) void gate.poll();
      }, 10000),
      setInterval(() => {
        void this.pollStats();
      }, 2000),
    );

    return new Promise<void>((resolve) => {
      this.exitResolve = resolve;
    });
  }

  /** The listing a view's rows come from. Stacks are grouped containers. */
  private gateFor(view: ViewId): RefreshGate {
    if (view === 'images') return this.imagesGate;
    if (view === 'volumes') return this.volumesGate;
    if (view === 'networks') return this.networksGate;
    return this.containersGate;
  }

  private resourceGates(): RefreshGate[] {
    return [this.imagesGate, this.volumesGate, this.networksGate, this.diskGate];
  }

  private allGates(): RefreshGate[] {
    return [this.containersGate, ...this.resourceGates()];
  }

  private async fetchContainers(token: number): Promise<void> {
    try {
      const containers = await listContainers();
      if (!this.containersGate.isCurrent(token)) return;
      this.applyContainers(containers);
    } catch (err) {
      if (!this.containersGate.isCurrent(token)) return;
      this.setFooterMessage(errorMessage(err), 'red');
    }
  }

  private applyContainers(containers: ContainerInfo[]): void {
    this.listed = containers;
    this.containersListed = true;
    this.pushContainers();
    this.pushImages();
    this.pushVolumes();
    this.pushNetworks();
    this.pushWorld();
    this.refreshTopBarCounters();
    this.refreshRailCounts();
    this.footer.noteRefresh();
    this.render();
  }

  private async fetchImages(token: number): Promise<void> {
    try {
      const images = await listImages();
      if (!this.imagesGate.isCurrent(token)) return;
      this.images = images;
      // Which containers run an outdated image changes with either listing.
      this.pushContainers();
      this.pushImages();
      this.pushWorld();
      this.afterResourceFetch();
    } catch (err) {
      if (!this.imagesGate.isCurrent(token)) return;
      this.setFooterMessage(errorMessage(err), 'red');
    }
  }

  private async fetchVolumes(token: number): Promise<void> {
    try {
      const volumes = await listVolumes();
      if (!this.volumesGate.isCurrent(token)) return;
      this.volumes = volumes;
      this.pushVolumes();
      this.pushWorld();
      this.afterResourceFetch();
    } catch (err) {
      if (!this.volumesGate.isCurrent(token)) return;
      this.setFooterMessage(errorMessage(err), 'red');
    }
  }

  private async fetchDisk(token: number): Promise<void> {
    try {
      const disk = await readDiskUsage();
      if (!this.diskGate.isCurrent(token)) return;
      this.disk = disk;
      this.diskError = null;
      this.model = null;
      this.pushVolumes();
      this.pushWorld();
      this.afterResourceFetch();
      void this.readLayers();
    } catch (err) {
      if (!this.diskGate.isCurrent(token)) return;
      // Stays with what it last read: a failed read isn't an empty disk, and the view says so.
      this.diskError = errorMessage(err);
      this.pushCleanup();
      this.render();
    }
  }

  private wantLayers(): void {
    if (this.layersWanted) return;
    this.layersWanted = true;
    void this.readLayers();
  }

  /**
   * Reads each image's layers once: what tells a shared layer's bytes, and how an image comes back.
   * Only once Cleanup has been opened, since nothing else needs them. A failed read is skipped and
   * tried again next poll.
   */
  private async readLayers(): Promise<void> {
    if (!this.layersWanted || !this.disk || this.readingLayers) return;
    const missing = this.disk.images.map((i) => i.id).filter((id) => !this.imageLayers.has(id));
    if (missing.length === 0) return;
    this.readingLayers = true;
    const results = await Promise.allSettled(missing.map((id) => readImageLayers(id)));
    this.readingLayers = false;
    if (this.stopped) return;
    results.forEach((r, i) => {
      if (r.status === 'fulfilled') this.imageLayers.set(missing[i], r.value);
    });
    this.model = null;
    this.pushWorld();
    this.refreshRailCounts();
    this.render();
  }

  /** The containers joined with the other listings, to the views that list them. */
  private pushContainers(): void {
    const images = this.images ?? [];
    this.containers = withLinks(markOutdated(resolveImageIds(this.listed, images), images));
    this.stacks = groupIntoStacks(this.containers);
    this.stacksTab.setData(this.containers, this.stacks);
    this.containersTab.setData(this.containers);
    this.rail.setStacks(this.stacks);
  }

  /**
   * Each resource listing joined with the containers using it. Re-run on either listing, so a
   * USED BY tracks the containers poll.
   */
  private pushImages(): void {
    if (!this.images) return;
    this.joinedImages = withImageUsers(this.images, this.containers);
    this.imagesTab.setData(this.joinedImages);
  }

  /** Every listing, joined, to every tab: what a deletion looks at to know what else it touches. */
  private pushWorld(): void {
    if (this.disk && !this.model) this.model = diskModel(this.disk, this.imageLayers);
    const world = this.world();
    for (const tab of Object.values(this.tabs)) tab.setWorld(world);
    this.pushCleanup();
  }

  private world(): DeleteWorld {
    return {
      containers: this.containers,
      images: this.joinedImages,
      volumes: this.joinedVolumes,
      networks: this.joinedNetworks,
      ...(this.model ? { disk: this.model } : {}),
    };
  }

  /**
   * The Cleanup view's report. It reads every listing and df together, so it waits for all of them:
   * calling something unused before the containers are in would be wrong.
   */
  private pushCleanup(): void {
    const loaded = this.containersListed && this.images && this.volumes && this.networks;
    this.report = loaded && this.model ? classifyCleanup(this.world(), this.model) : null;
    this.cleanupTab.setReport(this.report, this.diskError);
  }

  private pushVolumes(): void {
    if (!this.volumes) return;
    const used = withUsers(withVolumeSizes(this.volumes, this.disk), this.containers);
    const traced = withProvenance(used, this.containers, this.imageVolumes, this.images ?? []);
    this.joinedVolumes = this.withDangling(this.withOrphans(traced));
    this.volumesTab.setData(this.joinedVolumes);
    void this.inspectImages();
  }

  /**
   * Inspects the images anonymous volumes may have come from (once each: an image never changes),
   * then joins what they declare back in. A failed inspect is skipped and tried again next poll.
   */
  private async inspectImages(): Promise<void> {
    const missing = imagesToInspect(this.volumes ?? [], this.containers).filter(
      (id) => !this.imageVolumes.has(id),
    );
    if (missing.length === 0) return;
    const results = await Promise.allSettled(missing.map((id) => inspectImage(id)));
    if (this.stopped) return;
    let learned = false;
    results.forEach((r, i) => {
      if (r.status !== 'fulfilled' || this.imageVolumes.has(missing[i])) return;
      this.imageVolumes.set(missing[i], r.value.volumes);
      learned = true;
    });
    if (!learned) return;
    this.pushVolumes();
    this.pushWorld();
    this.render();
  }

  private pushNetworks(): void {
    if (!this.networks) return;
    this.joinedNetworks = this.withOrphans(withNetworkUsers(this.networks, this.containers));
    this.networksTab.setData(this.joinedNetworks);
  }

  /** Volumes or networks whose compose project has no containers left, marked as such. */
  private withOrphans<T extends VolumeInfo | NetworkInfo>(items: T[]): T[] {
    return this.containersListed ? markOrphans(items, liveProjects(this.stacks)) : items;
  }

  /** Anonymous volumes no container mounts, marked as such. */
  private withDangling(volumes: VolumeInfo[]): VolumeInfo[] {
    return this.containersListed ? markDangling(volumes) : volumes;
  }

  private async fetchNetworks(token: number): Promise<void> {
    try {
      const networks = await listNetworks();
      if (!this.networksGate.isCurrent(token)) return;
      this.networks = networks;
      this.pushNetworks();
      this.pushWorld();
      this.afterResourceFetch();
    } catch (err) {
      if (!this.networksGate.isCurrent(token)) return;
      this.setFooterMessage(errorMessage(err), 'red');
    }
  }

  private afterResourceFetch(): void {
    this.refreshRailCounts();
    this.footer.noteRefresh();
    this.render();
  }

  private async pollStats(): Promise<void> {
    if (this.pollingStats) return;
    this.pollingStats = true;
    try {
      await this.doPollStats();
    } finally {
      this.pollingStats = false;
    }
  }

  private async doPollStats(): Promise<void> {
    const running = this.containers.filter((c) => isActive(c.status));
    await Promise.allSettled(
      running.map(async (c) => {
        try {
          const stats = await fetchStats(c.id);
          this.stacksTab.updateStats(c.id, stats);
          this.containersTab.updateStats(c.id, stats);
        } catch {
          // ignore per-container stats errors
        }
      }),
    );
    if (running.length > 0) {
      this.aggregateStats = this.stacksTab.getAggregateStats();
      this.stacksTab.refreshStats();
      this.containersTab.refreshListStats();
      this.topBar.setStats(this.aggregateStats);
      this.footer.noteRefresh();
    } else {
      this.aggregateStats = null;
      this.topBar.setStats(null);
    }
    this.render();
  }

  private refreshTopBarCounters(): void {
    let running = 0;
    let errored = 0;
    let stopped = 0;
    for (const c of this.containers) {
      if (c.status === 'running' || c.status === 'paused' || c.status === 'restarting') running++;
      else if ((c.status === 'exited' || c.status === 'dead') && c.exitCode !== 0) errored++;
      else stopped++;
    }
    this.topBar.setCounters({ running, errored, stopped });
  }

  private refreshRailCounts(): void {
    this.rail.setCounts({
      stacks: this.stacks.length,
      containers: this.containers.length,
      images: this.images?.length ?? 0,
      volumes: this.volumes?.length ?? 0,
      networks: this.networks?.length ?? 0,
      cleanup: this.report ? reclaimLabel(this.report.reclaimable) : '—',
    });
  }

  private handleResize(): void {
    for (const tab of Object.values(this.tabs)) tab.redraw();
    this.topBar.render();
    this.rail.render();
    this.footer.render();
    this.render();
  }

  private stopPolling(): void {
    this.stopped = true;
    for (const timer of this.pollTimers) clearInterval(timer);
    this.pollTimers = [];
    // Neutralize in-flight fetches so none of them renders into a destroyed screen.
    for (const gate of this.allGates()) gate.invalidate();
    this.footer.stopTicker();
  }

  private shutdown(): void {
    this.stopPolling();
    if (this.footerMsgTimer) {
      clearTimeout(this.footerMsgTimer);
      this.footerMsgTimer = null;
    }
    this.stacksTab.cleanup();
    this.containersTab.cleanup();
    this.screen.destroy();
    if (this.exitResolve) {
      const resolve = this.exitResolve;
      this.exitResolve = null;
      resolve();
    }
  }
}
