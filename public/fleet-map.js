function applyOutpostPalette(style) {
  for (const layer of style.layers) {
    const id = layer.id || '';
    const sourceLayer = layer['source-layer'];
    const paint = layer.paint || (layer.paint = {});
    if (layer.type === 'background') {
      paint['background-color'] = '#172235';
    } else if (sourceLayer === 'water' || sourceLayer === 'waterway') {
      if (layer.type === 'fill') paint['fill-color'] = '#14243a';
      if (layer.type === 'line') paint['line-color'] = '#1c3049';
    } else if (sourceLayer === 'building') {
      paint['fill-color'] = '#26364a';
      paint['fill-outline-color'] = '#34465d';
    } else if (sourceLayer === 'landuse' || sourceLayer === 'landcover') {
      paint['fill-color'] = id.includes('park') || id.includes('wood') ? '#22354a' : '#1c2a3d';
    } else if (sourceLayer === 'transportation' && layer.type === 'line') {
      if (id.includes('casing')) paint['line-color'] = '#33465d';
      else if (id.includes('motorway') || id.includes('major')) paint['line-color'] = '#455c78';
      else paint['line-color'] = '#30435c';
    } else if (sourceLayer === 'boundary') {
      paint['line-color'] = '#3f4e64';
      paint['line-opacity'] = 0.28;
    }

    if (layer.type === 'symbol') {
      if (paint['text-color'] !== undefined) paint['text-color'] = '#b7c3d2';
      if (paint['text-halo-color'] !== undefined) paint['text-halo-color'] = '#172235';
      if (paint['text-halo-width'] !== undefined) paint['text-halo-width'] = 1;
      if (layer.layout && layer.layout['text-size'] !== undefined) {
        layer.layout['text-size'] = id.startsWith('place_city') || id.includes('capital') ? 11 : 9;
      }
      if (layer.layout) delete layer.layout['icon-image'];
      if (id.startsWith('highway_name') && paint['text-color'] !== undefined) {
        paint['text-color'] = '#8799b0';
      }
    }
    if (paint['fill-pattern'] !== undefined) delete paint['fill-pattern'];
  }
  return style;
}

async function loadFleetMap() {
  try {
    const maplibre = await import('/maplibre/maplibre-gl.mjs');
    maplibre.setWorkerUrl('/maplibre/maplibre-gl-worker.mjs');
    window.maplibregl = maplibre;

    await new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = '/maplibre/maplibre-gl-leaflet.js';
      script.onload = resolve;
      script.onerror = () => reject(new Error('Nie można załadować integracji MapLibre z Leaflet.'));
      document.head.append(script);
    });

    const response = await fetch('https://tiles.openfreemap.org/styles/dark');
    if (!response.ok) throw new Error(`OpenFreeMap zwrócił HTTP ${response.status}.`);
    const style = applyOutpostPalette(await response.json());
    window.outpostMapStyle = style;
    window.outpostMapLayer = window.L.maplibreGL({ style, attributionControl: false });
  } catch (error) {
    window.outpostMapError = error;
    console.error('Nie udało się załadować mapy OpenFreeMap.', error);
  } finally {
    window.outpostMapReady = true;
    document.dispatchEvent(new Event('outpost-map-ready'));
  }
}

loadFleetMap();
