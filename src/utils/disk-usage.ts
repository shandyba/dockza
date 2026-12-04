import type {
  ContainerInfo,
  DiskContainer,
  DiskModel,
  DiskUsage,
  ImageLayers,
  VolumeInfo,
} from '@models/docker';
import { humanBytes, nameList, plural } from '@utils/format';

/** Each volume's size, as `/system/df` says. Without one yet, they stay as listed. */
export function withVolumeSizes(volumes: VolumeInfo[], usage: DiskUsage | null): VolumeInfo[] {
  if (!usage) return volumes;
  const sizes = new Map(usage.volumes.map((v) => [v.name, v.sizeBytes ?? 0]));
  return volumes.map((v) => ({ ...v, sizeMB: (sizes.get(v.name) ?? 0) / 1024 / 1024 }));
}

/**
 * The containers `/system/df` counts that the listing leaves out. Docker Desktop hides its extensions'
 * containers from `/containers/json`, mounts and images and all, so a join from the listing alone
 * would call what they use unused.
 */
export function hiddenContainers(usage: DiskUsage, listed: ContainerInfo[]): DiskContainer[] {
  const ids = new Set(listed.map((c) => c.id));
  return usage.containers.filter((c) => !ids.has(c.id));
}

/**
 * Who hidden from the listing is on which network, by name. The daemon lets a network go with a stopped
 * container on it, and the listing's users can't tell. Without df's word yet, nobody.
 */
export function hiddenOnNetworks(
  usage: DiskUsage | undefined,
  listed: ContainerInfo[],
): Map<string, DiskContainer[]> {
  const on = new Map<string, DiskContainer[]>();
  for (const c of usage ? hiddenContainers(usage, listed) : []) {
    for (const name of c.networks) on.set(name, [...(on.get(name) ?? []), c]);
  }
  return on;
}

/** What holds something when all that holds it is hidden from the listing, by name. */
export const hiddenNote = (hidden: DiskContainer[]): string =>
  `in use by ${nameList(hidden.map((c) => c.name))}, hidden from the listing`;

/**
 * What holds something when df counts `more` containers using it than are known, and can't say
 * which. Not that they're hidden: one listed but not joined to it counts the same, and so does one
 * created between the listing and df.
 */
export const uncountedNote = (more: number): string =>
  `the daemon counts ${plural(more, 'more container')} using it than the listing shows`;

/** A layer's bytes as this image's history says: `layers` and `sizes` row for row. */
function historyOf({ layers, sizes }: ImageLayers): Map<string, number> | null {
  if (layers.length === 0 || layers.length !== sizes.length) return null;
  const out = new Map<string, number>();
  layers.forEach((layer, i) => out.set(layer, (out.get(layer) ?? 0) + sizes[i]));
  return out;
}

/**
 * What each shared layer weighs. The daemon gives no layer sizes, but where an image's history lines
 * up with its layers it says roughly: each image's figures are scaled so its shared layers add up to
 * its `SharedSize`, then averaged across the images holding the layer. An image that doesn't line up
 * adds nothing, so these run low rather than high.
 */
export function layerWeights(
  usage: DiskUsage,
  layersOf: Map<string, ImageLayers>,
  holders: Map<string, string[]>,
): Map<string, number> {
  const samples = new Map<string, number[]>();
  for (const img of usage.images) {
    const known = layersOf.get(img.id);
    const history = known && historyOf(known);
    if (!history || img.sharedBytes <= 0) continue;
    const shared = [...history].filter(([layer]) => (holders.get(layer)?.length ?? 0) > 1);
    const total = shared.reduce((sum, [, bytes]) => sum + bytes, 0);
    if (total <= 0) continue;
    const scale = img.sharedBytes / total;
    for (const [layer, bytes] of shared) {
      samples.set(layer, [...(samples.get(layer) ?? []), bytes * scale]);
    }
  }
  return new Map(
    [...samples].map(([layer, weights]) => [layer, weights.reduce((sum, w) => sum + w, 0) / weights.length]),
  );
}

/** Indexes what the figures read. Rebuild it when df or the layers change. */
export function diskModel(usage: DiskUsage, layersOf: Map<string, ImageLayers>): DiskModel {
  const holders = new Map<string, string[]>();
  const complete = usage.images.every((img) => layersOf.has(img.id));
  // Until every image is known, any layer may have a holder not read yet: none can be counted.
  if (complete) {
    for (const img of usage.images) {
      for (const layer of new Set(layersOf.get(img.id)?.layers ?? [])) {
        holders.set(layer, [...(holders.get(layer) ?? []), img.id]);
      }
    }
  }
  const unheld = usage.cache.filter((r) => !r.shared && !r.inUse);
  return {
    usage,
    images: new Map(usage.images.map((img) => [img.id, img])),
    holders,
    weights: layerWeights(usage, layersOf, holders),
    layersOf,
    complete,
    heldByCache: usage.cache.reduce((sum, r) => sum + (r.shared ? r.sizeBytes : 0), 0),
    cacheFree: unheld.reduce((sum, r) => sum + r.sizeBytes, 0),
  };
}

/** The bytes the disk really holds. Shared cache records are left out: those bytes are an image's. */
export function usedBytes(model: DiskModel): number {
  const { usage, cacheFree } = model;
  return (
    usage.layersBytes +
    cacheFree +
    usage.containers.reduce((sum, c) => sum + c.rwBytes, 0) +
    usage.volumes.reduce((sum, v) => sum + (v.sizeBytes ?? 0), 0)
  );
}

/** What a set of images frees, split by how they come back. */
export interface FreedImages {
  pull: number;
  built: number;
  /** Shared layers count: the figure is an estimate. */
  estimated: boolean;
  /** Some bytes couldn't be counted (layers not read yet): the figure is a floor. */
  atLeast: boolean;
}

/**
 * Exact for an image's own bytes. A shared layer counts only once every image holding it is in the
 * set, images in use among those holders included. An image whose recovery isn't known counts as
 * built, the figure that promises less.
 */
export function freedImages(model: DiskModel, ids: string[]): FreedImages {
  const going = new Set(ids);
  const isPull = (id: string): boolean => model.layersOf.get(id)?.recover === 'pull';
  const out: FreedImages = { pull: 0, built: 0, estimated: false, atLeast: false };

  const seen = new Set<string>();
  for (const id of going) {
    const img = model.images.get(id);
    if (!img) {
      out.atLeast = true;
      continue;
    }
    const own = Math.max(0, img.sizeBytes - img.sharedBytes);
    if (isPull(id)) out.pull += own;
    else out.built += own;
    if (img.sharedBytes > 0 && !model.complete) out.atLeast = true;

    for (const layer of model.layersOf.get(id)?.layers ?? []) {
      if (seen.has(layer)) continue;
      seen.add(layer);
      const holders = model.holders.get(layer) ?? [];
      const weight = model.weights.get(layer);
      if (holders.length < 2 || weight === undefined || !holders.every((h) => going.has(h))) continue;
      if (holders.every(isPull)) out.pull += weight;
      else out.built += weight;
      out.estimated = true;
    }
  }
  return out;
}

/** What is going, by the IDs each kind goes by. */
export interface Going {
  images: string[];
  containers: string[];
  volumes: string[];
  /** The whole build cache nothing holds. */
  cache: boolean;
}

export const NOTHING_GOING: Going = { images: [], containers: [], volumes: [], cache: false };

/** What deleting a set frees. Every figure on screen comes from this, so none can disagree. */
export interface Reclaim {
  bytes: number;
  /** More that goes only once the build cache does: it holds these images' layers too. */
  upTo: number;
  estimated: boolean;
  atLeast: boolean;
}

/**
 * Removing a built image frees little while the build cache holds its layers, and a cache record an
 * image holds only prunes once the image is gone. So with the cache going too, a built image's bytes
 * all count; without, only what the cache can't be holding does, and the rest is `upTo`. Pulled images
 * count in full either way. Shared records whose images stay aren't counted: a prune leaves them.
 */
export function reclaim(model: DiskModel, going: Going): Reclaim {
  const { usage } = model;
  const containers = new Set(going.containers);
  const volumes = new Set(going.volumes);
  const rw = usage.containers.reduce((sum, c) => sum + (containers.has(c.id) ? c.rwBytes : 0), 0);
  const inVolumes = usage.volumes.filter((v) => volumes.has(v.name));
  const volumeBytes = inVolumes.reduce((sum, v) => sum + (v.sizeBytes ?? 0), 0);
  const unknownVolume = inVolumes.length < volumes.size || inVolumes.some((v) => v.sizeBytes === null);
  const { pull, built, estimated, atLeast } = freedImages(model, going.images);

  const base = rw + volumeBytes + pull;
  const flags = { estimated, atLeast: atLeast || unknownVolume };
  if (going.cache) return { bytes: base + built + model.cacheFree, upTo: 0, ...flags };
  return {
    bytes: base + Math.max(0, built - model.heldByCache),
    upTo: Math.min(built, model.heldByCache),
    ...flags,
  };
}

/** `~1.2 GiB` when estimated, `≥1.2 GiB` when a floor, else plain. */
export function reclaimLabel({ bytes, estimated, atLeast }: Reclaim): string {
  const prefix = atLeast ? '≥' : estimated ? '~' : '';
  return `${prefix}${humanBytes(bytes)}`;
}
