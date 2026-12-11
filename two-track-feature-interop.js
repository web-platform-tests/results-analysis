'use strict';

/**
 * Publishes the Two-Track Feature Interop CSVs to gh-pages/data/:
 *   1. {channel}-interop-track.csv
 *      Annual overlapping Baseline + Interop cohorts (Pass %).
 *   2. {channel}-all-features-pass.csv
 *      All mapped WEB_FEATURES (Pass %).
 *   3. {channel}-all-features-bsf.csv
 *      All mapped WEB_FEATURES (feature-normalized BSF %).
 *
 * Dates from 2026-01-28 onward are scored against each date's own WPT
 * release WEB_FEATURES_MANIFEST.json.gz. Earlier historical dates project the
 * first official settled manifest (from 2026-01-28) backward so multi-year
 * trends and annual cohort overlaps remain continuous at 2026-01-28.
 */

const flags = require('flags');
const fs = require('fs');
const Git = require('nodegit');
const lib = require('./lib');
const moment = require('moment');
const path = require('path');

// Date when WPT web-features cataloguing settled; matches feature-level-interop
// and build.sh. Dates before this project the first official manifest backward.
const OFFICIAL_MANIFEST_DATE = '2026-01-28';
const OUTPUT_DIR = 'out/data';

flags.defineString('from', '2018-06-01', 'Starting date (inclusive)');
flags.defineString('to', moment().format('YYYY-MM-DD'),
    'Ending date (exclusive)');
flags.defineStringList('products', ['chrome', 'firefox', 'safari'],
    'Browsers to compare. Must match the products used on wpt.fyi');
flags.defineString('output-dir', OUTPUT_DIR,
    'Directory to write the three two-track CSV files into');
flags.defineBoolean('experimental', false,
    'Calculate metrics for experimental runs.');
flags.parse();

async function loadPreparedManifest(sha, tagMap, manifestCache, metadata,
    maxCohortYear) {
  const tag = tagMap.get(sha);
  if (tag === undefined) {
    return undefined;
  }
  if (manifestCache.has(tag)) {
    return manifestCache.get(tag);
  }
  const featureTests =
      await lib.runs.fetchWebFeaturesManifestForRevision(sha, tagMap);
  if (featureTests === undefined) {
    return undefined;
  }
  const testToFeatures =
      lib.twoTrackInterop.invertFeatureTestMap(featureTests);
  const minCohortYear = lib.interopTrackCohorts.buildCohortEntryYears(
      Array.from(featureTests.keys()),
      metadata.webFeatures,
      metadata.interopYears,
      maxCohortYear);
  const prepared = {tag, testToFeatures, minCohortYear};
  manifestCache.set(tag, prepared);
  return prepared;
}

async function main() {
  const products = flags.get('products');
  if (products.length < 2) {
    throw new Error('At least 2 products must be specified for this analysis');
  }
  products.sort();

  const repo = await Git.Repository.open('results-analysis-cache.git');
  const from = moment(flags.get('from'));
  const to = moment(flags.get('to'));
  const experimental = flags.get('experimental');
  const channel = experimental ? 'experimental' : 'stable';
  const outputDir = flags.get('output-dir') || OUTPUT_DIR;
  await fs.promises.mkdir(outputDir, {recursive: true});

  const alignedRuns = await lib.runs.fetchAlignedRunsFromServer(
      products, from, to, experimental);
  if (alignedRuns.size === 0) {
    throw new Error('No aligned runs found for the requested date range');
  }

  console.log('Fetching WPT release tags and web-features cohort metadata');
  const [tagMap, metadata] = await Promise.all([
    lib.runs.fetchWptTagMap(),
    lib.interopTrackCohorts.loadCohortMetadata(),
  ]);
  console.log(`Found ${tagMap.size} WPT releases and ` +
      `${metadata.webFeatures.features.size} web features`);

  await lib.results.loadRunTrees(repo, alignedRuns);

  const sortedDates = Array.from(alignedRuns.keys()).sort();
  const latestYear = parseInt(
      sortedDates[sortedDates.length - 1].slice(0, 4), 10);
  const cohortYears = lib.interopTrackCohorts.cohortYearsThrough(latestYear);
  const maxCohortYear = cohortYears[cohortYears.length - 1];

  const manifestCache = new Map();

  // If scoring historical dates prior to OFFICIAL_MANIFEST_DATE, resolve the
  // earliest official manifest (>= OFFICIAL_MANIFEST_DATE) once and project it
  // backward so there is no catalogue discontinuity at OFFICIAL_MANIFEST_DATE.
  let projectedManifest = null;
  if (sortedDates[0] < OFFICIAL_MANIFEST_DATE) {
    for (const date of sortedDates) {
      if (date < OFFICIAL_MANIFEST_DATE) {
        continue;
      }
      const sha = alignedRuns.get(date)[0].full_revision_hash;
      const prepared = await loadPreparedManifest(
          sha, tagMap, manifestCache, metadata, maxCohortYear);
      if (prepared) {
        projectedManifest = prepared;
        console.log(`Projecting ${prepared.tag} (${date}) onto pre-` +
            `${OFFICIAL_MANIFEST_DATE} runs`);
        break;
      }
    }
    if (!projectedManifest) {
      // Fallback when --to is on or before OFFICIAL_MANIFEST_DATE: fetch the
      // first official manifest from the OFFICIAL_MANIFEST_DATE window.
      const fallbackRuns = await lib.runs.fetchAlignedRunsFromServer(
          products,
          moment(OFFICIAL_MANIFEST_DATE),
          moment(OFFICIAL_MANIFEST_DATE).add(7, 'days'),
          experimental);
      for (const [date, runs] of fallbackRuns.entries()) {
        const prepared = await loadPreparedManifest(
            runs[0].full_revision_hash,
            tagMap,
            manifestCache,
            metadata,
            maxCohortYear);
        if (prepared) {
          projectedManifest = prepared;
          console.log(`Projecting ${prepared.tag} (${date}) onto pre-` +
              `${OFFICIAL_MANIFEST_DATE} runs`);
          break;
        }
      }
    }
    if (!projectedManifest) {
      throw new Error(
          `Could not resolve an official manifest on/after ` +
          `${OFFICIAL_MANIFEST_DATE} for historical projection`);
    }
  }

  console.log('Calculating two-track feature interop scores');
  const before = Date.now();
  const dateToEntries = new Map();
  for (const date of sortedDates) {
    const runs = alignedRuns.get(date);
    const sha = runs[0].full_revision_hash;
    const versions = new Map(
        runs.map(run => [run.browser_name, run.browser_version]));
    try {
      let prepared;
      let manifestLabel;
      if (date < OFFICIAL_MANIFEST_DATE) {
        prepared = projectedManifest;
        manifestLabel = `projected:${projectedManifest.tag}`;
      } else {
        prepared = await loadPreparedManifest(
            sha, tagMap, manifestCache, metadata, maxCohortYear);
        if (!prepared) {
          console.log(`Skipping ${date}, no wpt release is tagged at ${sha}`);
          continue;
        }
        manifestLabel = prepared.tag;
      }

      const windowYears = cohortYears.filter(
          y => lib.interopTrackCohorts.isDateInCohortWindow(date, y));
      const scored = lib.twoTrackInterop.scoreDateRuns(
          runs,
          products,
          prepared.testToFeatures,
          prepared.minCohortYear,
          windowYears);
      if (!scored) {
        console.log(`Skipping ${date}, no run has any mapped feature test`);
        continue;
      }

      dateToEntries.set(date, {
        sha,
        manifest: manifestLabel,
        versions,
        totalTests: scored.totalTests,
        allPass: scored.allPass,
        allBsf: scored.allBsf,
        cohorts: scored.cohorts,
      });
    } catch (e) {
      e.message += `\n\tRuns: ${runs.map(r => r.id)}`;
      throw e;
    }
  }
  const after = Date.now();
  console.log(`Done scoring ${dateToEntries.size} dates ` +
      `(took ${after - before} ms)`);

  const cohortsFile = path.join(outputDir, `${channel}-interop-track.csv`);
  const allPassFile = path.join(outputDir, `${channel}-all-features-pass.csv`);
  const allBsfFile = path.join(outputDir, `${channel}-all-features-bsf.csv`);

  await Promise.all([
    fs.promises.writeFile(
        cohortsFile,
        lib.twoTrackInterop.formatCohortsCsv(
            products, cohortYears, dateToEntries),
        'utf-8'),
    fs.promises.writeFile(
        allPassFile,
        lib.twoTrackInterop.formatAllFeaturesCsv(
            products, dateToEntries, 'pass'),
        'utf-8'),
    fs.promises.writeFile(
        allBsfFile,
        lib.twoTrackInterop.formatAllFeaturesCsv(
            products, dateToEntries, 'bsf'),
        'utf-8'),
  ]);
  console.log(`Wrote ${cohortsFile}, ${allPassFile}, and ${allBsfFile}`);
}

main().catch(reason => {
  console.error(reason);
  process.exit(1);
});
