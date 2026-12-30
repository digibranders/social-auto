/**
 * The publisher's addresses and which handler answers each. Shared by the production server (server/main.ts) and the
 * local test server (dev/server.ts). Handlers are loaded on first use.
 */
import { isAuthorized } from '../lib/http.js';
import { productOf } from '../lib/product-request.js';
import { PUBLIC_SEND_MAX_BYTES } from '../lib/whatsapp-api-keys.js';
import { MAX_VIDEO_BYTES } from '../lib/whatsapp-files.js';
import { STORE_HOOK_MAX_BYTES } from '../lib/whatsapp-store-orders.js';
import { HOOK_MAX_BYTES } from '../lib/whatsapp-flow-hook.js';

export type Handler = (request: Request) => Response | Promise<Response>;

export interface Route {
  method: string;
  load: () => Promise<Handler>;
  /** The most the server reads for this address, where it differs from the server's own limit. */
  maxBodyBytes?: number;
  /** Asked before a byte of the body is read: whether this caller may send more than SMALL_BODY_BYTES. */
  mayBeLarge?: (headers: Headers) => boolean;
}

/** All a caller without a valid key may send to an address that takes large files. */
export const SMALL_BODY_BYTES = 512 * 1024;

/** The WhatsApp addresses that take a file: a video of up to 16 MB with its form around it. */
const WHATSAPP_MAX_BYTES = MAX_VIDEO_BYTES + 128 * 1024;

export const routes: Record<string, Route | undefined> = {
  '/api/cron': { method: 'GET', load: () => import('../api/cron.js').then((m) => m.GET) },
  '/api/status': { method: 'GET', load: () => import('../api/status.js').then((m) => m.GET) },
  '/api/channels': { method: 'POST', load: () => import('../api/channels.js').then((m) => m.POST) },
  '/api/v1/workspaces': { method: 'ANY', load: async () => { const m = await import('../api/_v1/workspaces.js'); return (request) => (request.method === 'POST' ? m.POST(request) : request.method === 'PATCH' ? m.PATCH(request) : m.GET(request)); } },
  '/api/v1/channels': { method: 'ANY', load: async () => { const m = await import('../api/_v1/channels.js'); return (request) => (request.method === 'POST' ? m.POST(request) : m.GET(request)); } },
  '/api/v1/schedule': { method: 'ANY', load: async () => { const m = await import('../api/_v1/schedule.js'); return (request) => (request.method === 'PUT' ? m.PUT(request) : m.GET(request)); } },
  '/api/v1/pictures': { method: 'POST', load: () => import('../api/_v1/pictures.js').then((m) => m.POST) },
  '/api/v1/posts': { method: 'ANY', load: async () => { const m = await import('../api/_v1/posts.js'); return (request) => (request.method === 'POST' ? m.POST(request) : request.method === 'DELETE' ? m.DELETE(request) : request.method === 'PATCH' ? m.PATCH(request) : m.GET(request)); } },
  '/api/v1/site-jobs': { method: 'ANY', load: async () => { const m = await import('../api/_v1/site-jobs.js'); return (request) => (request.method === 'POST' ? m.POST(request) : m.GET(request)); } },
  '/api/v1/facts': { method: 'ANY', load: async () => { const m = await import('../api/_v1/facts.js'); return (request) => (request.method === 'POST' ? m.POST(request) : m.GET(request)); } },
  '/api/v1/batches': { method: 'ANY', load: async () => { const m = await import('../api/_v1/batches.js'); return (request) => (request.method === 'POST' ? m.POST(request) : m.GET(request)); } },
  '/api/v1/posters/photo': { method: 'PUT', load: () => import('../api/_v1/posters.js').then((m) => m.PHOTO) },
  '/api/v1/posters': { method: 'ANY', load: async () => { const m = await import('../api/_v1/posters.js'); return (request) => (request.method === 'POST' ? m.POST(request) : m.GET(request)); } },
  '/api/v1/person': { method: 'ANY', load: async () => { const m = await import('../api/_v1/person.js'); return (request) => (request.method === 'POST' ? m.POST(request) : request.method === 'PUT' ? m.PUT(request) : m.GET(request)); } },
  '/api/v1/person/material': { method: 'PUT', load: () => import('../api/_v1/person.js').then((m) => m.PUT) },
  '/api/v1/person/scan': { method: 'PUT', load: () => import('../api/_v1/person.js').then((m) => m.SCAN) },
  '/api/v1/person/facts': { method: 'POST', load: () => import('../api/_v1/person.js').then((m) => m.FACTS) },
  '/api/v1/person/trends': { method: 'POST', load: () => import('../api/_v1/person.js').then((m) => m.TRENDS) },
  '/api/v1/person/questions': { method: 'POST', load: () => import('../api/_v1/person.js').then((m) => m.QUESTIONS) },
  '/api/v1/person/stories': { method: 'POST', load: () => import('../api/_v1/person.js').then((m) => m.STORIES) },
  '/api/v1/person/view': { method: 'POST', load: () => import('../api/_v1/person.js').then((m) => m.VIEW) },
  '/api/v1/topic-requests': { method: 'ANY', load: async () => { const m = await import('../api/_v1/topic-requests.js'); return (request) => (request.method === 'POST' ? m.POST(request) : m.GET(request)); } },
  '/api/v1/carousels': { method: 'ANY', load: async () => { const m = await import('../api/_v1/carousels.js'); return (request) => (request.method === 'POST' ? m.POST(request) : m.GET(request)); } },
  '/api/v1/events': { method: 'GET', load: () => import('../api/_v1/events.js').then((m) => m.GET) },
  '/api/v1/analytics': { method: 'GET', load: () => import('../api/_v1/analytics.js').then((m) => m.GET) },
  '/api/v1/limits': { method: 'GET', load: () => import('../api/_v1/limits.js').then((m) => m.GET) },
  '/api/v1/whatsapp': { method: 'ANY', maxBodyBytes: WHATSAPP_MAX_BYTES, mayBeLarge: (headers) => !(productOf(new Request('http://localhost', { headers })) instanceof Response), load: async () => { const m = await import('../api/_v1/whatsapp.js'); return (request) => (request.method === 'POST' ? m.POST(request) : m.GET(request)); } },
  '/api/v1/topics': { method: 'GET', load: () => import('../api/_v1/topics.js').then((m) => m.GET) },
  '/api/v1/workspaces/billing': { method: 'POST', load: () => import('../api/_v1/workspace-billing.js').then((m) => m.POST) },
  '/api/v1/workspaces/archive': { method: 'POST', load: () => import('../api/_v1/workspace-archive.js').then((m) => m.POST) },
  '/api/v1/send': { method: 'POST', load: () => import('../api/_v1/send.js').then((m) => m.POST) },
  '/api/v1/ads-connection': { method: 'GET', load: () => import('../api/_v1/ads-connection.js').then((m) => m.GET) },
  '/api/v1/connect-link': { method: 'POST', load: () => import('../api/_v1/connect-link.js').then((m) => m.POST) },
  '/api/clients': { method: 'POST', load: () => import('../api/clients.js').then((m) => m.POST) },
  '/api/pause': { method: 'ANY', load: async () => { const m = await import('../api/pause.js'); return (request) => (request.method === 'POST' ? m.POST(request) : m.GET(request)); } },
  '/api/manual': { method: 'POST', load: () => import('../api/manual.js').then((m) => m.POST) },
  '/api/edit': { method: 'POST', load: () => import('../api/edit.js').then((m) => m.POST) },
  '/api/autodm': {
    method: 'ANY',
    load: async () => {
      const m = await import('../api/autodm.js');
      return (request) =>
        request.method === 'POST'
          ? m.POST(request)
          : request.method === 'PATCH'
            ? m.PATCH(request)
            : request.method === 'DELETE'
              ? m.DELETE(request)
              : m.GET(request);
    },
  },
  '/api/autodm-file': {
    method: 'ANY',
    load: async () => {
      const m = await import('../api/autodm-file.js');
      return (request) => (request.method === 'PUT' ? m.PUT(request) : request.method === 'DELETE' ? m.DELETE(request) : m.GET(request));
    },
  },
  '/api/webhooks/instagram': {
    method: 'ANY',
    load: async () => {
      const m = await import('../api/webhooks/instagram.js');
      return (request) => (request.method === 'POST' ? m.POST(request) : m.GET(request));
    },
  },
  '/api/webhooks/whatsapp': {
    method: 'ANY',
    load: async () => {
      const m = await import('../api/webhooks/whatsapp.js');
      return (request) => (request.method === 'POST' ? m.POST(request) : m.GET(request));
    },
  },
  '/api/whatsapp': {
    method: 'ANY',
    maxBodyBytes: WHATSAPP_MAX_BYTES,
    mayBeLarge: (headers) => isAuthorized(new Request('http://localhost', { headers }), process.env['EDIT_SECRET']),
    load: async () => {
      const m = await import('../api/whatsapp.js');
      return (request) => (request.method === 'POST' ? m.POST(request) : m.GET(request));
    },
  },
  '/api/whatsapp-crm': {
    method: 'ANY',
    load: async () => {
      const m = await import('../api/whatsapp-crm.js');
      return (request) => (request.method === 'POST' ? m.POST(request) : m.GET(request));
    },
  },
  '/api/public/v1/messages/send': { method: 'POST', maxBodyBytes: PUBLIC_SEND_MAX_BYTES, load: () => import('../api/_public/whatsapp-send.js').then((m) => m.POST) },
  '/api/public/v1/flows/hook': { method: 'POST', maxBodyBytes: HOOK_MAX_BYTES, load: () => import('../api/_public/whatsapp-flow-hook.js').then((m) => m.POST) },
  '/api/public/v1/staff/notify': { method: 'POST', maxBodyBytes: PUBLIC_SEND_MAX_BYTES, load: () => import('../api/_public/whatsapp-staff-notify.js').then((m) => m.POST) },
  // Public: an online store's calls about its orders, signed by the store.
  '/api/public/v1/store/hook': { method: 'POST', maxBodyBytes: STORE_HOOK_MAX_BYTES, load: () => import('../api/_public/whatsapp-store-hook.js').then((m) => m.POST) },
  // Public: the redirect behind a template's website button that counts clicks.
  '/api/click': { method: 'ANY', maxBodyBytes: 1024, load: async () => { const m = await import('../api/_public/whatsapp-click.js'); return (request) => (request.method === 'GET' ? m.GET(request) : request.method === 'HEAD' ? m.HEAD(request) : new Response(null, { status: 405 })); } },
  '/api/whatsapp-media': { method: 'GET', load: () => import('../api/whatsapp-media.js').then((m) => m.GET) },
  '/api/whatsapp-google-callback': { method: 'GET', load: () => import('../api/_connect/whatsapp-google.js').then((m) => m.GET) },
  '/api/whatsapp-qr': { method: 'GET', load: () => import('../api/whatsapp-qr.js').then((m) => m.GET) },
  '/api/whatsapp-link': { method: 'GET', load: () => import('../api/whatsapp-link.js').then((m) => m.GET) },
  '/api/whatsapp-collect': { method: 'GET', load: () => import('../api/whatsapp-collect.js').then((m) => m.GET) },
  '/api/edited-image': { method: 'GET', load: () => import('../api/edited-image.js').then((m) => m.GET) },
  '/api/ads-connect': { method: 'POST', load: () => import('../api/_connect/ads.js').then((m) => m.POST) },
  '/api/ads-manage': { method: 'POST', load: () => import('../api/_connect/ads-manage.js').then((m) => m.POST) },
  '/api/ads-campaigns': { method: 'POST', load: () => import('../api/_connect/ads-campaigns.js').then((m) => m.POST) },
  '/api/ads-picture': { method: 'POST', load: () => import('../api/_connect/ads-picture.js').then((m) => m.POST) },
  '/api/ads-collect': { method: 'GET', load: () => import('../api/ads-collect.js').then((m) => m.GET) },
  '/api/facebook-connect': { method: 'POST', load: () => import('../api/_connect/facebook.js').then((m) => m.POST) },
  '/api/instagram-connect': { method: 'POST', load: () => import('../api/_connect/instagram.js').then((m) => m.POST) },
  '/api/analytics': { method: 'GET', load: () => import('../api/analytics.js').then((m) => m.GET) },
  '/api/analytics-refresh': { method: 'POST', load: () => import('../api/analytics-refresh.js').then((m) => m.POST) },
  '/api/analytics-collect': { method: 'GET', load: () => import('../api/analytics-collect.js').then((m) => m.GET) },
  '/api/inbox': { method: 'ANY', load: async () => { const m = await import('../api/inbox.js'); return (request) => (request.method === 'POST' ? m.POST(request) : m.GET(request)); } },
  '/api/inbox-collect': { method: 'GET', load: () => import('../api/inbox-collect.js').then((m) => m.GET) },
  '/api/refresh': { method: 'GET', load: () => import('../api/refresh.js').then((m) => m.GET) },
  '/api/google-connect': { method: 'POST', load: () => import('../api/_connect/google.js').then((m) => m.POST) },
  '/api/linkedin-connect': { method: 'POST', load: () => import('../api/_connect/linkedin.js').then((m) => m.POST) },
};


export type Match = { kind: 'ok'; route: Route } | { kind: 'not-found' } | { kind: 'method-not-allowed' };

/** The route for a request, or why there is none. */
export function matchRoute(method: string, pathname: string): Match {
  const route = routes[pathname.replace(/\/+$/, '') || '/'];
  if (!route) return { kind: 'not-found' };
  if (route.method !== 'ANY' && route.method !== method) return { kind: 'method-not-allowed' };
  return { kind: 'ok', route };
}
