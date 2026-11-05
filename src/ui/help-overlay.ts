import blessed from 'neo-blessed';
import { C, t } from '@theme';

type HideHandler = () => void;

interface KeyEvent {
  full: string;
}

const CLOSE_KEYS = new Set(['escape', 'h', 'q', 'C-c']);

/**
 * Key-binding reference. Owns the keyboard while open (`screen.grabKeys`, like the copy menu):
 * otherwise every view's `screen.key` handlers keep firing underneath — `d` would open a "Remove
 * container?" hidden behind this box, and Esc would close the panel below instead of the help.
 */
export class HelpOverlay {
  private screen: blessed.Widgets.Screen;
  private box: blessed.Widgets.BoxElement;
  private visible = false;
  private hideHandlers: HideHandler[] = [];

  private readonly handleKey = (_ch: unknown, key: KeyEvent) => {
    if (this.visible && CLOSE_KEYS.has(key.full)) this.hide();
  };

  // Focus moved elsewhere (a mouse click): close so grabKeys can't strand the keyboard. blessed
  // also blurs an element it re-focuses (`next` is the element itself) — that is not leaving.
  private readonly handleBlur = (next?: unknown) => {
    if (this.visible && next !== this.box) this.hide();
  };

  constructor(screen: blessed.Widgets.Screen) {
    this.screen = screen;

    this.box = blessed.box({
      parent: screen,
      top: 'center',
      left: 'center',
      width: '70%',
      height: '85%',
      tags: true,
      scrollable: true,
      alwaysScroll: true,
      mouse: true,
      keys: true,
      vi: true,
      border: { type: 'line' },
      style: {
        bg: C.bgSoft,
        border: { fg: C.accent },
      },
      hidden: true,
    });

    screen.append(this.box);

    // Scrolling (`keys` / `vi`) stays with the box's own handlers; this only adds the ways out.
    this.box.on('keypress', this.handleKey);
    this.box.on('blur', this.handleBlur);
  }

  on(event: 'hide', handler: HideHandler): void {
    if (event === 'hide') this.hideHandlers.push(handler);
  }

  show(): void {
    this.visible = true;
    this.box.setContent(this.buildContent());
    this.screen.saveFocus();
    this.box.show();
    this.box.setFront();
    this.box.focus();
    this.screen.grabKeys = true;
    this.screen.render();
  }

  hide(): void {
    if (!this.visible) return;
    // Cleared first: restoring focus blurs this box, and the blur handler must see it closed.
    this.visible = false;
    this.screen.grabKeys = false;
    this.screen.restoreFocus();
    this.box.hide();
    this.hideHandlers.forEach((h) => h());
    this.screen.render();
  }

  isVisible(): boolean {
    return this.visible;
  }

  private buildContent(): string {
    const KW = 20;
    const row = (key: string, desc: string): string => `  ${t.aqua(key.padEnd(KW))}${t.fg(desc)}`;
    const section = (name: string): string => `\n  ${t.accent(name)}\n`;

    return [
      `  {bold}${t.accent('dockza — key bindings')}{/bold}`,
      section('Navigation'),
      row('1 … 5', 'Jump to Stacks / Containers / Images / Volumes / Networks'),
      row('0', 'Jump to Cleanup'),
      row('Tab / Shift+Tab', 'Walk the rail, each stack included (in a detail panel: its sections)'),
      row('[ / ]', 'Back / forward through the screens you visited (also Alt+← / Alt+→)'),
      row('h', 'Toggle this help'),
      row('q / Ctrl+C', 'Quit'),
      section('Stacks view'),
      row('↑ ↓ / j k', 'Navigate the tree'),
      row('→', 'Expand the selected stack'),
      row('←', 'Collapse the selected stack (or jump to its header)'),
      row('Enter', "On a stack: open the stack's detail. On a service: open the container's."),
      row('l', 'Open log viewer for the selected service'),
      row('x', "Open an external terminal exec'd into the service"),
      row('s', 'Stop the stack or running service, or take it down / remove it'),
      row('S', "Start a stopped service, or all of a stack's (dependencies first)"),
      row('r / k', 'Restart / kill the stack or running service (confirm)'),
      row('', 'Stack keys work over its detail too; (no stack) is not a project'),
      section('Containers view'),
      row('↑ ↓ / j k', 'Navigate list'),
      row('Enter', 'Open detail panel'),
      row('l', 'Open log viewer'),
      row('x', 'Shell into container'),
      row('s', 'Stop running container, or remove it (keep or delete volumes)'),
      row('r / k', 'Restart / kill running container'),
      row('S', 'Start stopped container'),
      section('Images, Volumes & Networks'),
      row('↑ ↓ / j k', 'Navigate list'),
      row('Enter', 'Open detail panel'),
      section('Deleting (every view, and d over a detail panel)'),
      row('d', 'Delete the row or every marked one; a panel, its subject (or says why)'),
      row('Space', 'Mark / unmark the row, and move down'),
      row('a', 'Mark every row shown (the filter applies), or unmark them all'),
      row('Esc', 'Clear the filter, then the marks'),
      row('D', 'Clean up: delete every row of a kind among those shown (below)'),
      row('Stacks', 'A marked header is the whole stack; a marked service, that container'),
      section('Dialog behind d, on containers and stacks: y keeps all your data'),
      row('y  Remove / Down', "Containers (and a stack's networks); keep volumes and images"),
      row('v  -v', 'Also anonymous volumes nothing else mounts; a stack, its named ones too'),
      row('i  + image', 'Also the image, if nothing else uses it'),
      row('a  everything', 'Also everything only it uses, named volumes too; the line counts them'),
      row('', 'Running ones stop first. s offers Stop, then d Remove / Down and v -v'),
      section('Dialog behind d, on images, volumes and networks'),
      row('y', 'Delete it. Used only by stopped containers: they go too'),
      row('y  2 … 9', 'An image with several tags: untag one; the image stays'),
      row('a', 'An unused image with several tags: remove it and all its tags'),
      row('c', 'Take the stopped containers using it along (keep their volumes)'),
      row('v', 'An image: also their anonymous volumes'),
      row('', 'In use by a running container, or built in: says so, and nothing opens'),
      section('Clean up (D): among the rows shown; nothing running is touched'),
      row('Stacks', 'u Stopped stacks (down, keep volumes)'),
      row('Containers', 'o One-off (what compose run left) · u All stopped'),
      row('Images', 'd Dangling (no tag) · u All unused'),
      row('Volumes', 'd Dangling · o Orphaned · u All unused'),
      row('Networks', 'o Orphaned · u All unused'),
      section('Cleanup view (0): what to delete to get disk space back'),
      row('', 'Free to delete / could be deleted / in use, each by kind, largest first'),
      row('Space', 'Mark the object; on a kind or group, everything under it the filter shows'),
      row('a / Esc', 'Mark all that can go (never in use) / clear the filter, then the marks'),
      row('→ ← / Enter', "Open or close a kind / an object's detail ([ comes back, marks kept)"),
      row('d', 'Delete the marked, or the object under the cursor (dialog below)'),
      row('y', 'What needs no other container and no named volume, the build cache too'),
      row('c', 'Also what needs its stopped containers gone, and those containers'),
      row('a', 'Also named volumes: the line names them. Their data is not recoverable'),
      row('', 'Nothing running is stopped or forced: what fails stays marked, with why'),
      row('Figures', 'What deleting it frees. ~ estimates shared layers, ≥ is a floor, ? unknown'),
      row('', 'A shared layer counts only once every image using it goes'),
      row('', 'A built image frees little until the build cache goes too: "up to" says it'),
      row('Not counted', "Container logs, bind mounts, volumes on other drivers: Docker can't say"),
      section('Filter (every list)'),
      row('/', 'Filter the list as you type, ignoring case'),
      row('↑ ↓ PgUp PgDn', 'While typing: walk the matches (Home / End too)'),
      row('Enter', "Keep the filter and return to the list's own keys"),
      row('Esc', 'Clear the filter (while typing, or on the list)'),
      row('Ctrl+U / Ctrl+W', 'Erase the whole query / its last word'),
      row('Stacks', 'Stack name; a service by its name, image or ID'),
      row('Containers', 'Name, image, ID, compose project'),
      row('Images', 'Repository, any of its tags, ID'),
      row('Volumes', 'Name, driver, compose project'),
      row('Networks', 'Name, driver, ID, compose project'),
      row('Cleanup', 'Name, tags, kind (image, volume…), compose project'),
      section('Detail panels'),
      row('Tab / Shift+Tab', 'Put the cursor on the next / previous section, in the order shown'),
      row('Enter', 'On a link: open the image, stack, network, volume or container it names'),
      row('y', 'Copy menu (see below)'),
      row('↑ ↓', 'Scroll, or with a section selected: move in it (past either end: scroll)'),
      row('PgUp PgDn Home End', 'Page / jump'),
      row('d', 'Delete what the panel shows (dialog or reason); marks stay with the list'),
      row('Esc', 'Close detail panel'),
      section('Container detail'),
      row('', 'RELATED: its image and stack · PORTS · NETWORKS: addresses, DNS names'),
      row('', 'MOUNTS · DEPENDS ON: depends_on, shared network, volumes-from · ENV'),
      row('e', 'Show / hide environment variables'),
      row('l', 'Open log viewer'),
      row('s / r / k', 'Stop (or remove) / restart / kill running container (confirm)'),
      row('S', 'Start stopped container'),
      row('d', 'Remove the container, stopping it first (confirm)'),
      row('x', 'Shell into running container'),
      section('Image, volume, network & stack details'),
      row('Image', 'Its tags, and USED BY: the containers created from it'),
      row('Volume', 'RELATED: its stack, or the image VOLUME it was made for · USED BY'),
      row('Network', 'Subnets and gateways · RELATED: its stack · USED BY, with addresses'),
      row('Stack', 'Compose files · SERVICES · the VOLUMES and NETWORKS its project made'),
      section('Markers'),
      row('↑ image', 'A newer image now carries the tag the container was created from'),
      row('○ orphaned', 'Unused, and its compose project has no containers left'),
      row('○ dangling', 'Unused, and anonymous: nothing knows its name to mount it again'),
      section('Environment variables (shown with e)'),
      row('↑ ↓', 'Select a variable (past either end: scroll the panel)'),
      row('PgUp PgDn Home End', 'Move the selection a page / to either end'),
      row('Enter', "Toggle the selected variable's full value"),
      row('→ / ←', 'Expand / collapse the selected value'),
      row('E', 'Expand all values, or collapse them all'),
      section('Copy menu (y): from the selected row, or with none, the panel itself'),
      row('Container', 'n name · i ID · m image · a all variables'),
      row('Image', 'n first tag · i ID · t all tags · a all users'),
      row('Volume', 'n name · p mountpoint · a all users'),
      row('Network', 'n name · i ID · s subnets · g gateways · a all users'),
      row('Stack', 'n project · f compose files · w working dir · a all services'),
      row('Variable', 'n name · v value · y NAME=value · a all, one per line'),
      row('RELATED image', "n image name · i image ID (a volume's: d the VOLUME path)"),
      row('RELATED stack', "n project (a container's: f compose files · w working dir)"),
      row('PORTS', 'u URL · y as a -p spec · a all -p specs'),
      row('NETWORKS', 'n network · p IP address · d DNS names · a all networks'),
      row('MOUNTS', 'n volume name · s source path · d destination · y -v spec · a all'),
      row('DEPENDS ON', 'n container name · i container ID · a all names'),
      row('USED BY', 'n container name · i container ID · a all names; a volume adds'),
      row('', 'd destination · y -v spec, a network p IP address · d DNS names'),
      row('SERVICES', 'n container name · i container ID · m image · a all names'),
      row('Stack VOLUMES', 'n volume name · p mountpoint · a all names'),
      row('Stack NETWORKS', 'n network name · i network ID · s subnet · a all names'),
      row('Esc', 'Cancel'),
      section('Log viewer'),
      row('Enter', "Open the container's detail ([ comes back to the logs)"),
      row('f', 'Toggle follow mode'),
      row('g', 'Scroll to top'),
      row('G', 'Scroll to bottom (re-enables follow)'),
      row('↑ / k', 'Scroll up (disables follow)'),
      row('Esc', 'Close log viewer'),
      section('Help overlay'),
      row('h', 'Toggle this help (open or close)'),
      row('Esc / q', 'Close this help'),
      section('Confirm dialog'),
      row('y / Y', 'Confirm action (where there are several, the safest)'),
      row('d v i a c 2…9', 'Where offered: the way each line says; the key is the confirmation'),
      row('n / N / Esc', 'Cancel'),
    ].join('\n');
  }
}
