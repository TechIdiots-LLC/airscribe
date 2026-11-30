// The map's own controls besides zoom: full screen, globe, terrain where the base map has elevation, and a Layers panel
// to turn AirScribe's layers and the base map's (labels, hillshade, an overlay's source) on and off. What's chosen
// follows the account (prefs.js). See docs/channels.md#the-map.

import { keep } from './prefs.js';

const TERRAIN_KEY = 'airscribe.map.terrain';
const GLOBE_KEY = 'airscribe.map.globe';
const HIDDEN_KEY = 'airscribe.map.layersHidden';
const TYPES = {
  symbol: 'Labels', hillshade: 'Hillshade', 'color-relief': 'Colour relief', 'fill-extrusion': '3D buildings', raster: 'Imagery',
};

const recall = (key, fallback) => {
  try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; }
};
const el = (tag, props = {}, ...kids) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids);
  return e;
};
const ours = (id) => id.startsWith('as-') || id.startsWith('fd-');

/**
 * The base map's layers in the groups one would turn on and off: by kind (labels, hillshade, 3D buildings…), and
 * each source drawn over the base map's own (WifiDB's access points, say).
 * @param {object} style - The base map's style.
 * @returns {{key: string, name: string, ids: string[]}[]} The groups, each with its layers.
 */
export function layerGroups(style) {
  const layers = (style?.layers ?? []).filter((l) => !ours(l.id));
  const count = new Map();
  for (const l of layers) if (l.source) count.set(l.source, (count.get(l.source) ?? 0) + 1);
  // The source most layers draw from is the base map itself
  const base = [...count].sort((a, b) => b[1] - a[1])[0]?.[0];
  const groups = new Map();
  const add = (key, name, id) => {
    if (!groups.has(key)) groups.set(key, { key, name, ids: [] });
    groups.get(key).ids.push(id);
  };
  for (const l of layers) {
    if (TYPES[l.type]) add(`type:${l.type}`, TYPES[l.type], l.id);
    else if (l.source && l.source !== base && style.sources?.[l.source]?.type === 'vector') {
      add(`src:${l.source}`, l.source.replace(/[_-]+/g, ' '), l.id);
    }
  }
  return [...groups.values()];
}

/**
 * The elevation the base map has for terrain: its terrain_source, or another raster-dem.
 * @param {object} style - The base map's style.
 * @returns {string|null} The source's id.
 */
export function demOf(style) {
  const sources = style?.sources ?? {};
  const ids = Object.keys(sources).filter((k) => sources[k].type === 'raster-dem');
  return ids.includes('terrain_source') ? 'terrain_source' : ids.find((k) => /terrain|dem/i.test(k)) ?? ids[0] ?? null;
}

/** A control of one or more buttons, as MapLibre's own are drawn. */
class Buttons {
  constructor(...buttons) {
    this.container = el('div', { className: 'maplibregl-ctrl maplibregl-ctrl-group' }, ...buttons);
  }

  onAdd() { return this.container; }

  onRemove() { this.container.remove(); }
}

/**
 * Add the controls.
 * @param {object} map - The map.
 * @param {object} maplibregl - MapLibre.
 * @param {{overlay: object, mine: ({name: string, layer: string}|{name: string, box: string, hidden?: () => boolean})[]}} o -
 *   The overlay, and AirScribe's own layers for the panel: one of the overlay's, or one a checkbox beside the map
 *   already turns on and off (and whether it's offered at all).
 */
export function addControls(map, maplibregl, { overlay, mine }) {
  map.addControl(new maplibregl.FullscreenControl(), 'top-right');

  // Globe, Terrain, then zoom and compass, as MapLibre's own; theirs don't remember, nor follow a new base map
  const stock = (kind, title) => el('button', { type: 'button', className: `maplibregl-ctrl-${kind}`, title, ariaLabel: title },
    el('span', { className: 'maplibregl-ctrl-icon', ariaHidden: 'true' }));

  // Globe: the whole map as a globe instead of flat; until chosen, as the base map has it
  const globe = stock('globe', 'Globe');
  const setGlobe = (on) => {
    map.setProjection({ type: on ? 'globe' : 'mercator' });
    globe.classList.toggle('maplibregl-ctrl-globe-enabled', on);
  };
  globe.onclick = () => {
    const on = !globe.classList.contains('maplibregl-ctrl-globe-enabled');
    keep(GLOBE_KEY, on ? '1' : '0');
    setGlobe(on);
  };
  map.addControl(new Buttons(globe), 'top-right');

  // Terrain: the base map's elevation; the view stays as it is, for the user to tilt
  const terrain = stock('terrain', 'Terrain');
  const setTerrain = (on) => {
    const dem = demOf(map.getStyle());
    if (on && dem) {
      map.setTerrain({ source: dem, exaggeration: 1 });
    } else {
      map.setTerrain(null);
    }
    terrain.classList.toggle('maplibregl-ctrl-terrain-enabled', Boolean(on && dem));
  };
  terrain.onclick = () => {
    const on = !map.getTerrain();
    keep(TERRAIN_KEY, on ? '1' : '0');
    setTerrain(on);
  };
  map.addControl(new Buttons(terrain), 'top-right');

  map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'top-right');

  // Layers: AirScribe's, then the base map's groups
  const panel = el('div', { className: 'map-layers', hidden: true });
  const layers = el('button', { type: 'button', className: 'map-ctl layers', title: 'Layers', ariaLabel: 'Layers' });
  const hiddenKeys = () => {
    try { return new Set(JSON.parse(recall(HIDDEN_KEY, '[]'))); } catch { return new Set(); }
  };
  const applyHidden = () => {
    const hidden = hiddenKeys();
    for (const g of layerGroups(map.getStyle())) {
      for (const id of g.ids) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', hidden.has(g.key) ? 'none' : 'visible');
    }
  };
  // One of the overlay's, remembered here; or a checkbox's, clicked
  const showing = (m) => (m.layer ? !hiddenKeys().has(`as:${m.layer}`) : document.getElementById(m.box).checked);
  const show = (m, on) => {
    if (m.box) {
      const b = document.getElementById(m.box);
      if (b.checked !== on) b.click();
      return;
    }
    const now = hiddenKeys();
    if (on) now.delete(`as:${m.layer}`);
    else now.add(`as:${m.layer}`);
    keep(HIDDEN_KEY, JSON.stringify([...now]));
    overlay.show(m.layer, on);
  };
  const box = (name, checked, onchange) => el('label', { className: 'toggle' },
    el('input', { type: 'checkbox', checked, onchange: (e) => onchange(e.target.checked) }), ` ${name}`);
  const draw = () => {
    const hidden = hiddenKeys();
    const groups = layerGroups(map.getStyle());
    panel.replaceChildren(
      el('strong', {}, 'AirScribe'),
      ...mine.filter((m) => !m.hidden?.()).map((m) => box(m.name, showing(m), (on) => show(m, on))),
      groups.length ? el('strong', {}, 'Base map') : '',
      ...groups.map((g) => box(g.name, !hidden.has(g.key), (on) => {
        const now = hiddenKeys();
        if (on) now.delete(g.key);
        else now.add(g.key);
        keep(HIDDEN_KEY, JSON.stringify([...now]));
        applyHidden();
      })));
  };
  layers.onclick = () => {
    panel.hidden = !panel.hidden;
    layers.classList.toggle('on', !panel.hidden);
    if (!panel.hidden) draw();
  };
  const ctl = new Buttons(layers);
  ctl.container.append(panel);
  map.addControl(ctl, 'top-right');
  map.getContainer().addEventListener('click', (e) => {
    if (!panel.hidden && !ctl.container.contains(e.target)) layers.click();
  });

  // Each base map: terrain offered if it has elevation, and as chosen; its groups as chosen
  const onStyle = () => {
    terrain.parentElement.hidden = !demOf(map.getStyle());
    setTerrain(recall(TERRAIN_KEY, '0') === '1');
    const g = recall(GLOBE_KEY, null);
    if (g === null) globe.classList.toggle('maplibregl-ctrl-globe-enabled', map.getProjection?.()?.type === 'globe');
    else setGlobe(g === '1');
    applyHidden();
    for (const m of mine) if (m.layer) overlay.show(m.layer, showing(m));
    if (!panel.hidden) draw();
  };
  map.on('style.load', onStyle);
  if (map.isStyleLoaded()) onStyle();
  return { redraw: () => { if (!panel.hidden) draw(); } };
}
