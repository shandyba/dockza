import { dockerode } from '@docker/client';
import type { DiskCacheRecord, DiskContainer, DiskImage, DiskUsage, DiskVolume } from '@models/docker';

interface RawDfImage {
  Id?: string;
  ParentId?: string;
  Size?: number;
  SharedSize?: number;
  Containers?: number;
}

interface RawDfContainer {
  Id?: string;
  Names?: string[] | null;
  ImageID?: string;
  SizeRw?: number;
  Mounts?: Array<{ Type?: string; Name?: string }> | null;
  NetworkSettings?: { Networks?: Record<string, unknown> | null } | null;
}

interface RawDfVolume {
  Name?: string;
  UsageData?: { Size?: number; RefCount?: number } | null;
}

interface RawDfCache {
  ID?: string;
  Size?: number;
  Shared?: boolean;
  InUse?: boolean;
}

/** `/system/df`. Each list can be null, and `LayersSize` is absent when it is zero. */
export interface RawDf {
  LayersSize?: number;
  Images?: RawDfImage[] | null;
  Containers?: RawDfContainer[] | null;
  Volumes?: RawDfVolume[] | null;
  BuildCache?: RawDfCache[] | null;
}

const nonNegative = (n: number | undefined): number => (n !== undefined && n > 0 ? n : 0);

/** The daemon's "don't know" is -1, or nothing. */
const known = (n: number | undefined): number | null => (n !== undefined && n >= 0 ? n : null);

function toDiskImage(raw: RawDfImage): DiskImage {
  return {
    id: raw.Id ?? '',
    parentId: raw.ParentId ?? '',
    sizeBytes: nonNegative(raw.Size),
    sharedBytes: nonNegative(raw.SharedSize),
    containers: nonNegative(raw.Containers),
  };
}

function toDiskContainer(raw: RawDfContainer): DiskContainer {
  return {
    id: raw.Id ?? '',
    name: (raw.Names?.[0] ?? raw.Id ?? '').replace(/^\//, ''),
    imageId: raw.ImageID ?? '',
    rwBytes: nonNegative(raw.SizeRw),
    volumes: (raw.Mounts ?? []).flatMap((m) => (m.Type === 'volume' && m.Name ? [m.Name] : [])),
    networks: Object.keys(raw.NetworkSettings?.Networks ?? {}),
  };
}

function toDiskVolume(raw: RawDfVolume): DiskVolume {
  return {
    name: raw.Name ?? '',
    sizeBytes: known(raw.UsageData?.Size),
    refCount: known(raw.UsageData?.RefCount),
  };
}

function toDiskCacheRecord(raw: RawDfCache): DiskCacheRecord {
  return {
    id: raw.ID ?? '',
    sizeBytes: nonNegative(raw.Size),
    shared: raw.Shared === true,
    inUse: raw.InUse === true,
  };
}

/** What `/system/df` says, tolerating everything it leaves out. Its own "reclaimable" totals are ignored. */
export function toDiskUsage(raw: RawDf): DiskUsage {
  return {
    layersBytes: nonNegative(raw.LayersSize),
    images: (raw.Images ?? []).map(toDiskImage),
    containers: (raw.Containers ?? []).map(toDiskContainer),
    volumes: (raw.Volumes ?? []).map(toDiskVolume),
    cache: (raw.BuildCache ?? []).map(toDiskCacheRecord),
  };
}

export async function readDiskUsage(): Promise<DiskUsage> {
  try {
    return toDiskUsage((await dockerode.df()) as RawDf);
  } catch (err) {
    throw new Error(`Failed to read disk usage: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Everything in the build cache nothing holds: the one prune dockza calls. It can't be narrowed to
 * records (`filters.id` isn't a selector), and it passes over what an image or a running build holds.
 */
export async function pruneBuildCache(): Promise<void> {
  try {
    // Through the modem: dockerode's `pruneBuilder` drops its options, and without `all` a prune
    // leaves every record a tag could still reach.
    await new Promise<void>((resolve, reject) => {
      dockerode.modem.dial(
        {
          path: '/build/prune?',
          method: 'POST',
          options: { all: true },
          statusCodes: { 200: true, 500: 'server error' },
        },
        (err: unknown) => (err ? reject(err) : resolve()),
      );
    });
  } catch (err) {
    throw new Error(`Failed to clear the build cache: ${err instanceof Error ? err.message : String(err)}`);
  }
}
