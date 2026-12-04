import type Dockerode from 'dockerode';
import { dockerode } from '@docker/client';
import type { ImageInfo, ImageLayers, ImageRecovery } from '@models/docker';
import { imageRemovalSteps } from '@utils/deletion';

const UNTAGGED = '<none>:<none>';

/**
 * `repo:tag` → its halves, split at the last colon so a registry port stays in the repository. The
 * containerd store also lists an image pulled by digest as `repo@sha256:…`: that splits at the `@`.
 */
function splitRef(ref: string): { repository: string; tag: string } {
  const at = ref.indexOf('@');
  const cut = at >= 0 ? at : ref.lastIndexOf(':');
  if (cut < 0) return { repository: '<none>', tag: '<none>' };
  return { repository: ref.slice(0, cut) || '<none>', tag: ref.slice(cut + 1) || '<none>' };
}

/**
 * An image as the daemon lists it. `users` / `inUse` start empty: which containers run it comes
 * from the container listing, which App owns and joins in (`withImageUsers`).
 */
export function toImageInfo(raw: Dockerode.ImageInfo): ImageInfo {
  const tags = (raw.RepoTags ?? []).filter((t) => t !== UNTAGGED);
  const { repository, tag } = splitRef(tags[0] ?? UNTAGGED);
  return {
    id: raw.Id,
    tags,
    repository,
    tag,
    sizeMB: raw.Size / 1024 / 1024,
    created: new Date(raw.Created * 1000),
    // Attestations are manifests too, but nothing runs one.
    manifests: (raw.Manifests ?? []).filter((m) => m.Kind === 'image').map((m) => m.ID),
    users: [],
    inUse: false,
    supersededBy: [],
  };
}

/**
 * What only an image's own inspect says: the paths its `VOLUME` instructions declare, its layers,
 * and how it comes back once it's gone.
 */
export interface ImageInspect {
  volumes: string[];
  layers: string[];
  recover: ImageRecovery;
}

/** What inspect holds beyond the dockerode types: the containerd store says where an image came from. */
type RawInspect = Pick<Dockerode.ImageInspectInfo, 'Config'> & {
  RootFS?: { Layers?: string[] | null } | null;
  RepoDigests?: string[] | null;
  Identity?: { Pull?: unknown; Build?: unknown } | null;
};

/**
 * The containerd store records whether it was pulled or built. The classic store records nothing,
 * but a built image has no digest there; a loaded one on either store has a digest and no record.
 */
function recoverOf(raw: RawInspect): ImageRecovery {
  if (raw.Identity?.Pull) return 'pull';
  if (raw.Identity) return 'rebuild';
  return (raw.RepoDigests ?? []).length > 0 ? 'pull' : 'rebuild';
}

export function toImageInspect(raw: RawInspect): ImageInspect {
  return {
    volumes: Object.keys(raw.Config?.Volumes ?? {}).sort(),
    layers: raw.RootFS?.Layers ?? [],
    recover: recoverOf(raw),
  };
}

/** `/history` is newest first and lists empty steps; `RootFS.Layers` is oldest first and doesn't. */
export function toHistorySizes(raw: Array<{ Size?: number }>): number[] {
  return raw
    .map((step) => step.Size ?? 0)
    .filter((size) => size > 0)
    .reverse();
}

/** An image never changes under its ID, so neither does its inspect: one call each, ever. */
const inspected = new Map<string, Promise<ImageInspect>>();

export function inspectImage(id: string): Promise<ImageInspect> {
  const cached = inspected.get(id);
  if (cached) return cached;
  const pending = dockerode
    .getImage(id)
    .inspect()
    .then(toImageInspect)
    .catch((err: unknown) => {
      // Not cached: the next poll tries again.
      inspected.delete(id);
      throw new Error(`Failed to inspect image ${id}: ${err instanceof Error ? err.message : String(err)}`);
    });
  inspected.set(id, pending);
  return pending;
}

/** The same goes for its layers and history: one read each, ever. */
const layersRead = new Map<string, Promise<ImageLayers>>();

export function readImageLayers(id: string): Promise<ImageLayers> {
  const cached = layersRead.get(id);
  if (cached) return cached;
  const pending = Promise.all([inspectImage(id), dockerode.getImage(id).history() as Promise<unknown>])
    .then(([{ layers, recover }, history]) => ({
      layers,
      recover,
      sizes: toHistorySizes(history as Array<{ Size?: number }>),
    }))
    .catch((err: unknown) => {
      // Not cached: the next poll tries again.
      layersRead.delete(id);
      throw new Error(`Failed to read image ${id}: ${err instanceof Error ? err.message : String(err)}`);
    });
  layersRead.set(id, pending);
  return pending;
}

export async function listImages(): Promise<ImageInfo[]> {
  try {
    // `manifests` is what ties a container to its image on the containerd store; a daemon older than
    // API 1.47 ignores it, and the classic store has none to list.
    const rawImages = await dockerode.listImages({ all: false, manifests: true });
    return rawImages
      .map(toImageInfo)
      .sort((a, b) => (a.tags[0] ?? UNTAGGED).localeCompare(b.tags[0] ?? UNTAGGED));
  } catch (err) {
    throw new Error(`Failed to list images: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Deletes each reference in turn. A tag goes alone while the image has others; the last, or the ID,
 * takes the image. Never forced: the daemon's refusal is what protects a container created since the
 * last poll, and force by ID would delete an image from under a stopped one.
 */
export async function removeImageRefs(refs: string[]): Promise<void> {
  for (const ref of refs) {
    try {
      await dockerode.getImage(ref).remove();
    } catch (err) {
      throw new Error(`Failed to remove image ${ref}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/** The whole image, all its tags (`imageRemovalSteps`). */
export function removeImage(id: string, tags: string[]): Promise<void> {
  return removeImageRefs(imageRemovalSteps(id, tags));
}
