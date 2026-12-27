import { Subject } from 'rxjs';
import { isOverlayHistoryEntry } from '@fssrepository/myscoutee-components';
import { signal } from './reactive.js';

export function workspacePath(user) {
  return user.operator ? '/operator' : user.admin ? '/admin' : '/home';
}

export class NavigationEnd {
  constructor(url, _source, destination = url) { this.urlAfterRedirects = destination; }
}

export class Router {
  events = new Subject();
  base = new URL(document.querySelector('base[href]')?.href ?? '/', location.href);
  route = signal(this.current());
  get url() { return this.route(); }
  current() {
    const prefix = this.base.pathname.replace(/\/$/, '');
    const path = location.pathname.startsWith(prefix + '/') ? location.pathname.slice(prefix.length) : location.pathname;
    return path + location.search + location.hash;
  }
  sync = () => {
    this.route.set(this.current());
    this.events.next(new NavigationEnd(this.url));
  };
  constructor() { window.addEventListener('popstate', this.sync); }
  ngOnDestroy() { window.removeEventListener('popstate', this.sync); this.events.complete(); }
  navigate(path) { return this.navigateByUrl(path.join('/')); }
  async navigateByUrl(url, { replaceUrl = false } = {}) {
    const destination = new URL('./' + url.replace(/^\/+/, ''), this.base);
    if (destination.origin !== location.origin) throw new Error('External route');
    // Selecting a view can navigate before the menu has unmounted. Reuse
    // its temporary entry so Back reaches the preceding view exactly once.
    const replace = replaceUrl || isOverlayHistoryEntry();
    history[replace ? 'replaceState' : 'pushState'](null, '', destination);
    this.sync();
    return true;
  }
}
