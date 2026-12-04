import { describe, it, expect } from 'vitest';
import { resolveImageIds } from '@utils/container-images';
import { withImageUsers } from '@utils/image-users';
import { markOutdated } from '@utils/outdated';
import { makeContainer, makeImage } from '../fixtures';

// The containerd store after a rebuild: the tag moved to a new index around the same arm64 manifest,
// and the index the container was created from is gone. The list then names its image by that ID.
const rebuilt = makeImage('sha256:c3ff1e', ['capofila-stub:dev'], { manifests: ['sha256:515ccb'] });
const stale = makeContainer({
  id: 'stub',
  name: 'capofila-stub-1',
  status: 'exited',
  image: 'sha256:22d063',
  imageId: 'sha256:22d063',
  imageName: 'capofila-stub:dev',
  imageManifest: 'sha256:515ccb',
});

describe('resolveImageIds', () => {
  it('joins a container whose index is gone to the listed image holding the manifest it runs', () => {
    const [c] = resolveImageIds([stale], [rebuilt]);
    expect(c.imageId).toBe('sha256:c3ff1e');
    expect(c.image).toBe('capofila-stub:dev');
  });

  it("makes it the image's user, and not outdated: it runs what its tag names", () => {
    const containers = markOutdated(resolveImageIds([stale], [rebuilt]), [rebuilt]);
    expect(containers[0].outdated).toBeUndefined();
    const [img] = withImageUsers([rebuilt], containers);
    expect(img.users.map((u) => u.name)).toEqual(['capofila-stub-1']);
  });

  it('keeps the listed ID when the image holding the manifest no longer carries its name', () => {
    const other = makeImage('sha256:old', ['capofila-stub:r1'], { manifests: ['sha256:515ccb'] });
    const [c] = resolveImageIds([stale], [other]);
    expect(c.imageId).toBe('sha256:old');
    expect(c.image).toBe('sha256:22d063');
  });

  it('picks, of several images holding the manifest, the one carrying its name; else none', () => {
    const twin = makeImage('sha256:twin', ['capofila-stub:copy'], { manifests: ['sha256:515ccb'] });
    expect(resolveImageIds([stale], [twin, rebuilt])[0].imageId).toBe('sha256:c3ff1e');
    const third = makeImage('sha256:third', ['capofila-stub:other'], { manifests: ['sha256:515ccb'] });
    expect(resolveImageIds([stale], [twin, third])[0]).toBe(stale);
  });

  it("doesn't take a digest-form tag for the name of a container created from an ID", () => {
    const byId = { ...stale, imageName: 'sha256:22d063' };
    const pulled = makeImage('sha256:a', ['x@sha256:1'], { manifests: ['sha256:515ccb'] });
    const twin = makeImage('sha256:b', ['y@sha256:2'], { manifests: ['sha256:515ccb'] });
    expect(resolveImageIds([byId], [pulled, twin])[0]).toBe(byId);
  });

  it('leaves alone a listed ID, the classic store (no manifest), and a manifest nothing holds', () => {
    const listed = { ...stale, imageId: 'sha256:c3ff1e' };
    const classic = { ...stale, imageManifest: undefined };
    const orphan = { ...stale, imageManifest: 'sha256:gone' };
    const given = [listed, classic, orphan];
    resolveImageIds(given, [rebuilt]).forEach((c, i) => expect(c).toBe(given[i]));
    expect(resolveImageIds([stale], [])[0]).toBe(stale);
  });
});
