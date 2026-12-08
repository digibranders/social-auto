/** Which screen is showing, kept in the address (#/clients, #/client/brandbasket/posts or /cost, #/calendar, #/help/facebook). */
export type GuideKey = 'facebook' | 'instagram' | 'google' | 'linkedin';
export const GUIDE_KEYS: readonly GuideKey[] = ['facebook', 'instagram', 'google', 'linkedin'];
export type ClientTab = 'channels' | 'posts' | 'cost' | 'analytics' | 'autodm';
const CLIENT_TABS: readonly ClientTab[] = ['channels', 'posts', 'cost', 'analytics', 'autodm'];

/** The WhatsApp page's own menu, in the order shown. */
export const WA_SECTIONS = ['dashboard', 'campaigns', 'sequences', 'contacts', 'templates', 'flows', 'links', 'chat', 'developers', 'connectors', 'settings'] as const;
export type WhatsAppSection = (typeof WA_SECTIONS)[number];

/** What the Google connect page tells the person when it sends them back (the last part of the Connectors address). */
export const CONNECT_NOTICES = ['connected', 'denied', 'scope', 'failed', 'expired'] as const;
export type ConnectNotice = (typeof CONNECT_NOTICES)[number];

export type Route =
  | { page: 'clients' }
  | { page: 'client'; brand: string; tab: ClientTab }
  | { page: 'calendar' }
  | { page: 'review' }
  | { page: 'inbox'; brand: string | null }
  | { page: 'whatsapp'; section: WhatsAppSection; brand: string | null; flowId?: string; notice?: ConnectNotice }
  | { page: 'help'; channel: GuideKey };

const BRAND = /^[a-z0-9][a-z0-9-]{0,40}$/;
const FLOW_ID = /^[A-Za-z0-9-]{1,80}$/;

export function parseRoute(hash: string): Route {
  const [page, a, b, c, d] = hash.replace(/^#\/?/, '').split('/');
  if (page === 'calendar') return { page: 'calendar' };
  if (page === 'review') return { page: 'review' };
  if (page === 'inbox') return { page: 'inbox', brand: a && BRAND.test(a) ? a : null };
  // The flow builder: #/whatsapp/flows/<client>/builder/<flow>
  if (page === 'whatsapp' && a === 'flows' && b && BRAND.test(b) && c === 'builder' && d && FLOW_ID.test(d)) return { page: 'whatsapp', section: 'flows', brand: b, flowId: d };
  if (page === 'whatsapp' && a === 'connectors') {
    const notice = CONNECT_NOTICES.find((n) => n === c);
    return { page: 'whatsapp', section: 'connectors', brand: b && BRAND.test(b) ? b : null, ...(notice ? { notice } : {}) };
  }
  if (page === 'whatsapp') return { page: 'whatsapp', section: WA_SECTIONS.find((section) => section === a) ?? 'dashboard', brand: b && BRAND.test(b) ? b : null };
  if (page === 'client' && a && BRAND.test(a)) return { page: 'client', brand: a, tab: CLIENT_TABS.find((tab) => tab === b) ?? 'channels' };
  if (page === 'help') return { page: 'help', channel: GUIDE_KEYS.find((key) => key === a) ?? 'facebook' };
  return { page: 'clients' };
}

export function routeHash(route: Route): string {
  switch (route.page) {
    case 'clients':
      return '#/clients';
    case 'calendar':
      return '#/calendar';
    case 'review':
      return '#/review';
    case 'inbox':
      return route.brand ? `#/inbox/${route.brand}` : '#/inbox';
    case 'whatsapp':
      if (route.flowId && route.brand) return `#/whatsapp/flows/${route.brand}/builder/${route.flowId}`;
      if (route.section === 'connectors' && route.notice && route.brand) return `#/whatsapp/connectors/${route.brand}/${route.notice}`;
      return route.brand ? `#/whatsapp/${route.section}/${route.brand}` : `#/whatsapp/${route.section}`;
    case 'client':
      return `#/client/${route.brand}/${route.tab}`;
    case 'help':
      return `#/help/${route.channel}`;
  }
}
