import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import axios from 'axios';
import maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import { cellsToFeatureCollection } from './h3Cells';

const API_URL = process.env.REACT_APP_API_URL || '';
const MAP_GEOMETRY_VERSION = 9;

const COASTLINES_LAYER = {
  id: 'coastlines',
  type: 'line',
  source: 'coastlines',
  'source-layer': 'coastlines',
  paint: {
    'line-color': '#000000',
    'line-width': 0.5,
    'line-opacity': 1,
  },
};

const BASE_STYLE = {
  version: 8,
  sources: {
    coastlines: {
      type: 'vector',
      tiles: ['https://tiles.obis.org/coastlines_tiles/{z}/{x}/{y}.pbf'],
      minzoom: 0,
      maxzoom: 14,
    },
  },
  layers: [
    {
      id: 'background',
      type: 'background',
      paint: {
        'background-color': '#ffffff',
      },
    },
  ],
};

const DENSITY_FILL_COLOR = [
  'interpolate',
  ['linear'],
  ['coalesce', ['get', 'density'], 0],
  0, '#fff5f0',
  0.2, '#fde6d8',
  0.4, '#f8cdb8',
  0.6, '#efab8a',
  0.8, '#e08b6d',
  1, '#c96f55',
];

const DENSITY_FILL_OPACITY = [
  'interpolate',
  ['linear'],
  ['coalesce', ['get', 'density'], 0],
  0, 0,
  0.08, 0.18,
  0.3, 0.42,
  0.6, 0.58,
  0.85, 0.68,
  1, 0.72,
];

const SUITABILITY_FILL_COLOR = [
  'interpolate',
  ['linear'],
  ['coalesce', ['get', 'suitability'], 0],
  0, '#f0f9f7',
  0.2, '#c8ebe3',
  0.4, '#8fd4c4',
  0.6, '#4fb39c',
  0.8, '#3aa88f',
  1, '#2a8f7a',
];

const SUITABILITY_FILL_OPACITY = [
  'interpolate',
  ['linear'],
  ['coalesce', ['get', 'suitability'], 0],
  0, 0,
  0.08, 0.2,
  0.3, 0.4,
  0.6, 0.55,
  0.85, 0.65,
  1, 0.7,
];

function coordsFromGeometry(geometry) {
  if (geometry.type === 'Polygon') {
    return geometry.coordinates[0];
  }
  if (geometry.type === 'MultiPolygon') {
    return geometry.coordinates.flatMap((polygon) => polygon[0]);
  }
  return [];
}

function boundsFromGeoJSON(geojson) {
  const bounds = new maplibregl.LngLatBounds();
  for (const feature of geojson.features) {
    for (const coord of coordsFromGeometry(feature.geometry)) {
      let lon = coord[0];
      while (lon > 180) lon -= 360;
      while (lon < -180) lon += 360;
      bounds.extend([lon, coord[1]]);
    }
  }
  return bounds;
}

function raisePointLayers(map) {
  if (map.getLayer('speciesgrids-records')) {
    map.moveLayer('speciesgrids-records');
  }
  if (map.getLayer('occurrence-point')) {
    map.moveLayer('occurrence-point');
  }
}

function addRecordsLayer(map, records) {
  if (!records?.features?.length) {
    return;
  }

  const data = { type: 'FeatureCollection', features: records.features };
  const source = map.getSource('speciesgrids-records');
  if (source) {
    source.setData(data);
  } else {
    map.addSource('speciesgrids-records', { type: 'geojson', data });
    map.addLayer({
      id: 'speciesgrids-records',
      type: 'circle',
      source: 'speciesgrids-records',
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 3, 2, 6, 3.5, 9, 5],
        'circle-color': '#c0392b',
        'circle-opacity': 0.75,
      },
    });
  }
  raisePointLayers(map);
}

function suitabilityErrorMessage(error) {
  const message = error.response?.data?.detail || 'Failed to load suitability map';
  return typeof message === 'string' ? message : JSON.stringify(message);
}

function requestSuitability(cacheRef, flightRef, speciesId, speciesLon, speciesLat) {
  const cached = cacheRef.current[speciesId];
  if (cached) {
    return Promise.resolve(cached);
  }
  const inflight = flightRef.current[speciesId];
  if (inflight) {
    return inflight;
  }

  const params = new URLSearchParams({ v: String(MAP_GEOMETRY_VERSION) });
  if (speciesLon != null) {
    params.set('lon', String(speciesLon));
  }
  if (speciesLat != null) {
    params.set('lat', String(speciesLat));
  }
  const promise = axios
    .get(`${API_URL}/api/density-map/${speciesId}/suitability?${params.toString()}`)
    .then((response) => {
      cacheRef.current[speciesId] = response.data;
      return response.data;
    })
    .catch((error) => {
      delete flightRef.current[speciesId];
      throw error;
    });
  flightRef.current[speciesId] = promise;
  return promise;
}

function setSuitabilityLayerData(map, payload, visible) {
  const data = cellsToFeatureCollection(payload?.cells, 'suitability');
  const source = map.getSource('suitability');
  if (source) {
    source.setData(data);
  } else {
    map.addSource('suitability', { type: 'geojson', data });
    map.addLayer(
      {
        id: 'suitability-fill',
        type: 'fill',
        source: 'suitability',
        layout: {
          visibility: visible ? 'visible' : 'none',
        },
        paint: {
          'fill-color': SUITABILITY_FILL_COLOR,
          'fill-opacity': SUITABILITY_FILL_OPACITY,
        },
      },
      map.getLayer('density-outline') ? 'density-outline' : undefined
    );
  }

  if (map.getLayer('suitability-fill')) {
    map.setLayoutProperty(
      'suitability-fill',
      'visibility',
      visible ? 'visible' : 'none'
    );
  }

  raisePointLayers(map);
}

function congenerNote(payload, hasLocation) {
  if (!payload) {
    return '';
  }
  const genus = payload.genus;
  const matched = payload.matched || 0;
  const nearby = payload.nearby || 0;
  const shown = payload.shown || 0;
  if (!genus) {
    return 'Could not read a genus from this species name.';
  }
  if (!matched) {
    return `No other ${genus} species have a density contour.`;
  }
  if (payload.selection === 'nearby' && nearby > shown) {
    return `Showing ${shown} of ${nearby} ${genus} species near this point.`;
  }
  if (payload.selection === 'nearby' && matched > shown) {
    return `Showing ${shown} ${genus} species near this point. ${matched - shown} others in the genus have a contour.`;
  }
  if (payload.selection === 'recorded' && hasLocation) {
    return `No ${genus} contour reaches this point. Showing ${shown} of ${matched} by number of records.`;
  }
  if (payload.selection === 'recorded') {
    return `Showing ${shown} of ${matched} ${genus} species by number of records.`;
  }
  return '';
}

function setCongenerLayerData(map, payload, visible, setPopover) {
  const data = {
    type: 'FeatureCollection',
    features: payload?.features || [],
  };
  const source = map.getSource('congeners');
  if (source) {
    source.setData(data);
  } else {
    map.addSource('congeners', { type: 'geojson', data });
    const before = map.getLayer('occurrence-point')
      ? 'occurrence-point'
      : (map.getLayer('speciesgrids-records') ? 'speciesgrids-records' : undefined);
    map.addLayer(
      {
        id: 'congener-casing',
        type: 'line',
        source: 'congeners',
        layout: {
          visibility: visible ? 'visible' : 'none',
          'line-join': 'round',
          'line-cap': 'round',
        },
        paint: {
          'line-color': 'rgba(30, 41, 59, 0.28)',
          'line-width': 4.2,
          'line-opacity': 1,
        },
      },
      before
    );
    map.addLayer(
      {
        id: 'congener-line',
        type: 'line',
        source: 'congeners',
        layout: {
          visibility: visible ? 'visible' : 'none',
          'line-join': 'round',
          'line-cap': 'round',
        },
        paint: {
          'line-color': ['coalesce', ['get', 'color'], '#5b9bff'],
          'line-width': 2.4,
          'line-opacity': 0.95,
        },
      },
      before
    );
  }

  for (const layerId of ['congener-casing', 'congener-line']) {
    if (map.getLayer(layerId)) {
      map.setLayoutProperty(layerId, 'visibility', visible ? 'visible' : 'none');
    }
  }
  raisePointLayers(map);
  if (setPopover && map.getLayer('congener-line')) {
    ensureCongenerPopover(map, setPopover);
  }
}

function congenerItemsAt(map, point) {
  const features = map.queryRenderedFeatures(point, { layers: ['congener-line'] });
  const items = [];
  const seen = new Set();
  for (const feature of features) {
    const id = String(feature.properties?.aphiaid ?? '');
    if (!id || seen.has(id)) {
      continue;
    }
    seen.add(id);
    items.push({
      id,
      name: feature.properties?.scientificName || 'Unknown species',
      color: feature.properties?.color || '#5b9bff',
    });
  }
  return items;
}

function ensureCongenerPopover(map, setPopover) {
  if (map._congenerPopoverBound) {
    return;
  }
  map._congenerPopoverBound = true;
  map.on('mousemove', 'congener-line', (event) => {
    const items = congenerItemsAt(map, event.point);
    const pointer = event.originalEvent;
    if (!items.length || !pointer) {
      setPopover(null);
      map.getCanvas().style.cursor = '';
      return;
    }
    map.getCanvas().style.cursor = 'pointer';
    setPopover({ x: pointer.clientX, y: pointer.clientY, items });
  });
  map.on('mouseleave', 'congener-line', () => {
    setPopover(null);
    if (map.getCanvas()) {
      map.getCanvas().style.cursor = '';
    }
  });
}

function CongenerPopover({ popover }) {
  if (!popover?.items?.length) {
    return null;
  }
  const width = 240;
  const left = Math.max(8, Math.min(popover.x + 14, window.innerWidth - width - 8));
  const top = Math.max(8, Math.min(popover.y + 16, window.innerHeight - 48));
  return createPortal(
    <div className="congener-popover" style={{ top, left }} role="tooltip">
      <ul className="congener-popover-list">
        {popover.items.map((item) => (
          <li key={item.id}>
            <span className="congener-popover-swatch" style={{ background: item.color }} aria-hidden="true" />
            <em>{item.name}</em>
          </li>
        ))}
      </ul>
    </div>,
    document.body
  );
}

function ExternalLinkIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M13.5 6H5.25A2.25 2.25 0 0 0 3 8.25v10.5A2.25 2.25 0 0 0 5.25 21h10.5A2.25 2.25 0 0 0 18 18.75V10.5m-10.5 6L21 3m0 0h-5.25M21 3v5.25"
      />
    </svg>
  );
}

function ClipboardIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M15.666 3.888A2.25 2.25 0 0 0 13.5 2.25h-3c-1.03 0-1.9.693-2.166 1.638m7.332 0c.055.194.084.4.084.612v0a.75.75 0 0 1-.75.75H9.75a.75.75 0 0 1-.75-.75v0c0-.212.03-.418.084-.612m7.332 0c.646.049 1.288.11 1.927.184 1.1.128 1.907 1.077 1.907 2.185V19.5a2.25 2.25 0 0 1-2.25 2.25H6.75A2.25 2.25 0 0 1 4.5 19.5V6.257c0-1.108.806-2.057 1.907-2.185a48.208 48.208 0 0 1 1.927-.184"
      />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" d="m4.5 12.75 6 6 9-13.5" />
    </svg>
  );
}

function buildObservationPrompt(scientificName, aphiaid, lon, lat) {
  const species = scientificName || `AphiaID ${aphiaid}`;
  return `How likely is it to observe ${species} at longitude ${lon} and latitude ${lat}?`;
}

function DensityMap({ geojson, records, aphiaid, scientificName, lon, lat }) {
  const containerRef = useRef(null);
  const mapRef = useRef(null);
  const layersReadyRef = useRef(false);
  const suitabilityCacheRef = useRef({});
  const suitabilityFlightRef = useRef({});
  const congenerCacheRef = useRef({});
  const copyTimeoutRef = useRef(null);
  const [mapError, setMapError] = useState(null);
  const [showSuitability, setShowSuitability] = useState(false);
  const [suitabilityLoading, setSuitabilityLoading] = useState(false);
  const [suitabilityError, setSuitabilityError] = useState(null);
  const [showCongeners, setShowCongeners] = useState(false);
  const [congenerLoading, setCongenerLoading] = useState(false);
  const [congenerError, setCongenerError] = useState(null);
  const [congenerPayload, setCongenerPayload] = useState(null);
  const [congenerPopover, setCongenerPopover] = useState(null);
  const [promptCopied, setPromptCopied] = useState(false);

  useEffect(() => () => {
    if (copyTimeoutRef.current) {
      clearTimeout(copyTimeoutRef.current);
    }
  }, []);

  useEffect(() => {
    if (!containerRef.current || !geojson) {
      return undefined;
    }

    setMapError(null);
    layersReadyRef.current = false;
    const densityGeo = cellsToFeatureCollection(geojson.cells, 'density');

    const map = new maplibregl.Map({
      container: containerRef.current,
      style: BASE_STYLE,
      center: [lon ?? 0, lat ?? 0],
      zoom: lon != null && lat != null ? 2 : 1,
      attributionControl: false,
    });

    mapRef.current = map;
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');

    // Avoid accidental zoom while the user is scrolling the page
    map.scrollZoom.disable();
    const enableScrollZoom = () => map.scrollZoom.enable();
    const disableScrollZoom = () => map.scrollZoom.disable();
    map.on('click', enableScrollZoom);
    map.getCanvas().addEventListener('mouseleave', disableScrollZoom);

    map.on('load', () => {
      map.addSource('density', { type: 'geojson', data: densityGeo });

      map.addLayer({
        id: 'density-fill',
        type: 'fill',
        source: 'density',
        paint: {
          'fill-color': DENSITY_FILL_COLOR,
          'fill-opacity': DENSITY_FILL_OPACITY,
        },
      });

      map.addLayer({
        id: 'density-outline',
        type: 'line',
        source: 'density',
        paint: {
          'line-color': [
            'interpolate',
            ['linear'],
            ['coalesce', ['get', 'density'], 0],
            0, 'rgba(255, 255, 255, 0)',
            0.5, 'rgba(255, 255, 255, 0.12)',
            1, 'rgba(201, 111, 85, 0.25)',
          ],
          'line-width': 0.4,
        },
      });

      map.addLayer(COASTLINES_LAYER);

      if (lon != null && lat != null) {
        map.addSource('occurrence-point', {
          type: 'geojson',
          data: {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [lon, lat] },
            properties: {},
          },
        });

        map.addLayer({
          id: 'occurrence-point',
          type: 'circle',
          source: 'occurrence-point',
          paint: {
            'circle-radius': 6,
            'circle-color': '#1a6b5c',
            'circle-stroke-color': '#ffffff',
            'circle-stroke-width': 2.5,
          },
        });
      }

      layersReadyRef.current = true;

      const cachedSuitability = suitabilityCacheRef.current[aphiaid];
      if (cachedSuitability) {
        setSuitabilityLayerData(map, cachedSuitability, false);
      }

      try {
        const bounds = boundsFromGeoJSON(densityGeo);
        if (lon != null && lat != null) {
          bounds.extend([lon, lat]);
        }
        map.fitBounds(bounds, { padding: 48, maxZoom: 5, duration: 0 });
      } catch (e) {
        console.error('Failed to fit map bounds', e);
      }
    });

    map.on('error', (event) => {
      const message = event?.error?.message || '';
      console.error('MapLibre error', event?.error || event);
      if (event?.tile || /tile|failed to fetch/i.test(message)) {
        setMapError('Failed to render map tiles.');
      }
    });

    return () => {
      map.off('click', enableScrollZoom);
      map.getCanvas().removeEventListener('mouseleave', disableScrollZoom);
      map.remove();
      mapRef.current = null;
      layersReadyRef.current = false;
    };
  }, [geojson, aphiaid, lon, lat]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || records === undefined) {
      return undefined;
    }

    const apply = () => addRecordsLayer(map, records);
    if (layersReadyRef.current) {
      apply();
    } else {
      map.once('load', apply);
    }
  }, [records]);

  useEffect(() => {
    if (!aphiaid) {
      return undefined;
    }
    let cancelled = false;
    requestSuitability(suitabilityCacheRef, suitabilityFlightRef, aphiaid, lon, lat).catch((error) => {
      if (!cancelled) {
        console.error('Failed to prefetch suitability map', error);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [aphiaid, lon, lat]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !showSuitability) {
      if (map?.getLayer('suitability-fill')) {
        map.setLayoutProperty('suitability-fill', 'visibility', 'none');
      }
      setSuitabilityLoading(false);
      return undefined;
    }

    let cancelled = false;
    const applyVisible = (data) => {
      const apply = () => {
        if (cancelled) {
          return;
        }
        setSuitabilityLayerData(map, data, true);
      };
      if (layersReadyRef.current) {
        apply();
      } else {
        map.once('load', apply);
      }
    };

    const cached = suitabilityCacheRef.current[aphiaid];
    if (cached) {
      applyVisible(cached);
      setSuitabilityLoading(false);
      setSuitabilityError(null);
      return () => {
        cancelled = true;
      };
    }

    setSuitabilityLoading(true);
    setSuitabilityError(null);
    requestSuitability(suitabilityCacheRef, suitabilityFlightRef, aphiaid, lon, lat)
      .then((data) => {
        if (cancelled) {
          return;
        }
        const currentMap = mapRef.current;
        if (currentMap && layersReadyRef.current) {
          setSuitabilityLayerData(currentMap, data, true);
        } else if (currentMap) {
          currentMap.once('load', () => {
            if (!cancelled) {
              setSuitabilityLayerData(currentMap, data, true);
            }
          });
        }
      })
      .catch((error) => {
        if (!cancelled) {
          setSuitabilityError(suitabilityErrorMessage(error));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setSuitabilityLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [showSuitability, aphiaid, lon, lat, geojson]);

  const congenerCacheKey = `${aphiaid}|${lon ?? ''}|${lat ?? ''}|${scientificName ?? ''}`;

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !showCongeners) {
      if (map?.getLayer('congener-line')) {
        map.setLayoutProperty('congener-line', 'visibility', 'none');
      }
      if (map?.getLayer('congener-casing')) {
        map.setLayoutProperty('congener-casing', 'visibility', 'none');
      }
      setCongenerPopover(null);
      return undefined;
    }

    let cancelled = false;
    const applyPayload = (payload) => {
      setCongenerPayload(payload);
      const apply = () => {
        if (cancelled || mapRef.current !== map) {
          return;
        }
        setCongenerLayerData(map, payload, true, setCongenerPopover);
      };
      if (layersReadyRef.current) {
        apply();
      } else {
        map.once('load', apply);
      }
    };

    const cached = congenerCacheRef.current[congenerCacheKey];
    if (cached) {
      applyPayload(cached);
      return () => {
        cancelled = true;
      };
    }

    const loadCongeners = async () => {
      setCongenerLoading(true);
      setCongenerError(null);
      try {
        const params = new URLSearchParams({ v: String(MAP_GEOMETRY_VERSION) });
        if (scientificName) {
          params.set('name', scientificName);
        }
        if (lon != null) {
          params.set('lon', String(lon));
        }
        if (lat != null) {
          params.set('lat', String(lat));
        }
        const response = await axios.get(
          `${API_URL}/api/density-map/${aphiaid}/congeners?${params.toString()}`
        );
        if (cancelled) {
          return;
        }
        congenerCacheRef.current[congenerCacheKey] = response.data;
        const currentMap = mapRef.current;
        if (currentMap && currentMap === map) {
          applyPayload(response.data);
        } else {
          setCongenerPayload(response.data);
        }
      } catch (error) {
        if (!cancelled) {
          const message = error.response?.data?.detail || 'Failed to load congeneric species';
          setCongenerError(typeof message === 'string' ? message : JSON.stringify(message));
        }
      } finally {
        if (!cancelled) {
          setCongenerLoading(false);
        }
      }
    };

    void loadCongeners();
    return () => {
      cancelled = true;
    };
  }, [showCongeners, aphiaid, lon, lat, scientificName, geojson, congenerCacheKey]);

  const congenerLegendNote = showCongeners && !congenerLoading && congenerPayload
    ? congenerNote(congenerPayload, lon != null && lat != null)
    : '';
  const gbifQuery = encodeURIComponent(scientificName || String(aphiaid)).replace(/%20/g, '+');
  const canCopyPrompt = lon != null && lat != null;

  const copyObservationPrompt = async () => {
    if (!canCopyPrompt) return;
    try {
      await navigator.clipboard.writeText(
        buildObservationPrompt(scientificName, aphiaid, lon, lat)
      );
      setPromptCopied(true);
      if (copyTimeoutRef.current) {
        clearTimeout(copyTimeoutRef.current);
      }
      copyTimeoutRef.current = setTimeout(() => {
        setPromptCopied(false);
        copyTimeoutRef.current = null;
      }, 1800);
    } catch (error) {
      console.error('Failed to copy observation prompt', error);
    }
  };

  return (
    <div className="density-map-panel">
      <div className="density-map-header">
        <span className="density-map-title">
          Density map
          <span className="density-map-links">
            <a
              href={`https://www.marinespecies.org/aphia.php?p=taxdetails&id=${aphiaid}#distributions`}
              target="_blank"
              rel="noopener noreferrer"
            >
              WoRMS
              <ExternalLinkIcon />
            </a>
            <a
              href={`https://obis.org/taxon/${aphiaid}`}
              target="_blank"
              rel="noopener noreferrer"
            >
              OBIS
              <ExternalLinkIcon />
            </a>
            <a
              href={`https://www.gbif.org/taxon/search?q=${gbifQuery}`}
              target="_blank"
              rel="noopener noreferrer"
            >
              GBIF
              <ExternalLinkIcon />
            </a>
            {canCopyPrompt ? (
              <button
                type="button"
                className={`density-map-copy-prompt${promptCopied ? ' density-map-copy-prompt-done' : ''}`}
                onClick={copyObservationPrompt}
                aria-label={promptCopied ? 'Prompt copied' : 'Copy observation prompt'}
                title={
                  promptCopied
                    ? 'Copied'
                    : 'Copy LLM prompt for this observation'
                }
              >
                {promptCopied ? <CheckIcon /> : <ClipboardIcon />}
                {promptCopied ? 'Copied' : 'Copy prompt'}
              </button>
            ) : null}
          </span>
        </span>
        <span className="density-map-header-actions">
          <label className="density-map-toggle" title="Outlines of congeneric species, at the density cutoff">
            <input
              type="checkbox"
              checked={showCongeners}
              onChange={(event) => setShowCongeners(event.target.checked)}
              disabled={congenerLoading}
            />
            {congenerLoading ? 'Congeneric species…' : 'Congeneric species'}
          </label>
          <label className="density-map-toggle">
            <input
              type="checkbox"
              checked={showSuitability}
              onChange={(event) => setShowSuitability(event.target.checked)}
              disabled={suitabilityLoading}
            />
            {suitabilityLoading ? 'Suitability…' : 'Suitability'}
          </label>
          <span className="density-map-legend">
            Density
            <span className="density-map-legend-bar" aria-hidden="true" />
            {showSuitability && !suitabilityLoading && !suitabilityError ? (
              <>
                Suitability
                <span className="density-map-legend-bar density-map-legend-bar-suitability" aria-hidden="true" />
              </>
            ) : null}
            {records?.features?.length ? (
              <>
                <span className="density-map-legend-dot" aria-hidden="true" />
                Records
              </>
            ) : null}
          </span>
        </span>
      </div>
      {mapError && <div className="density-map-error">{mapError}</div>}
      {suitabilityError && <div className="density-map-error">{suitabilityError}</div>}
      {congenerError && <div className="density-map-error">{congenerError}</div>}
      <div ref={containerRef} className="density-map" />
      <CongenerPopover popover={congenerPopover} />
      {showCongeners && !congenerLoading && congenerPayload ? (
        <>
          {congenerLegendNote ? (
            <p className="congener-note">{congenerLegendNote}</p>
          ) : null}
          {congenerPayload.features?.length ? (
            <ul className="congener-legend">
              {[...congenerPayload.features]
                .sort((a, b) => (a.properties?.rank ?? 0) - (b.properties?.rank ?? 0))
                .map((feature) => {
                  const id = String(feature.properties?.aphiaid ?? '');
                  const name = feature.properties?.scientificName;
                  return (
                    <li key={id || name}>
                      <span
                        className="congener-swatch"
                        style={{ background: feature.properties?.color || '#5b9bff' }}
                        aria-hidden="true"
                      />
                      {id ? (
                        <a
                          className="congener-legend-link"
                          href={`https://obis.org/taxon/${id}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          title={name ? `Open ${name} on OBIS` : 'Open on OBIS'}
                        >
                          <em>{name}</em>
                        </a>
                      ) : (
                        <em>{name}</em>
                      )}
                    </li>
                  );
                })}
            </ul>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

export default DensityMap;
