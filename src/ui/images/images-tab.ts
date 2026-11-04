import type blessed from 'neo-blessed';
import { removeImage } from '@docker/images';
import type { ImageInfo } from '@models/docker';
import { t } from '@theme';
import { NOTHING_GOING, reclaim } from '@utils/disk-usage';
import { imageFilterFields } from '@utils/filter';
import { humanSizeMB, relativeTime, shortId, truncate } from '@utils/format';
import { formatFirst, formatUsedBy } from '@utils/list-cells';
import { imageLabel } from '@utils/nav-history';
import { imageDialog } from '@ui/delete-dialogs';
import { ImageDetail } from '@ui/images/image-detail';
import { ResourceListTab, type DeletePolicy } from '@ui/resource-list-tab';
import type { TabNav } from '@ui/view-tab';
import type { Dims, RunMutation } from '@ui/widgets';

const IMAGE_DELETE: DeletePolicy<ImageInfo> = {
  noun: 'image',
  nameOf: imageLabel,
  // The whole image, all its tags: `imageDialog` offers one tag at a time on a single row.
  remove: (img) => removeImage(img.id, img.tags),
  usersOf: (img) => img.users,
  // What they free together: their shared layers count once, and only if nothing else holds them.
  freedMB: (images, { disk }) =>
    disk ? reclaim(disk, { ...NOTHING_GOING, images: images.map((i) => i.id) }).bytes / 1024 / 1024 : null,
  offersAnonymous: true,
  one: (img, world) => imageDialog(img, world, IMAGE_DELETE),
  cleanups: [
    {
      key: 'd',
      label: 'Dangling',
      detail: 'no tag, and no container uses them',
      matches: (img) => img.tags.length === 0,
    },
    { key: 'u', label: 'All unused', detail: 'every image no container uses', matches: () => true },
  ],
};

export class ImagesTab extends ResourceListTab<ImageInfo> {
  constructor(screen: blessed.Widgets.Screen, dims: Dims, runMutation: RunMutation, nav: TabNav) {
    super(
      screen,
      dims,
      {
        view: 'images',
        footer: 'images',
        delete: IMAGE_DELETE,
        getKey: (img) => img.id,
        emptyMessage: 'No images',
        filterFields: imageFilterFields,
        detail: {
          kind: 'image',
          label: imageLabel,
          create: (s, d) => new ImageDetail(s, d),
          footer: 'image-detail',
        },
        columns: [
          { header: 'REPOSITORY', weight: 0.25, render: (img, w) => truncate(img.repository, w - 1) },
          {
            header: 'TAG',
            weight: 0.14,
            // The first tag's own half, then how many other tags (any repository) it carries.
            render: (img, w) => formatFirst([img.tag, ...img.tags.slice(1)], w, t.cyan),
          },
          { header: 'ID', weight: 0.11, render: (img, w) => t.comment(truncate(shortId(img.id), w - 1)) },
          {
            header: 'CREATED',
            weight: 0.13,
            render: (img, w) => t.comment(truncate(relativeTime(img.created), w - 1)),
          },
          { header: 'SIZE', weight: 0.09, render: (img) => humanSizeMB(img.sizeMB) },
          { header: 'USED BY', weight: 0.17, render: (img, w) => formatUsedBy(img.users, w) },
          {
            header: 'STATUS',
            weight: 0,
            render: (img) => (img.inUse ? t.green('● in use') : t.red('○ unused')),
          },
        ],
      },
      runMutation,
      nav,
    );
  }
}
