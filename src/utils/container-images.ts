import type { ContainerInfo, ImageInfo } from '@models/docker';
import { normalizeImageName } from '@utils/outdated';

/** Whether `img` carries the name a container was created from (`normalizeImageName`'d). */
const carries = (img: ImageInfo, name: string | null): boolean =>
  name !== null && img.tags.some((t) => normalizeImageName(t) === name);

/**
 * Each container with the listed image it runs as its `imageId`, so every join by image ID finds it.
 * Its own `ImageID` names that image, except on the containerd store after a rebuild: the ID is the
 * image index it was created from, and the rebuild can move the tag to a new index around the same
 * platform manifest and drop the old one. The daemon counts the container on the new image all the
 * same, by that manifest, and so is it joined here. Where several listed images hold the manifest,
 * it goes to the one carrying the name it was created from; where that doesn't settle it, or nothing
 * listed holds it, it keeps the ID it has.
 *
 * Its listed `image`, an ID while the name it was created from named another index, goes back to
 * that name once the name is the image's. Returns new containers; the rest are returned as given.
 */
export function resolveImageIds(containers: ContainerInfo[], images: ImageInfo[]): ContainerInfo[] {
  const listed = new Set(images.map((img) => img.id));
  const byManifest = new Map<string, ImageInfo[]>();
  for (const img of images) {
    for (const m of img.manifests) byManifest.set(m, [...(byManifest.get(m) ?? []), img]);
  }
  return containers.map((c) => {
    if (!c.imageManifest || listed.has(c.imageId)) return c;
    const holders = byManifest.get(c.imageManifest) ?? [];
    const name = normalizeImageName(c.imageName);
    const named = holders.filter((img) => carries(img, name));
    const img = holders.length === 1 ? holders[0] : named.length === 1 ? named[0] : undefined;
    if (!img) return c;
    return { ...c, imageId: img.id, ...(carries(img, name) ? { image: c.imageName } : {}) };
  });
}
