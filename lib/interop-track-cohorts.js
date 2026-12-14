'use strict';

/**
 * Resolves annual Interop Track cohort membership for web features from
 * web-platform-dx/web-features (data.json release asset) and Interop
 * focus-area mappings (web-platform-dx/web-features-mappings).
 *
 * Cohort Y contains every non-discouraged feature that is either:
 *   - Baseline (high or low) with baseline_low_date <= Y-12-31,
 *   - or part of an Interop focus area with year <= Y.
 * Because both conditions are cumulative, Cohort(Y-1) is always a subset of
 * Cohort(Y).
 */

const fetch = require('node-fetch');
const fs = require('fs');
const path = require('path');

const EARLIEST_COHORT_YEAR = 2020;
const WEB_FEATURES_DATA_URL =
    'https://github.com/web-platform-dx/web-features/' +
    'releases/latest/download/data.json';
const INTEROP_MAPPINGS_URL =
    'https://raw.githubusercontent.com/web-platform-dx/' +
    'web-features-mappings/main/mappings/interop.json';
const DEFAULT_CACHE_DIR = path.join(__dirname, '..', 'cache');
const WEB_FEATURES_CACHE_FILE = 'web-features-data.json';
const INTEROP_MAPPINGS_CACHE_FILE = 'interop-mappings.json';
const MAX_REDIRECT_HOPS = 5;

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

// Parses web-platform-dx/web-features data.json into a map of feature entries
// and a map of renamed ("moved") feature IDs to their redirect targets.
function parseWebFeaturesData(json) {
  const features = new Map();
  const redirects = new Map();
  for (const [featureId, entry] of Object.entries((json && json.features) ||
      {})) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    if (entry.kind === 'moved' && typeof entry.redirect_target === 'string') {
      redirects.set(featureId, entry.redirect_target);
    } else if (!entry.kind || entry.kind === 'feature') {
      features.set(featureId, entry);
    }
  }
  return {features, redirects};
}

// Follows redirect chains in |redirects| (e.g. masonry -> grid-lanes), bounded
// to avoid cycles.
function resolveRedirect(featureId, redirects) {
  let current = featureId;
  if (!redirects) {
    return current;
  }
  for (let i = 0; i < MAX_REDIRECT_HOPS; i++) {
    const next = redirects.get(current);
    if (!next || next === current) {
      break;
    }
    current = next;
  }
  return current;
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

// Fetches JSON from |url| and writes it to |cacheFile| so builds stay fresh
// automatically while falling back to the cached copy on transient errors.
async function fetchJsonWithCacheFallback(url, cacheFile, fetchFn = fetch) {
  let fetchError;
  try {
    const resp = await fetchFn(url);
    if (!resp.ok) {
      throw new Error(`non-OK status ${resp.status} fetching ${url}`);
    }
    const text = await resp.text();
    const parsed = JSON.parse(text);
    if (cacheFile) {
      try {
        await fs.promises.mkdir(path.dirname(cacheFile), {recursive: true});
        await fs.promises.writeFile(cacheFile, text, 'utf-8');
      } catch (writeErr) {
        console.warn(`Warning: failed to update cache ${cacheFile}: ` +
            `${writeErr.message}`);
      }
    }
    return parsed;
  } catch (err) {
    fetchError = err;
  }

  if (cacheFile) {
    try {
      const cached = await fs.promises.readFile(cacheFile, 'utf-8');
      console.warn(`Warning: ${fetchError.message}; falling back to ` +
          `cached ${cacheFile}`);
      return JSON.parse(cached);
    } catch (readErr) {
      // Fall through and throw the original fetch error.
    }
  }
  throw fetchError;
}

// Fetches web-features data.json, caching under cache/ with fallback.
async function fetchWebFeaturesData(
    fetchFn = fetch,
    cacheFile = path.join(DEFAULT_CACHE_DIR, WEB_FEATURES_CACHE_FILE)) {
  const json = await fetchJsonWithCacheFallback(
      WEB_FEATURES_DATA_URL, cacheFile, fetchFn);
  return parseWebFeaturesData(json);
}

// Fetches Interop focus-area mappings, caching under cache/ with fallback.
async function fetchInteropMappings(
    fetchFn = fetch,
    cacheFile = path.join(DEFAULT_CACHE_DIR, INTEROP_MAPPINGS_CACHE_FILE)) {
  const json = await fetchJsonWithCacheFallback(
      INTEROP_MAPPINGS_URL, cacheFile, fetchFn);
  return parseInteropMappings(json);
}

// Computes the earliest Interop Track cohort year for each qualifying feature
// in |featureIds|. Features not qualifying or discouraged are omitted.
function buildCohortEntryYears(featureIds, webFeatures, interopYears,
    maxCohortYear) {
  const features = webFeatures.features || new Map();
  const redirects = webFeatures.redirects || new Map();
  const entryYears = new Map();

  for (const fid of featureIds) {
    const canonicalId = resolveRedirect(fid, redirects);
    const feat = features.get(canonicalId);
    if (feat && feat.discouraged) {
      continue;
    }

    let baselineEntry = Infinity;
    const status = feat && feat.status;
    if (status && (status.baseline === 'high' || status.baseline === 'low')) {
      // web-features prefixes approximate historical dates with "≤".
      const rawDate = status.baseline_low_date ?
          String(status.baseline_low_date).replace(/^≤/, '') : '';
      const lowYear = rawDate ?
          parseInt(rawDate.slice(0, 4), 10) : EARLIEST_COHORT_YEAR;
      baselineEntry = Number.isFinite(lowYear) ?
          Math.max(EARLIEST_COHORT_YEAR, lowYear) : EARLIEST_COHORT_YEAR;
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

// Loads web-features data.json and Interop mappings once per scoring run.
async function loadCohortMetadata(fetchFn = fetch,
    cacheDir = DEFAULT_CACHE_DIR) {
  const [webFeatures, interopYears] = await Promise.all([
    fetchWebFeaturesData(
        fetchFn,
        cacheDir ? path.join(cacheDir, WEB_FEATURES_CACHE_FILE) : null),
    fetchInteropMappings(
        fetchFn,
        cacheDir ? path.join(cacheDir, INTEROP_MAPPINGS_CACHE_FILE) : null),
  ]);
  return {webFeatures, interopYears};
}

module.exports = {
  EARLIEST_COHORT_YEAR,
  INTEROP_MAPPINGS_URL,
  WEB_FEATURES_DATA_URL,
  buildCohortEntryYears,
  cohortYearsThrough,
  fetchInteropMappings,
  fetchJsonWithCacheFallback,
  fetchWebFeaturesData,
  isDateInCohortWindow,
  loadCohortMetadata,
  parseInteropMappings,
  parseWebFeaturesData,
  resolveRedirect,
};
