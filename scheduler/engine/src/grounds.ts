/**
 * The background each poster is built on. All of them come from the brand's own accent colour, so a feed reads as one brand, and no two days of a week share
 * one, so it does not read as one poster repeated. The choice follows from the post's id: every network's picture of a post, and a redraw of it, get the same.
 */

export interface Ground {
  name: 'light' | 'night' | 'solid' | 'soft' | 'deep' | 'neighbour' | 'gradient';
  /** The main colour of the background, as #RRGGBB. */
  colour: string;
  /** The background in words, for the director and the picture model. */
  background: string;
  /** The colour the lettering is set in on it. */
  text: string;
}

const HEX = /^#[0-9A-F]{6}$/i;
const DARK_TEXT = '#161618';
const LIGHT_TEXT = '#FFFFFF';

interface Hsl {
  h: number;
  s: number;
  l: number;
}

function toHsl(hex: string): Hsl {
  const [r, g, b] = [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16) / 255) as [number, number, number];
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return { h: 0, s: 0, l };
  const s = d / (1 - Math.abs(2 * l - 1));
  const h = max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return { h: h * 60, s, l };
}

function toHex({ h, s, l }: Hsl): string {
  const channel = (n: number): string => {
    const k = (n + h / 30) % 12;
    const value = l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(value * 255).toString(16).padStart(2, '0');
  };
  return `#${channel(0)}${channel(8)}${channel(4)}`.toUpperCase();
}

/** Whether white or dark lettering stands out more on a colour (relative luminance, as WCAG measures it). */
function textOn(hex: string): string {
  const [r, g, b] = [1, 3, 5].map((at) => {
    const c = Number.parseInt(hex.slice(at, at + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.3 ? DARK_TEXT : LIGHT_TEXT;
}

/** The seven backgrounds of a brand colour, in the order the days of a week take them: neighbouring days are far apart in lightness. */
function groundsOf(accent: string): Ground[] {
  const { h, s } = toHsl(accent);
  const shade = (hue: number, saturation: number, lightness: number): string => toHex({ h: (hue + 360) % 360, s: saturation, l: lightness });
  // A black, white or grey brand has no hue of its own: its backgrounds stay neutral rather than taking the one a grey happens to compute to.
  const rich = s < 0.15 ? 0 : Math.max(s, 0.55);
  const light = shade(h, s * 0.5, 0.965);
  const night = shade(h, Math.min(s, 0.35), 0.07);
  const solid = accent.toUpperCase();
  const soft = shade(h, rich * 0.85, 0.84);
  const deep = shade(h, rich * 0.8, 0.2);
  const neighbour = shade(h - 45, rich, 0.45);
  const make = (name: Ground['name'], colour: string, background: string): Ground => ({ name, colour, background, text: textOn(colour) });
  return [
    make('light', light, `a very light, almost white ${light} background, with the brand colour ${solid} as the only strong colour`),
    make('night', night, `a near-black ${night} background, lit with a soft glow of ${solid}`),
    make('solid', solid, `one flat, saturated ${solid} background filling the whole frame: the surfaces, walls and sweep behind the subject are this colour`),
    make('soft', soft, `a soft pastel ${soft} background filling the whole frame: the surfaces, walls and sweep behind the subject are this colour`),
    make('neighbour', neighbour, `a rich ${neighbour} background filling the whole frame, with small details in ${solid}`),
    make('deep', deep, `a deep, dark ${deep} background filling the whole frame, with light falling across it`),
    make('gradient', solid, `a smooth gradient from ${solid} into ${neighbour} filling the whole frame`),
  ];
}

/** A stable small number from text, for post ids that do not name a week and a day. */
const spread = (text: string): number => [...text].reduce((h, ch) => (Math.imul(h, 31) + ch.codePointAt(0)!) >>> 0, 7);

/** The background of one post. An accent that is not a colour code falls back to a plain blue. */
export function groundFor(postId: string, accent: string): Ground {
  const grounds = groundsOf(HEX.test(accent) ? accent : '#2F6FED');
  const dated = /w(\d+)-d(\d+)$/.exec(postId);
  // Each week starts two places further on, so the same weekday does not keep the same background week after week.
  const at = dated ? (Number(dated[1]) - 1) * 2 + Number(dated[2]) - 1 : spread(postId);
  return grounds[at % grounds.length]!;
}
