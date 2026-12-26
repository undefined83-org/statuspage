import { mount, unmount } from 'svelte';
import Notice from './Notice.svelte';

declare const __STATUS_TOKENS__: string;

class StatusNotice extends HTMLElement {
  private instance?: ReturnType<typeof mount>;
  connectedCallback() {
    if (this.instance) return;
    const url = URL.parse(this.getAttribute('page') || '/', document.baseURI);
    if (!url || !['https:', 'http:'].includes(url.protocol)) return;
    const page = url.origin + url.pathname.replace(/\/+$/, '');
    const target = this.shadowRoot ?? this.attachShadow({mode: 'open'});
    if (!target.querySelector('style')) {
      const theme = document.createElement('style');
      theme.textContent = __STATUS_TOKENS__;
      target.append(theme);
    }
    this.instance = mount(Notice, { target, props: { page } });
  }
  disconnectedCallback() {
    if (this.instance) void unmount(this.instance);
    this.instance = undefined;
  }
}
if (!customElements.get('statuspage-notice')) customElements.define('statuspage-notice', StatusNotice);
