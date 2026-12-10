/** The Cloud API messages only the visual flows send: a list, a file by its public address, a place and a request for the person's place. */
import type { ListRow, MediaKind } from './whatsapp-flow-blocks.js';
import { sendFreeForm, type WhatsAppConfig } from './whatsapp.js';

export function sendList(config: WhatsAppConfig, to: string, body: string, button: string, rows: readonly ListRow[]): Promise<string> {
  const listed = rows.map((row, i) => ({ id: `row_${i + 1}`, title: row.title, ...(row.description ? { description: row.description } : {}) }));
  return sendFreeForm(config, to, 'send list', { type: 'interactive', interactive: { type: 'list', body: { text: body.slice(0, 1024) }, action: { button, sections: [{ rows: listed }] } } });
}

export function sendMedia(config: WhatsAppConfig, to: string, media: { mediaKind: MediaKind; url: string; caption: string; filename: string }): Promise<string> {
  const file = {
    link: media.url,
    // WhatsApp takes no caption on audio, and a file name only on a document.
    ...(media.caption && media.mediaKind !== 'audio' ? { caption: media.caption.slice(0, 1024) } : {}),
    ...(media.filename && media.mediaKind === 'document' ? { filename: media.filename } : {}),
  };
  return sendFreeForm(config, to, 'send file', { type: media.mediaKind, [media.mediaKind]: file });
}

export function sendLocation(config: WhatsAppConfig, to: string, place: { latitude: number; longitude: number; name: string; address: string }): Promise<string> {
  const { latitude, longitude, name, address } = place;
  return sendFreeForm(config, to, 'send location', { type: 'location', location: { latitude, longitude, ...(name ? { name } : {}), ...(address ? { address } : {}) } });
}

export function sendLocationRequest(config: WhatsAppConfig, to: string, body: string): Promise<string> {
  return sendFreeForm(config, to, 'ask location', { type: 'interactive', interactive: { type: 'location_request_message', body: { text: body.slice(0, 1024) }, action: { name: 'send_location' } } });
}

/** A message with up to three buttons and, optionally, a heading and a footer. */
export function sendFramedButtons(config: WhatsAppConfig, to: string, message: { text: string; buttons: readonly string[]; header?: string; footer?: string }): Promise<string> {
  const { text, buttons, header, footer } = message;
  return sendFreeForm(config, to, 'send buttons', {
    type: 'interactive',
    interactive: {
      type: 'button',
      ...(header ? { header: { type: 'text', text: header.slice(0, 60) } } : {}),
      body: { text: text.slice(0, 1024) },
      ...(footer ? { footer: { text: footer.slice(0, 60) } } : {}),
      action: { buttons: buttons.map((title, i) => ({ type: 'reply', reply: { id: `btn_${i + 1}`, title } })) },
    },
  });
}

/** A text whose first link is shown with a preview of its page. */
export function sendPreviewText(config: WhatsAppConfig, to: string, body: string): Promise<string> {
  return sendFreeForm(config, to, 'send message', { type: 'text', text: { body: body.slice(0, 4096), preview_url: true } });
}
