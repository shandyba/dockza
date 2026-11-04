import type blessed from 'neo-blessed';
import { removeNetwork } from '@docker/networks';
import type { NetworkInfo } from '@models/docker';
import { t } from '@theme';
import { hiddenNote, hiddenOnNetworks } from '@utils/disk-usage';
import { networkFilterFields } from '@utils/filter';
import { relativeTime, shortId, truncate } from '@utils/format';
import { formatUsedBy } from '@utils/list-cells';
import { unusedLabel } from '@utils/orphans';
import { NetworkDetail } from '@ui/networks/network-detail';
import { ResourceListTab, type DeletePolicy } from '@ui/resource-list-tab';
import type { TabNav } from '@ui/view-tab';
import type { Dims, RunMutation } from '@ui/widgets';

const NETWORK_DELETE: DeletePolicy<NetworkInfo> = {
  noun: 'network',
  nameOf: (net) => net.name,
  remove: (net) => removeNetwork(net.id),
  usersOf: (net) => net.users,
  never: (net, world) => {
    if (net.builtin) return 'built-in network';
    const hidden = hiddenOnNetworks(world.disk?.usage, world.containers).get(net.name);
    return hidden ? hiddenNote(hidden) : null;
  },
  cleanups: [
    {
      key: 'o',
      label: 'Orphaned',
      detail: 'their compose project has no containers left',
      matches: (net) => net.orphaned === true,
    },
    { key: 'u', label: 'All unused', detail: 'every network no container is on', matches: () => true },
  ],
};

export class NetworksTab extends ResourceListTab<NetworkInfo> {
  constructor(screen: blessed.Widgets.Screen, dims: Dims, runMutation: RunMutation, nav: TabNav) {
    super(
      screen,
      dims,
      {
        view: 'networks',
        footer: 'networks',
        delete: NETWORK_DELETE,
        // By name, like every link to a network: a stopped container can hold a stale ID.
        getKey: (net) => net.name,
        emptyMessage: 'No networks',
        filterFields: networkFilterFields,
        detail: {
          kind: 'network',
          create: (s, d) => new NetworkDetail(s, d),
          footer: 'network-detail',
        },
        columns: [
          { header: 'NAME', weight: 0.22, render: (net, w) => truncate(net.name, w - 1) },
          { header: 'DRIVER', weight: 0.1, render: (net, w) => truncate(net.driver, w - 1) },
          { header: 'SCOPE', weight: 0.08, render: (net, w) => t.comment(truncate(net.scope, w - 1)) },
          { header: 'ID', weight: 0.12, render: (net, w) => t.comment(truncate(shortId(net.id), w - 1)) },
          { header: 'USED BY', weight: 0.2, render: (net, w) => formatUsedBy(net.users, w) },
          {
            header: 'CREATED',
            weight: 0.14,
            render: (net, w) =>
              t.comment(net.created.getTime() > 0 ? truncate(relativeTime(net.created), w - 1) : '—'),
          },
          {
            header: 'STATUS',
            weight: 0,
            render: (net) => (net.inUse ? t.green('● in use') : t.red(unusedLabel(net))),
          },
        ],
      },
      runMutation,
      nav,
    );
  }
}
