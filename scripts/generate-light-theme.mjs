// Generates renderer/src/theme-light.css from renderer/src/styles.css.
//
// The dark stylesheet uses hard-coded colors throughout. Rather than keep a
// second hand-written copy in sync, every rule that sets a color is repeated
// under `[data-theme="light"]` with each color remapped by role:
//   - backgrounds/surfaces: dark -> light, keeping hue
//   - text/foreground:      light -> dark, keeping hue
//   - borders:              mid-dark -> mid-light
//   - shadows:              much lighter
// Run: node scripts/generate-light-theme.mjs   (also runs before build)
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const source = await readFile(`${root}renderer/src/styles.css`, 'utf8');

const COLOR_PROPS = /^(color|background|background-color|border|border-color|border-top|border-bottom|border-left|border-right|box-shadow|outline|accent-color|scrollbar-color|fill|stroke)$/;
const HEX = /#([0-9a-fA-F]{3,8})\b/g;

function parseHex(hex) {
  let h = hex;
  if (h.length === 3 || h.length === 4) h = [...h].map((c) => c + c).join('');
  const r = parseInt(h.slice(0, 2), 16) / 255;
  const g = parseInt(h.slice(2, 4), 16) / 255;
  const b = parseInt(h.slice(4, 6), 16) / 255;
  const a = h.length === 8 ? h.slice(6, 8) : '';
  return { r, g, b, a };
}
function toHsl({ r, g, b }) {
  const max = Math.max(r, g, b); const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l };
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h = max === r ? ((g - b) / d + (g < b ? 6 : 0)) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return { h: h / 6, s, l };
}
function fromHsl({ h, s, l }) {
  if (s === 0) return { r: l, g: l, b: l };
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const f = (t) => {
    if (t < 0) t += 1; if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  return { r: f(h + 1 / 3), g: f(h), b: f(h - 1 / 3) };
}
function hex({ r, g, b }, a) {
  const c = (v) => Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, '0');
  return `#${c(r)}${c(g)}${c(b)}${a}`;
}

/** Remap one color for a role. Lightness is inverted into the band that role uses on a light page. */
function remap(value, role) {
  const { r, g, b, a } = parseHex(value);
  const hsl = toHsl({ r, g, b });
  const alpha = a ? parseInt(a, 16) / 255 : 1;
  let { h, s, l } = hsl;
  // Saturated accents (purple brand, green/amber/red status) keep their hue and get darker for contrast.
  const accent = s > 0.35 && l > 0.45 && l < 0.85;
  if (role === 'shadow') return hex({ r: 0.1, g: 0.08, b: 0.14 }, Math.round(Math.min(alpha, 1) * 0.35 * 255).toString(16).padStart(2, '0'));
  if (role === 'text') {
    // Accent text: same hue, mid-dark so it reads on white (WCAG AA ~4.5:1).
    if (accent) return hex(fromHsl({ h, s: Math.min(0.6, s), l: 0.4 }), a);
    // Light text on dark -> dark text on light; keep relative emphasis.
    l = 0.12 + (1 - l) * 0.55;
    return hex(fromHsl({ h, s: Math.min(s, 0.25), l }), a);
  }
  if (role === 'border') {
    if (accent) return hex(fromHsl({ h, s: Math.min(1, s), l: Math.min(0.78, l + 0.12) }), a);
    l = 0.93 - l * 0.55;
    return hex(fromHsl({ h, s: Math.min(s, 0.3), l }), a);
  }
  // Backgrounds.
  if (accent && alpha > 0.5) {
    // Filled accent controls (primary button, toggles) stay recognisable.
    return hex(fromHsl({ h, s, l: Math.max(0.5, l - 0.08) }), a);
  }
  if (alpha < 0.5) {
    // Translucent tints: keep hue, stay subtle on white.
    return hex(fromHsl({ h, s: Math.max(s, 0.25), l: Math.min(0.62, l + 0.1) }), a);
  }
  l = 1 - l * 0.55;
  if (s > 0.15) l = Math.min(l, 0.965);
  return hex(fromHsl({ h, s: Math.min(s * 1.4, 0.45), l }), a);
}

function roleOf(prop) {
  if (prop === 'color' || prop === 'fill' || prop === 'stroke' || prop === 'accent-color') return 'text';
  if (prop.startsWith('border') || prop === 'outline') return 'border';
  if (prop === 'box-shadow') return 'shadow';
  return 'background';
}

// Primary buttons use dark text on a light accent fill; keep that pairing readable.
const PRESERVE = new Set(['.button.primary', '.button.primary:hover:not(:disabled)', '.toggle.on span', '.brand-mark']);

const out = [];
const ruleRe = /([^{}@]+)\{([^{}]*)\}/g;
let match;
// Strip @media wrappers: they contain only layout except two body/root rules handled below.
const flat = source.replace(/@media[^{]*\{([\s\S]*?\})\s*\}/g, (all, inner) => (/#[0-9a-f]{3,8}/i.test(inner) ? inner : ''));
// Hand-tuned rules already target light mode (html[data-theme="light"]); never re-map them.
const darkOnly = flat.slice(0, flat.indexOf('/* Manual adjustments for the generated light theme') >>> 0);
while ((match = ruleRe.exec(darkOnly))) {
  const selectors = match[1].trim();
  if (!selectors || selectors.startsWith('@') || selectors.includes('keyframes') || /^(from|to|\d+%)$/.test(selectors)) continue;
  const declarations = match[2].split(';').map((d) => d.trim()).filter(Boolean);
  const mapped = [];
  for (const declaration of declarations) {
    const colon = declaration.indexOf(':');
    if (colon < 0) continue;
    const prop = declaration.slice(0, colon).trim();
    const value = declaration.slice(colon + 1).trim();
    if (prop === 'color-scheme') { mapped.push('color-scheme: light'); continue; }
    if (!COLOR_PROPS.test(prop) && !prop.startsWith('--')) continue;
    if (!HEX.test(value) && !/\bwhite\b/.test(value)) { HEX.lastIndex = 0; continue; }
    HEX.lastIndex = 0;
    const role = prop.startsWith('--') ? (/(surface|border)/.test(prop) ? (prop.includes('border') ? 'border' : 'background') : 'text') : roleOf(prop);
    // Filled accent controls keep their original pairing (dark text on light accent).
    if (PRESERVE.has(selectors) && (role === 'text' || prop.startsWith('background'))) { mapped.push(`${prop}: ${value}`); continue; }
    const next = value
      .replace(HEX, (_, h) => remap(h, role))
      .replace(/\bwhite\b/g, role === 'text' ? '#1d1a24' : 'white');
    mapped.push(`${prop}: ${next}`);
  }
  if (!mapped.length) continue;
  const scoped = selectors.split(',').map((s) => {
    const sel = s.trim();
    if (sel === ':root' || sel === 'html') return '[data-theme="light"]';
    if (sel.startsWith('.manager-window')) return `[data-theme="light"]${sel}`;
    return `[data-theme="light"] ${sel}`;
  }).join(', ');
  out.push(`${scoped} { ${mapped.join('; ')}; }`);
}

const header = `/* Generated by scripts/generate-light-theme.mjs from styles.css. Do not edit by hand;
   put manual light-theme adjustments in the "Manual adjustments" block at the end of styles.css. */\n`;
await writeFile(`${root}renderer/src/theme-light.css`, header + out.join('\n') + '\n');
console.log(`theme-light.css: ${out.length} rules`);
