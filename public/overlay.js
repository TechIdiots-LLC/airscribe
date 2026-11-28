// What AirScribe draws over the base map, as MapLibre layers from GeoJSON: the channels (alone, or grouped
// with those they'd cover), the radios and the packet stations. The map draws them with its own tiles, so a pan
// or a zoom moves nothing by hand, and a change is new data for one source. A ripple (a transmission saved, a
// station heard) and a channel on the air animate. See docs/channels.md#the-map.

export const LAYERS = {
  channels: ['as-ch-glow', 'as-ch-dot', 'as-ch-count', 'as-ch-label'],
  radios: ['as-radio', 'as-radio-label'],
  stations: ['as-st-icon', 'as-st-label'],
};
const RIPPLE_MS = 2400;
const EMPTY = { type: 'FeatureCollection', features: [] };
const SOURCES = ['as-channels', 'as-ripples', 'as-radios', 'as-stations'];

const css = (name, fallback) => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
const point = (lon, lat, properties) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [lon, lat] }, properties });

/**
 * A font the base map's own labels use, for ours: its glyphs are on its server. A plain upright one if there is.
 * @param {object} style - The base map's style.
 * @returns {string[]} The font stack.
 */
export function fontOf(style) {
  const stacks = (style?.layers ?? []).map((l) => l.layout?.['text-font'])
    .filter((f) => Array.isArray(f) && f.every((s) => typeof s === 'string'));
  const pick = (re) => stacks.find((f) => re.test(f[0]) && !/italic/i.test(f[0]));
  return pick(/semi ?bold|medium|bold/i) ?? pick(/regular/i) ?? stacks[0] ?? ['Open Sans Regular'];
}

/** An emoji drawn as an image, for a station's symbol: the base map's fonts have none. */
function emojiImage(emoji, mine, ok) {
  const size = 48;
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d');
  if (mine) {
    g.beginPath();
    g.arc(size / 2, size / 2, size / 2 - 4, 0, 2 * Math.PI);
    g.fillStyle = '#fff';
    g.fill();
    g.lineWidth = 5;
    g.strokeStyle = ok;
    g.stroke();
  }
  g.font = `${mine ? 26 : 32}px "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif`;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText(emoji, size / 2, size / 2 + 2);
  return { width: size, height: size, data: new Uint8Array(g.getImageData(0, 0, size, size).data.buffer) };
}

/** A radio's square: rounded, with a white edge. */
function squareImage(fill) {
  const size = 32;
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d');
  g.fillStyle = '#fff';
  g.beginPath();
  g.roundRect(2, 2, size - 4, size - 4, 7);
  g.fill();
  g.fillStyle = fill;
  g.beginPath();
  g.roundRect(6, 6, size - 12, size - 12, 4);
  g.fill();
  return { width: size, height: size, data: new Uint8Array(g.getImageData(0, 0, size, size).data.buffer) };
}

export class Overlay {
  /**
   * @param {object} map - The MapLibre map.
   * @param {{onClick: (kind: string, props: object, lngLat: object) => void, canDrag: () => boolean,
   *   onDrop: (name: string, lngLat: {lng: number, lat: number}) => void}} o - What a click on a channel, group or
   *   station does, and dragging a channel (an admin's).
   */
  constructor(map, o) {
    this.map = map;
    this.o = o;
    this.data = { 'as-channels': EMPTY, 'as-radios': EMPTY, 'as-stations': EMPTY, 'as-ripples': EMPTY };
    this.shown = { channels: true, radios: true, stations: true };
    this.ripples = [];      // {lon, lat, at, color}
    this.live = false;      // a channel on the air: its glow breathes
    this.frame = null;
    this.colors = { accent: css('--accent', '#0a6cff'), warn: css('--warn', '#e0a040'), ok: css('--ok', '#1a8a3c') };
    // Each base map chosen starts with none of it
    map.on('style.load', () => this.ensure());
    map.on('styleimagemissing', (e) => this.#image(e.id));
    if (map.isStyleLoaded()) this.ensure();
    this.#pointer();
  }

  /** The sources and layers, added to the base map if it hasn't them. */
  ensure() {
    const m = this.map;
    if (m.getSource('as-channels')) return;
    for (const id of SOURCES) m.addSource(id, { type: 'geojson', data: this.data[id] });
    const font = fontOf(m.getStyle());
    // Text needs the base map's glyphs: without them the dots are drawn, unnamed
    const text = Boolean(m.getStyle()?.glyphs);
    const label = (layer) => text && m.addLayer(layer);
    // White with a dark halo reads on light and dark base maps alike
    const ink = '#fff';
    const halo = 'rgba(0,0,0,.85)';
    const { accent, warn } = this.colors;
    const live = ['==', ['get', 'live'], true];
    const isGroup = ['==', ['get', 'kind'], 'group'];
    m.addLayer({ id: 'as-ripple', type: 'circle', source: 'as-ripples',
      paint: { 'circle-radius': ['get', 'r'], 'circle-color': 'rgba(0,0,0,0)', 'circle-stroke-width': 3,
        'circle-stroke-color': ['get', 'color'], 'circle-stroke-opacity': ['get', 'o'], 'circle-pitch-alignment': 'map' } });
    m.addLayer({ id: 'as-ch-glow', type: 'circle', source: 'as-channels', filter: live,
      paint: { 'circle-radius': ['case', isGroup, 20, 15], 'circle-color': warn, 'circle-opacity': 0.45, 'circle-blur': 0.8 } });
    m.addLayer({ id: 'as-ch-dot', type: 'circle', source: 'as-channels',
      paint: {
        'circle-radius': ['*', ['case', isGroup, 11, 7], ['case', ['get', 'hl'], 1.4, 1]],
        'circle-color': ['case', live, warn, accent],
        'circle-stroke-width': ['case', ['get', 'playing'], 3, 1.5],
        'circle-stroke-color': '#fff',
      } });
    label({ id: 'as-ch-count', type: 'symbol', source: 'as-channels', filter: isGroup,
      layout: { 'text-field': ['to-string', ['get', 'count']], 'text-font': font, 'text-size': 12,
        'text-allow-overlap': true, 'text-ignore-placement': true },
      paint: { 'text-color': '#fff' } });
    // A group's names one under another, each lit while its channel's on the air
    const line = (k) => [['get', `n${k}`], { 'text-color': ['case', ['get', `l${k}`], '#ffc14d', ink] }];
    label({ id: 'as-ch-label', type: 'symbol', source: 'as-channels',
      layout: {
        'text-field': ['case', isGroup,
          ['format', ...line(0), '\n', {}, ...line(1), '\n', {}, ...line(2), '\n', {}, ...line(3)],
          ['format', ['get', 'label'], { 'text-color': ['case', live, '#ffc14d', ink] }]],
        'text-font': font, 'text-size': 12, 'text-anchor': 'top-left', 'text-justify': 'left',
        'text-offset': ['case', isGroup, ['literal', [1.4, -0.7]], ['literal', [1, -0.6]]],
        'text-allow-overlap': true, 'text-ignore-placement': true, 'text-max-width': 30,
      },
      paint: { 'text-halo-color': halo, 'text-halo-width': 1.6 } });
    m.addLayer({ id: 'as-radio', type: 'symbol', source: 'as-radios',
      layout: { 'icon-image': 'as-square', 'icon-size': 0.5, 'icon-allow-overlap': true } });
    label({ id: 'as-radio-label', type: 'symbol', source: 'as-radios',
      layout: { 'text-field': ['get', 'name'], 'text-font': font, 'text-size': 12, 'text-anchor': 'left',
        'text-offset': [1, 0], 'text-allow-overlap': true },
      paint: { 'text-color': ink, 'text-halo-color': halo, 'text-halo-width': 1.6 } });
    m.addLayer({ id: 'as-st-icon', type: 'symbol', source: 'as-stations',
      layout: { 'icon-image': ['get', 'image'], 'icon-size': 0.5, 'icon-allow-overlap': true } });
    label({ id: 'as-st-label', type: 'symbol', source: 'as-stations',
      layout: { 'text-field': ['get', 'who'], 'text-font': font, 'text-size': 11, 'text-anchor': 'left',
        'text-offset': [1.3, 0], 'text-optional': true },
      paint: { 'text-color': ['case', ['get', 'mine'], '#b9f6ca', ink], 'text-halo-color': halo, 'text-halo-width': 1.6 } });
    for (const what of Object.keys(LAYERS)) this.show(what, this.shown[what]);
  }

  /** The first of these layers, for others to go under. */
  get below() {
    return this.map.getLayer('as-ripple') ? 'as-ripple' : undefined;
  }

  #set(id, features) {
    this.data[id] = { type: 'FeatureCollection', features };
    this.map.getSource(id)?.setData(this.data[id]);
  }

  /**
   * The channels as drawn now: each alone, or a group of those that would cover each other.
   * @param {{key: string, kind: string, lon: number, lat: number, label?: string, names?: {name: string, live: boolean}[],
   *   count?: number, live: boolean, playing: boolean, hl: boolean, name?: string}[]} items
   */
  channels(items) {
    this.#set('as-channels', items.map((c) => {
      const p = { key: c.key, kind: c.kind, name: c.name ?? '', label: c.label ?? '', count: c.count ?? 1,
        live: Boolean(c.live), playing: Boolean(c.playing), hl: Boolean(c.hl) };
      (c.names ?? []).slice(0, 4).forEach((n, k) => (p[`n${k}`] = n.name, p[`l${k}`] = Boolean(n.live)));
      for (let k = 0; k < 4; k++) (p[`n${k}`] ??= '', p[`l${k}`] ??= false);
      return point(c.lon, c.lat, p);
    }));
    const live = items.some((c) => c.live);
    if (live !== this.live) {
      this.live = live;
      this.#animate();
    }
  }

  /** @param {{mac: string, lon: number, lat: number, name: string}[]} items - The radios with a GPS fix. */
  radios(items) {
    this.#set('as-radios', items.map((r) => point(r.lon, r.lat, { mac: r.mac, name: r.name })));
  }

  /** @param {{who: string, lon: number, lat: number, icon: string, mine: boolean}[]} items - The stations placed. */
  stations(items) {
    this.#set('as-stations', items.map((s) => point(s.lon, s.lat, {
      who: s.who, mine: Boolean(s.mine), image: `as-emoji${s.mine ? '-mine' : ''}:${s.icon}` })));
  }

  /** Show or hide one kind of thing. */
  show(what, on) {
    this.shown[what] = on;
    for (const id of LAYERS[what]) if (this.map.getLayer(id)) this.map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none');
  }

  /** A ring spreading out from a place and fading: a transmission saved there, a station heard. */
  ripple(lon, lat, color = this.colors.accent) {
    this.ripples.push({ lon, lat, at: performance.now(), color });
    this.#animate();
  }

  #animate() {
    if (this.frame) return;
    const step = (now) => {
      this.ripples = this.ripples.filter((r) => now - r.at < RIPPLE_MS);
      this.#set('as-ripples', this.ripples.map((r) => {
        const t = (now - r.at) / RIPPLE_MS;
        return point(r.lon, r.lat, { r: 8 + 70 * (1 - (1 - t) ** 3), o: 0.9 * (1 - t), color: r.color });
      }));
      // On the air: the glow breathes
      if (this.live && this.map.getLayer('as-ch-glow')) {
        const s = 1 + 0.3 * (0.5 + 0.5 * Math.sin(now / 145));
        this.map.setPaintProperty('as-ch-glow', 'circle-radius', ['case', ['==', ['get', 'kind'], 'group'], 20 * s, 15 * s]);
      }
      this.frame = this.ripples.length || this.live ? requestAnimationFrame(step) : null;
    };
    this.frame = requestAnimationFrame(step);
  }

  #image(id) {
    if (this.map.hasImage(id)) return;
    if (id === 'as-square') return this.map.addImage(id, squareImage(this.colors.ok), { pixelRatio: 1 });
    const m = /^as-emoji(-mine)?:(.*)$/s.exec(id);
    if (m) this.map.addImage(id, emojiImage(m[2] || '📍', Boolean(m[1]), this.colors.ok), { pixelRatio: 1 });
  }

  /** Clicks, a pointer over what can be clicked, and an admin dragging a channel. */
  #pointer() {
    const m = this.map;
    const hit = ['as-ch-dot', 'as-ch-label', 'as-st-icon', 'as-st-label'];
    const at = (e) => m.queryRenderedFeatures(e.point, { layers: hit.filter((id) => m.getLayer(id)) })[0];
    let drag = null;
    m.on('mousemove', (e) => {
      if (drag) {
        drag.moved = true;
        drag.feature.geometry.coordinates = [e.lngLat.lng, e.lngLat.lat];
        m.getSource('as-channels')?.setData(this.data['as-channels']);
        return;
      }
      m.getCanvas().style.cursor = at(e) ? 'pointer' : '';
    });
    m.on('mousedown', 'as-ch-dot', (e) => {
      const f = e.features?.[0];
      if (!f || f.properties.kind !== 'channel' || !this.o.canDrag()) return;
      e.preventDefault();
      const feature = this.data['as-channels'].features.find((x) => x.properties.key === f.properties.key);
      if (!feature) return;
      drag = { feature, moved: false, name: f.properties.name };
      m.getCanvas().style.cursor = 'grabbing';
      m.once('mouseup', (up) => {
        const d = drag;
        drag = null;
        m.getCanvas().style.cursor = '';
        if (d.moved) this.o.onDrop(d.name, up.lngLat);
      });
    });
    m.on('click', (e) => {
      const f = at(e);
      if (!f) return;
      e.preventDefault();
      const kind = f.layer.id.startsWith('as-st') ? 'station' : f.properties.kind;
      this.o.onClick(kind, f.properties, e.lngLat);
    });
  }
}
