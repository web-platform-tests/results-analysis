'use strict';

/**
 * Resolves annual Interop Track cohort membership for web features from
 * official WebDX Baseline status (api.webstatus.dev) and Interop focus-area
 * mappings (web-platform-dx/web-features-mappings).
 *
 * Cohort Y contains every non-discouraged feature that is either:
 *   - Baseline (widely or newly available) with baseline.low_date <= Y-12-31,
 *   - or part of an Interop focus area with year <= Y.
 * Because both conditions are cumulative, Cohort(Y-1) is always a subset of
 * Cohort(Y).
 */

const fetch = require('node-fetch');

const EARLIEST_COHORT_YEAR = 2020;
const WEBSTATUS_API_ORIGIN = 'https://api.webstatus.dev';
const WEBSTATUS_FEATURES_URL =
    `${WEBSTATUS_API_ORIGIN}/v1/features?page_size=100`;
const INTEROP_MAPPINGS_URL =
    'https://raw.githubusercontent.com/web-platform-dx/' +
    'web-features-mappings/main/mappings/interop.json';
const VALID_FEATURE_ID = /^[a-z0-9._-]+$/i;

// Returns all cohort years from EARLIEST_COHORT_YEAR through |maxYear|.
function cohortYearsThrough(maxYear) {
  const end = Math.max(EARLIEST_COHORT_YEAR, maxYear);
  const years = [];
  for (let y = EARLIEST_COHORT_YEAR; y <= end; y++) {
    years.push(y);
  }
  return years;
}

// Returns true when |isoDate| (YYYY-MM-DD) should plot cohort |year|:
// active throughout year Y and overlapping 12 months into Y+1. The earliest
// cohort also covers all dates prior to it.
function isDateInCohortWindow(isoDate, year,
    earliestYear = EARLIEST_COHORT_YEAR) {
  if (year === earliestYear) {
    return isoDate <= `${year + 1}-12-31`;
  }
  return isoDate >= `${year}-01-01` && isoDate <= `${year + 1}-12-31`;
}

// Parses mappings/interop.json ({featureId: [{year, label}, ...]}) into a map
// from feature ID to the earliest Interop year it appeared in.
function parseInteropMappings(json) {
  const minYearByFeature = new Map();
  for (const [featureId, entries] of Object.entries(json || {})) {
    if (!Array.isArray(entries)) {
      continue;
    }
    let minYear = Infinity;
    for (const entry of entries) {
      const y = Number(entry && entry.year);
      if (Number.isFinite(y) && y < minYear) {
        minYear = y;
      }
    }
    if (Number.isFinite(minYear)) {
      minYearByFeature.set(featureId, minYear);
    }
  }
  return minYearByFeature;
}

// Paginates all WebDX features from api.webstatus.dev.
async function fetchWebstatusFeatures(fetchFn = fetch) {
  const features = new Map();
  let nextToken = null;
  while (true) {
    const url = new URL(WEBSTATUS_FEATURES_URL);
    if (nextToken) {
      url.searchParams.set('page_token', nextToken);
    }
    const resp = await fetchFn(url.toString());
    if (!resp.ok) {
      throw new Error(`non-OK status ${resp.status} fetching ${url}`);
    }
    const page = await resp.json();
    for (const feat of page.data || []) {
      if (feat && feat.feature_id) {
        features.set(feat.feature_id, feat);
      }
    }
    nextToken = page.metadata && page.metadata.next_page_token;
    if (!nextToken) {
      break;
    }
  }
  return features;
}

// Fetches Interop focus-area mappings from web-features-mappings.
async function fetchInteropMappings(fetchFn = fetch) {
  const resp = await fetchFn(INTEROP_MAPPINGS_URL);
  if (!resp.ok) {
    throw new Error(
        `non-OK status ${resp.status} fetching ${INTEROP_MAPPINGS_URL}`);
  }
  return parseInteropMappings(await resp.json());
}

// Resolves a renamed WebDX feature ID (e.g. masonry -> grid-lanes) via a
// same-origin redirect on api.webstatus.dev, or returns null.
async function resolveMovedFeatureId(featureId, fetchFn = fetch) {
  if (!VALID_FEATURE_ID.test(featureId)) {
    return null;
  }
  const url = `${WEBSTATUS_API_ORIGIN}/v1/features/` +
      encodeURIComponent(featureId);
  try {
    const resp = await fetchFn(url, {redirect: 'manual'});
    if (resp.status < 300 || resp.status >= 400) {
      return null;
    }
    const location = resp.headers && resp.headers.get('location');
    if (!location) {
      return null;
    }
    const resolved = new URL(location, WEBSTATUS_API_ORIGIN);
    if (resolved.origin !== WEBSTATUS_API_ORIGIN) {
      return null;
    }
    const match = /^\/v1\/features\/([a-z0-9._-]+)$/i.exec(resolved.pathname);
    return match ? match[1] : null;
  } catch (e) {
    return null;
  }
}

// Computes the earliest Interop Track cohort year for each qualifying feature
// in |featureIds|. Features not qualifying or discouraged are omitted.
function buildCohortEntryYears(featureIds, webstatusMap, interopYears,
    redirectMap, maxCohortYear) {
  const entryYears = new Map();
  for (const fid of featureIds) {
    const canonicalId = (redirectMap && redirectMap.get(fid)) || fid;
    const ws = webstatusMap.get(canonicalId);
    if (ws && ws.discouraged) {
      continue;
    }

    let baselineEntry = Infinity;
    const baseline = ws && ws.baseline;
    if (baseline &&
        (baseline.status === 'widely' || baseline.status === 'newly')) {
      const lowYear = baseline.low_date ?
          parseInt(String(baseline.low_date).slice(0, 4), 10) :
          EARLIEST_COHORT_YEAR;
      baselineEntry = Number.isFinite(lowYear) ?
          Math.max(EARLIEST_COHORT_YEAR, lowYear) :
          EARLIEST_COHORT_YEAR;
    }

    let interopEntry = Infinity;
    for (const key of [fid, canonicalId]) {
      const y = interopYears.get(key);
      if (Number.isFinite(y)) {
        interopEntry = Math.min(
            interopEntry, Math.max(EARLIEST_COHORT_YEAR, y));
      }
    }

    const entry = Math.min(baselineEntry, interopEntry);
    if (Number.isFinite(entry) && entry <= maxCohortYear) {
      entryYears.set(fid, entry);
    }
  }
  return entryYears;
}

// Loads WebDX Baseline and Interop metadata once per scoring run.
async function loadCohortMetadata(fetchFn = fetch) {
  const [webstatusMap, interopYears] = await Promise.all([
    fetchWebstatusFeatures(fetchFn),
    fetchInteropMappings(fetchFn),
  ]);
  return {
    webstatusMap,
    interopYears,
    redirectCache: new Map(),
  };
}

// Resolves cohort entry years for |featureIds|, looking up moved IDs on demand
// and caching redirect results across manifests in |metadata.redirectCache|.
async function resolveCohortEntryYears(featureIds, metadata, maxCohortYear,
    fetchFn = fetch) {
  for (const fid of featureIds) {
    if (metadata.webstatusMap.has(fid) || metadata.redirectCache.has(fid)) {
      continue;
    }
    const target = await resolveMovedFeatureId(fid, fetchFn);
    metadata.redirectCache.set(fid, target);
  }
  return buildCohortEntryYears(
      featureIds,
      metadata.webstatusMap,
      metadata.interopYears,
      metadata.redirectCache,
      maxCohortYear);
}

module.exports = {
  EARLIEST_COHORT_YEAR,
  INTEROP_MAPPINGS_URL,
  WEBSTATUS_API_ORIGIN,
  WEBSTATUS_FEATURES_URL,
  buildCohortEntryYears,
  cohortYearsThrough,
  fetchInteropMappings,
  fetchWebstatusFeatures,
  isDateInCohortWindow,
  loadCohortMetadata,
  parseInteropMappings,
  resolveCohortEntryYears,
  resolveMovedFeatureId,
};
